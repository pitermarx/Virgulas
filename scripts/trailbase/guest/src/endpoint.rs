//! WASM-only HTTP handler for the Virgulas document protocol.
//!
//! Server-side invariants:
//! - ownership comes only from the verified TrailBase request user;
//! - the payload is opaque ciphertext: it is validated at the envelope header
//!   boundary and never decrypted or parsed;
//! - every write is one atomic SQL statement with a server-owned revision;
//! - a stale precondition returns 412 with the current revision ETag.

use trailbase_wasm::db::{Transaction, Value, query};
use trailbase_wasm::http::{
    HeaderValue, HttpRoute, IntoBody, Method, Request, Response, StatusCode, header, routing,
};
use trailbase_wasm::{Guest, export};

use crate::protocol::{
    CONTENT_TYPE, PayloadError, PreconditionError, WritePrecondition, decode_owner_id,
    etag_for_revision, if_none_match_matches, parse_write_precondition, validate_payload,
};

const META_PATH: &str = "/api/virgulas/v1/document/meta";
const DOCUMENT_PATH: &str = "/api/virgulas/v1/document";

const ETAG: &str = "etag";
const CONTENT_TYPE_HEADER: &str = "content-type";
const X_VG_REVISION: &str = "x-vg-revision";
const X_VG_BYTES: &str = "x-vg-bytes";

struct VirgulasGuest;

impl Guest for VirgulasGuest {
    fn http_handlers() -> Vec<HttpRoute> {
        return vec![
            routing::get(META_PATH, meta_handler),
            routing::get(DOCUMENT_PATH, get_handler),
            // The 0.36.3 Rust guest routing helper has no put(); the host and
            // manifest support PUT, so construct the route directly.
            HttpRoute::new(Method::PUT, DOCUMENT_PATH, put_handler),
            routing::delete(DOCUMENT_PATH, delete_handler),
        ];
    }
}

export!(VirgulasGuest);

fn response(
    status: StatusCode,
    headers: &[(&'static str, String)],
    body: Vec<u8>,
) -> Response {
    let mut response = Response::new(body.into_body());
    *response.status_mut() = status;
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    for (name, value) in headers {
        let Ok(value) = HeaderValue::from_str(value) else {
            continue;
        };
        response.headers_mut().insert(*name, value);
    }
    return response;
}

fn json_error(status: StatusCode, code: &'static str, message: &str) -> Response {
    let body = serde_json::json!({
        "error": message,
        "code": code,
    })
    .to_string()
    .into_bytes();
    return response(
        status,
        &[(CONTENT_TYPE_HEADER, "application/json".to_string())],
        body,
    );
}

fn internal_error() -> Response {
    return json_error(
        StatusCode::INTERNAL_SERVER_ERROR,
        "storage-unavailable",
        "The document store is unavailable.",
    );
}

fn owner(req: &Request) -> Result<Vec<u8>, Response> {
    let Some(user) = req.user() else {
        return Err(json_error(
            StatusCode::UNAUTHORIZED,
            "unauthenticated",
            "Sign in to access the document.",
        ));
    };
    return decode_owner_id(&user.id).map_err(|_| {
        json_error(
            StatusCode::UNAUTHORIZED,
            "unauthenticated",
            "The session does not carry a valid user id.",
        )
    });
}

fn header_str<'a>(req: &'a Request, name: &str) -> Option<&'a str> {
    return req.header(name).and_then(|value| value.to_str().ok());
}

fn as_integer(value: &Value) -> Option<i64> {
    return match value {
        Value::Integer(value) => Some(*value),
        _ => None,
    };
}

fn as_blob(value: &Value) -> Option<Vec<u8>> {
    return match value {
        Value::Blob(value) => Some(value.clone()),
        _ => None,
    };
}

fn revision_headers(revision: i64) -> Vec<(&'static str, String)> {
    return vec![
        (ETAG, etag_for_revision(revision)),
        (X_VG_REVISION, revision.to_string()),
    ];
}

fn meta_headers(revision: i64, bytes: i64) -> Vec<(&'static str, String)> {
    let mut headers = revision_headers(revision);
    headers.push((X_VG_BYTES, bytes.to_string()));
    return headers;
}

fn precondition_failed(current: Option<i64>) -> Response {
    let mut headers = current.map(revision_headers).unwrap_or_default();
    headers.push((CONTENT_TYPE_HEADER, "application/json".to_string()));
    return response(
        StatusCode::PRECONDITION_FAILED,
        &headers,
        serde_json::json!({
            "error": "The document changed or does not exist.",
            "code": "stale-write",
        })
        .to_string()
        .into_bytes(),
    );
}

fn tx_error() -> Response {
    return internal_error();
}

fn current_revision(tx: &mut Transaction, owner: &[u8]) -> Option<i64> {
    let rows = tx
        .query(
            "SELECT revision FROM vg_documents WHERE owner = ?",
            &[Value::Blob(owner.to_vec())],
        )
        .ok()?;
    return rows.first().and_then(|row| row.first()).and_then(as_integer);
}

async fn meta_handler(req: Request) -> Response {
    let owner = match owner(&req) {
        Ok(owner) => owner,
        Err(response) => return response,
    };

    // Read-only path: use the non-transactional read connection so polls never
    // take the writer lock.
    let rows = match query(
        "SELECT revision, length(payload) FROM vg_documents WHERE owner = ?",
        [Value::Blob(owner)],
    )
    .await
    {
        Ok(rows) => rows,
        Err(_) => return tx_error(),
    };

    let Some(row) = rows.first() else {
        return json_error(StatusCode::NOT_FOUND, "not-found", "No document exists.");
    };
    let (Some(revision), Some(bytes)) = (
        row.first().and_then(as_integer),
        row.get(1).and_then(as_integer),
    ) else {
        return internal_error();
    };
    if revision <= 0 || bytes < 0 {
        return internal_error();
    }

    return response(
        StatusCode::OK,
        &meta_headers(revision, bytes),
        Vec::new(),
    );
}

async fn get_handler(req: Request) -> Response {
    let owner = match owner(&req) {
        Ok(owner) => owner,
        Err(response) => return response,
    };

    let mut tx = match Transaction::begin() {
        Ok(tx) => tx,
        Err(_) => return tx_error(),
    };
    let rows = match tx.query(
        "SELECT revision, payload FROM vg_documents WHERE owner = ?",
        &[Value::Blob(owner)],
    ) {
        Ok(rows) => rows,
        Err(_) => return tx_error(),
    };
    if tx.commit().is_err() {
        return tx_error();
    }

    let Some(row) = rows.first() else {
        return json_error(StatusCode::NOT_FOUND, "not-found", "No document exists.");
    };
    let (Some(revision), Some(payload)) = (
        row.first().and_then(as_integer),
        row.get(1).and_then(as_blob),
    ) else {
        return internal_error();
    };
    if revision <= 0 {
        return internal_error();
    }

    let mut headers = revision_headers(revision);
    if if_none_match_matches(header_str(&req, "if-none-match"), revision) {
        return response(StatusCode::NOT_MODIFIED, &headers, Vec::new());
    }
    headers.push((CONTENT_TYPE_HEADER, CONTENT_TYPE.to_string()));
    headers.push((X_VG_BYTES, payload.len().to_string()));
    return response(StatusCode::OK, &headers, payload);
}

async fn put_handler(mut req: Request) -> Response {
    let owner = match owner(&req) {
        Ok(owner) => owner,
        Err(response) => return response,
    };

    let write_precondition = match parse_write_precondition(
        header_str(&req, "if-match"),
        header_str(&req, "if-none-match"),
    ) {
        Ok(precondition) => precondition,
        Err(error) => return precondition_error(error),
    };

    let content_type = header_str(&req, "content-type");
    let is_valid_content_type = content_type.is_some_and(|value| {
        value
            .split(';')
            .next()
            .map(str::trim)
            .is_some_and(|value| value.eq_ignore_ascii_case(CONTENT_TYPE))
    });
    if !is_valid_content_type {
        return json_error(
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "invalid-input",
            "Content-Type must be application/vnd.virgulas.document.",
        );
    }

    let payload = match req.body().bytes().await {
        Ok(payload) => payload,
        Err(_) => {
            return json_error(
                StatusCode::BAD_REQUEST,
                "invalid-input",
                "The document payload could not be read.",
            );
        }
    };
    if let Err(error) = validate_payload(&payload) {
        return match error {
            PayloadError::TooLarge => json_error(
                StatusCode::PAYLOAD_TOO_LARGE,
                "too-large",
                error.message(),
            ),
            _ => json_error(StatusCode::BAD_REQUEST, "invalid-input", error.message()),
        };
    }

    let mut tx = match Transaction::begin() {
        Ok(tx) => tx,
        Err(_) => return tx_error(),
    };

    let rows = match write_precondition {
        WritePrecondition::Create => tx.query(
            "INSERT INTO vg_documents (owner, revision, payload, updated_at) \
             VALUES (?, 1, ?, CAST(unixepoch('subsec') * 1000 AS INTEGER)) \
             ON CONFLICT(owner) DO NOTHING \
             RETURNING revision",
            &[Value::Blob(owner.clone()), Value::Blob(payload)],
        ),
        WritePrecondition::Update(expected) => tx.query(
            "UPDATE vg_documents \
             SET revision = revision + 1, payload = ?, \
                 updated_at = CAST(unixepoch('subsec') * 1000 AS INTEGER) \
             WHERE owner = ? AND revision = ? \
             RETURNING revision",
            &[
                Value::Blob(payload),
                Value::Blob(owner.clone()),
                Value::Integer(expected),
            ],
        ),
    };
    let rows = match rows {
        Ok(rows) => rows,
        Err(_) => return tx_error(),
    };

    if let Some(revision) = rows
        .first()
        .and_then(|row| row.first())
        .and_then(as_integer)
        .filter(|revision| *revision > 0)
    {
        if tx.commit().is_err() {
            return tx_error();
        }
        return response(StatusCode::OK, &revision_headers(revision), Vec::new());
    }

    // No row was changed: the row exists (Create) or is missing/changed (Update).
    // Read the current revision inside the same transaction for the 412 ETag.
    let current = current_revision(&mut tx, &owner);
    if tx.commit().is_err() {
        return tx_error();
    }
    return precondition_failed(current);
}

fn precondition_error(error: PreconditionError) -> Response {
    return json_error(
        StatusCode::BAD_REQUEST,
        "invalid-input",
        error.message(),
    );
}

async fn delete_handler(req: Request) -> Response {
    let owner = match owner(&req) {
        Ok(owner) => owner,
        Err(response) => return response,
    };

    let mut tx = match Transaction::begin() {
        Ok(tx) => tx,
        Err(_) => return tx_error(),
    };
    if tx
        .execute(
            "DELETE FROM vg_documents WHERE owner = ?",
            &[Value::Blob(owner)],
        )
        .is_err()
    {
        return tx_error();
    }
    if tx.commit().is_err() {
        return tx_error();
    }
    return response(StatusCode::NO_CONTENT, &[], Vec::new());
}
