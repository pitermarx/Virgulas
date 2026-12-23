-- The envelope is high-entropy base64: TOAST compression cannot shrink it and
-- only burns CPU on every write/read. Keep out-of-line storage available but
-- skip compression for the ciphertext column.
alter table "public"."outlines" alter column "data" set storage external;
