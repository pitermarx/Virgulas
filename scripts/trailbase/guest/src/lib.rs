//! Virgulas document endpoint guest (prototype, proposal
//! docs/trailbase-wasm-backend-proposal.md).
//!
//! Build for TrailBase 0.36.3 with `wasm32-wasip2`; see the crate README-free
//! comments in Cargo.toml and scripts/trailbase/Dockerfile. The host tests cover
//! the pure wire/precondition helpers; the WASM-only endpoint module owns auth,
//! SQLite and HTTP.

pub mod protocol;

#[cfg(target_arch = "wasm32")]
mod endpoint;
