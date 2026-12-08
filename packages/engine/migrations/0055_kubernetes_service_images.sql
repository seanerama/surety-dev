-- The kubernetes adapter's service mode (the M7 plan §3n, rows M656 to M660;
-- the director brief of 2026-12-04, deliverables 2 and 3). The schema only;
-- what writes and reads it is the engine's code.
--
-- Tables added:
--   - kubernetes_image_records (M656): the mapping from a sealed candidate to
--     a runnable image, recorded when the operator names it (POST
--     /v1/projects/:p/environments/:e/images). Surety never builds or
--     publishes an image: `built_by` and `published_by` are who the operator
--     says did. `image_digest` is the manifest digest the engine read from
--     the registry (the image reference's own, verified against the bytes
--     served); `identity_source` says how the image was tied to the
--     candidate's `artifact_digest`: `image_label` (its config's
--     io.surety.artifact_digest label, read at the record) or
--     `runtime_identity` (no label read: the running /__surety/identity
--     decides at verification). `version` is the io.surety.version label,
--     or NULL when none was read.
--
-- Columns added:
--   - operation_attempts.workload_facts (M657, M659): what the adapter read
--     of a kubernetes service-mode generation once its rollout was
--     available, canonical JSON {image_digest, image_ids: [...],
--     artifact_digest, version, schema, read_at}; NULL for every other
--     attempt and every attempt recorded before this migration (not read,
--     never inferred);
--   - deployment_requests.recovery (M660): a request the owner made for the
--     environment's verified candidate while its latest deployment failed,
--     canonical JSON {initiated_by: 'owner', from_generation,
--     serving_generation, to_generation, at} (to_generation NULL until its
--     attempt starts); NULL for every other request.
CREATE TABLE kubernetes_image_records (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  project TEXT NOT NULL REFERENCES projects(id),
  environment TEXT NOT NULL REFERENCES environments(id),
  candidate TEXT NOT NULL REFERENCES candidates(id),
  artifact_digest TEXT NOT NULL,
  image_ref TEXT NOT NULL,
  image_digest TEXT NOT NULL,
  version TEXT,
  built_by TEXT NOT NULL,
  published_by TEXT NOT NULL,
  identity_source TEXT NOT NULL CHECK (identity_source IN ('image_label', 'runtime_identity')),
  recorded_at TEXT NOT NULL,
  UNIQUE (environment, candidate, image_digest)
);
CREATE INDEX kubernetes_image_records_candidate ON kubernetes_image_records (environment, candidate);
CREATE TRIGGER kubernetes_image_records_fixed BEFORE UPDATE ON kubernetes_image_records
BEGIN
  SELECT RAISE(ABORT, 'kubernetes_image_records: a record is never edited; a new image is a new record');
END;
ALTER TABLE operation_attempts ADD COLUMN workload_facts TEXT;
ALTER TABLE deployment_requests ADD COLUMN recovery TEXT;
