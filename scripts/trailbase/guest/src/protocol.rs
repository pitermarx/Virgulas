//! Pure wire-format and precondition helpers for the Virgulas document endpoint.
//!
//! This module is intentionally free of WASI/TrailBase dependencies so it can be
//! unit-tested on the host with `cargo test` while the guest itself builds only
//! for `wasm32-wasip2`.

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_PAD_INDIFFERENT;

/// `VGB1` binary envelope magic (proposal §5.3).
pub const MAGIC: &[u8; 4] = b"VGB1";
pub const ENVELOPE_VERSION: u8 = 1;
pub const HEADER_LEN: usize = 40;
pub const GCM_TAG_LEN: usize = 16;
pub const MIN_PAYLOAD_BYTES: usize = HEADER_LEN + GCM_TAG_LEN;
/// Mirrors the existing `< 5 MiB` absolute backstop (`outlines_data_size_check`).
pub const MAX_PAYLOAD_BYTES: usize = 5 * 1024 * 1024 - 1;

pub const KDF_PBKDF2_SHA256: u8 = 1;
pub const FLAG_GZIP: u8 = 1;
pub const MIN_ITERATIONS: u32 = 100_000;
pub const MAX_ITERATIONS: u32 = 5_000_000;

pub const CONTENT_TYPE: &str = "application/vnd.virgulas.document";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PayloadHeader {
    pub flags: u8,
    pub iterations: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PayloadError {
    TooSmall,
    TooLarge,
    BadMagic,
    UnsupportedVersion,
    BadFlags,
    UnsupportedKdf,
    ReservedNotZero,
    BadIterations,
}

impl PayloadError {
    pub fn message(self) -> &'static str {
        return match self {
            Self::TooSmall => "Document payload is too short.",
            Self::TooLarge => "Document payload exceeds the server size cap.",
            Self::BadMagic => "Document payload is not a VGB1 envelope.",
            Self::UnsupportedVersion => "Document envelope version is not supported.",
            Self::BadFlags => "Document envelope flags are invalid.",
            Self::UnsupportedKdf => "Document envelope KDF is not supported.",
            Self::ReservedNotZero => "Document envelope reserved byte is not zero.",
            Self::BadIterations => "Document envelope iteration count is out of range.",
        };
    }
}

/// Validates the fixed header of an opaque `VGB1` envelope. The server never
/// decrypts or parses the plaintext; this only rejects malformed/oversized input
/// at the boundary.
pub fn validate_payload(payload: &[u8]) -> Result<PayloadHeader, PayloadError> {
    if payload.len() > MAX_PAYLOAD_BYTES {
        return Err(PayloadError::TooLarge);
    }
    if payload.len() < MIN_PAYLOAD_BYTES {
        return Err(PayloadError::TooSmall);
    }
    if &payload[0..4] != MAGIC {
        return Err(PayloadError::BadMagic);
    }
    if payload[4] != ENVELOPE_VERSION {
        return Err(PayloadError::UnsupportedVersion);
    }
    let flags = payload[5];
    if flags & !FLAG_GZIP != 0 {
        return Err(PayloadError::BadFlags);
    }
    if payload[6] != KDF_PBKDF2_SHA256 {
        return Err(PayloadError::UnsupportedKdf);
    }
    if payload[7] != 0 {
        return Err(PayloadError::ReservedNotZero);
    }
    let iterations = u32::from_be_bytes([payload[8], payload[9], payload[10], payload[11]]);
    if !(MIN_ITERATIONS..=MAX_ITERATIONS).contains(&iterations) {
        return Err(PayloadError::BadIterations);
    }
    return Ok(PayloadHeader {
        flags,
        iterations,
    });
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WritePrecondition {
    /// `If-None-Match: *` — insert only when the user has no document.
    Create,
    /// `If-Match: "rN"` — update only when the current revision is N.
    Update(i64),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PreconditionError {
    Missing,
    Ambiguous,
    InvalidIfMatch,
    InvalidIfNoneMatch,
}

impl PreconditionError {
    pub fn message(self) -> &'static str {
        return match self {
            Self::Missing => "A write requires If-None-Match: * or If-Match: \"r<revision>\".",
            Self::Ambiguous => "Send either If-None-Match or If-Match, not both.",
            Self::InvalidIfMatch => "If-Match must be a strong ETag of the form \"r<revision>\".",
            Self::InvalidIfNoneMatch => "If-None-Match is only supported as * for a first write.",
        };
    }
}

pub fn etag_for_revision(revision: i64) -> String {
    return format!("\"r{revision}\"");
}

/// Parses a strong ETag produced by `etag_for_revision`. Lists, weak tags and
/// negative/zero revisions are rejected.
pub fn parse_etag_revision(value: &str) -> Option<i64> {
    let value = value.trim();
    let inner = value.strip_prefix("\"r")?.strip_suffix('"')?;
    if inner.is_empty() || !inner.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let revision = inner.parse::<i64>().ok()?;
    return (revision > 0).then_some(revision);
}

pub fn parse_write_precondition(
    if_match: Option<&str>,
    if_none_match: Option<&str>,
) -> Result<WritePrecondition, PreconditionError> {
    match (if_match, if_none_match) {
        (None, None) => Err(PreconditionError::Missing),
        (Some(_), Some(_)) => Err(PreconditionError::Ambiguous),
        (None, Some(value)) => match value.trim() {
            "*" => Ok(WritePrecondition::Create),
            _ => Err(PreconditionError::InvalidIfNoneMatch),
        },
        (Some(value), None) => match parse_etag_revision(value) {
            Some(revision) => Ok(WritePrecondition::Update(revision)),
            None => Err(PreconditionError::InvalidIfMatch),
        },
    }
}

/// Whether a GET with `If-None-Match` should answer `304 Not Modified`.
pub fn if_none_match_matches(header: Option<&str>, revision: i64) -> bool {
    let Some(header) = header else {
        return false;
    };
    return header.split(',').any(|candidate| {
        let candidate = candidate.trim();
        candidate == "*" || parse_etag_revision(candidate) == Some(revision)
    });
}

/// Decodes the verified TrailBase user id into its 16-byte UUID for `_user.id`
/// and `vg_documents.owner`. The host encodes the id with padded URL-safe base64;
/// older/minted tokens may omit padding.
pub fn decode_owner_id(user_id: &str) -> Result<Vec<u8>, ()> {
    let decoded = URL_SAFE_PAD_INDIFFERENT
        .decode(user_id.as_bytes())
        .map_err(|_| ())?;
    if decoded.len() != 16 {
        return Err(());
    }
    return Ok(decoded);
}

#[cfg(test)]
mod tests {
    use super::*;

    fn payload_with(header_overrides: impl FnOnce(&mut [u8])) -> Vec<u8> {
        let mut payload = vec![0u8; MIN_PAYLOAD_BYTES];
        payload[0..4].copy_from_slice(MAGIC);
        payload[4] = ENVELOPE_VERSION;
        payload[5] = FLAG_GZIP;
        payload[6] = KDF_PBKDF2_SHA256;
        payload[7] = 0;
        payload[8..12].copy_from_slice(&600_000u32.to_be_bytes());
        header_overrides(&mut payload);
        return payload;
    }

    #[test]
    fn accepts_minimal_valid_envelope() {
        let payload = payload_with(|_| {});
        assert_eq!(
            validate_payload(&payload),
            Ok(PayloadHeader {
                flags: FLAG_GZIP,
                iterations: 600_000,
            })
        );
    }

    #[test]
    fn rejects_short_oversized_and_malformed_headers() {
        assert_eq!(
            validate_payload(&vec![0u8; MIN_PAYLOAD_BYTES - 1]),
            Err(PayloadError::TooSmall)
        );
        assert_eq!(
            validate_payload(&payload_with(|p| p[0] = b'X')),
            Err(PayloadError::BadMagic)
        );
        assert_eq!(
            validate_payload(&payload_with(|p| p[4] = 2)),
            Err(PayloadError::UnsupportedVersion)
        );
        assert_eq!(
            validate_payload(&payload_with(|p| p[5] = 2)),
            Err(PayloadError::BadFlags)
        );
        assert_eq!(
            validate_payload(&payload_with(|p| p[6] = 2)),
            Err(PayloadError::UnsupportedKdf)
        );
        assert_eq!(
            validate_payload(&payload_with(|p| p[7] = 1)),
            Err(PayloadError::ReservedNotZero)
        );
        assert_eq!(
            validate_payload(&payload_with(|p| {
                p[8..12].copy_from_slice(&(MIN_ITERATIONS - 1).to_be_bytes())
            })),
            Err(PayloadError::BadIterations)
        );
        assert_eq!(
            validate_payload(&payload_with(|p| {
                p[8..12].copy_from_slice(&(MAX_ITERATIONS + 1).to_be_bytes())
            })),
            Err(PayloadError::BadIterations)
        );
        let mut too_large = payload_with(|_| {});
        too_large.resize(MAX_PAYLOAD_BYTES + 1, 0);
        assert_eq!(validate_payload(&too_large), Err(PayloadError::TooLarge));
    }

    #[test]
    fn etag_round_trip_and_validation() {
        assert_eq!(etag_for_revision(7), "\"r7\"");
        assert_eq!(parse_etag_revision("\"r7\""), Some(7));
        assert_eq!(parse_etag_revision(" \"r42\" "), Some(42));
        assert_eq!(parse_etag_revision("W/\"r7\""), None);
        assert_eq!(parse_etag_revision("\"r0\""), None);
        assert_eq!(parse_etag_revision("\"r-1\""), None);
        assert_eq!(parse_etag_revision("\"r\""), None);
        assert_eq!(parse_etag_revision("\"r7\", \"r8\""), None);
    }

    #[test]
    fn write_precondition_rules() {
        assert_eq!(
            parse_write_precondition(None, Some("*")),
            Ok(WritePrecondition::Create)
        );
        assert_eq!(
            parse_write_precondition(Some("\"r7\""), None),
            Ok(WritePrecondition::Update(7))
        );
        assert_eq!(
            parse_write_precondition(None, None),
            Err(PreconditionError::Missing)
        );
        assert_eq!(
            parse_write_precondition(Some("\"r7\""), Some("*")),
            Err(PreconditionError::Ambiguous)
        );
        assert_eq!(
            parse_write_precondition(None, Some("\"r7\"")),
            Err(PreconditionError::InvalidIfNoneMatch)
        );
        assert_eq!(
            parse_write_precondition(Some("r7"), None),
            Err(PreconditionError::InvalidIfMatch)
        );
    }

    #[test]
    fn if_none_match_rules() {
        assert!(!if_none_match_matches(None, 7));
        assert!(if_none_match_matches(Some("\"r7\""), 7));
        assert!(!if_none_match_matches(Some("\"r6\""), 7));
        assert!(if_none_match_matches(Some("\"r6\", \"r7\""), 7));
        assert!(if_none_match_matches(Some("*"), 7));
        assert!(if_none_match_matches(Some("W/\"r7\""), 7) == false);
    }

    #[test]
    fn owner_id_is_16_byte_uuid_url_base64() {
        let bytes: Vec<u8> = (0..16).collect();
        let padded = base64::engine::general_purpose::URL_SAFE.encode(&bytes);
        let unpadded = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(&bytes);
        assert_eq!(decode_owner_id(&padded), Ok(bytes.clone()));
        assert_eq!(decode_owner_id(&unpadded), Ok(bytes));
        assert!(decode_owner_id("not base64!").is_err());
        assert!(decode_owner_id(&base64::engine::general_purpose::URL_SAFE.encode(b"short")).is_err());
    }
}
