-- Virgulas custom document endpoint (prototype, docs/trailbase-wasm-backend-proposal.md).
-- One opaque binary VGB1 envelope per account. Ownership is the verified
-- TrailBase user UUID from `/api/virgulas/v1/document`; the generic records API
-- does not expose this table.
CREATE TABLE IF NOT EXISTS vg_documents (
  owner BLOB PRIMARY KEY NOT NULL REFERENCES _user(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL CHECK (revision > 0),
  payload BLOB NOT NULL CHECK (length(payload) >= 56 AND length(payload) < 5242880),
  updated_at INTEGER NOT NULL
) STRICT;
