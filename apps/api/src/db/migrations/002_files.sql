-- Original files stored in Postgres, for hosts without a persistent disk (STORAGE_DRIVER=postgres).
-- Cascades from the version row, so deleting a document or account removes its file in the
-- same transaction, with nothing left on any disk to clean up.
CREATE TABLE files (
  version_id uuid PRIMARY KEY REFERENCES document_versions(id) ON DELETE CASCADE,
  user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  data       bytea NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE files ALTER COLUMN data SET STORAGE EXTERNAL; -- already compressed formats; skip TOAST compression
ALTER TABLE files ENABLE ROW LEVEL SECURITY;
ALTER TABLE files FORCE ROW LEVEL SECURITY;
CREATE POLICY owner_only ON files USING (user_id = app_user_id()) WITH CHECK (user_id = app_user_id());
