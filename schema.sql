CREATE TABLE device (
  device_id TEXT PRIMARY KEY,
  public_key TEXT NOT NULL,
  label TEXT NOT NULL,
  next_seq INTEGER NOT NULL DEFAULT 1,
  created_ns INTEGER NOT NULL
) STRICT;

CREATE TABLE instance_snapshot (
  instance_id TEXT PRIMARY KEY,
  app_version TEXT NOT NULL,
  build_commit TEXT NOT NULL,
  worktree_dirty INTEGER NOT NULL CHECK (worktree_dirty IN (0, 1)),
  source_fingerprint TEXT NOT NULL,
  data_dir_digest TEXT NOT NULL CHECK (length(data_dir_digest) = 64),
  doctor_json TEXT NOT NULL CHECK (json_valid(doctor_json)),
  os_json TEXT NOT NULL CHECK (json_valid(os_json)),
  captured_ns INTEGER NOT NULL
) STRICT;

CREATE TABLE run (
  run_key INTEGER PRIMARY KEY,
  run_id TEXT NOT NULL UNIQUE,
  device_id TEXT NOT NULL REFERENCES device(device_id),
  device_seq INTEGER NOT NULL,
  instance_id TEXT NOT NULL REFERENCES instance_snapshot(instance_id),
  status TEXT NOT NULL CHECK (status IN ('recording', 'sealed', 'incomplete')),
  skill TEXT NOT NULL,
  agent_json TEXT NOT NULL CHECK (json_valid(agent_json)),
  started_wall_ns INTEGER NOT NULL,
  ended_wall_ns INTEGER,
  source_commit TEXT NOT NULL,
  feature_map_digest TEXT NOT NULL,
  capture_level TEXT NOT NULL CHECK (capture_level IN ('verdict', 'events', 'frames')),
  events_lost INTEGER NOT NULL DEFAULT 0,
  event_expires_ns INTEGER,
  manifest_digest TEXT UNIQUE,
  signature TEXT
) STRICT;
CREATE INDEX run_started_idx ON run(started_wall_ns DESC);

CREATE TABLE feature_ref (
  run_key INTEGER NOT NULL REFERENCES run(run_key),
  feature_id TEXT NOT NULL,
  feature_path TEXT NOT NULL,
  subfeature_id TEXT NOT NULL,
  entry_point TEXT NOT NULL,
  recipe_digest TEXT NOT NULL,
  feature_file_digest TEXT NOT NULL CHECK (length(feature_file_digest) = 64),
  recipe_json TEXT NOT NULL CHECK (json_valid(recipe_json)),
  PRIMARY KEY (run_key, feature_id)
) STRICT, WITHOUT ROWID;
CREATE INDEX feature_ref_lookup_idx ON feature_ref(feature_id, run_key);

CREATE TABLE step (
  run_key INTEGER NOT NULL,
  step_no INTEGER NOT NULL,
  feature_id TEXT NOT NULL,
  recipe_step_id TEXT NOT NULL,
  attempt_no INTEGER NOT NULL DEFAULT 1,
  surface TEXT NOT NULL CHECK (surface IN ('browser', 'desktop', 'ios', 'cli', 'http', 'database')),
  intent TEXT NOT NULL,
  action_json TEXT NOT NULL CHECK (json_valid(action_json)),
  expected_json TEXT NOT NULL CHECK (json_valid(expected_json)),
  observed_json TEXT CHECK (observed_json IS NULL OR json_valid(observed_json)),
  result TEXT CHECK (result IN ('pass', 'fail', 'skip')),
  started_mono_ns INTEGER NOT NULL,
  ended_mono_ns INTEGER,
  entry_way TEXT,
  outcome_check TEXT,
  review_json TEXT CHECK (review_json IS NULL OR json_valid(review_json)),
  PRIMARY KEY (run_key, step_no),
  UNIQUE (run_key, feature_id, recipe_step_id, attempt_no),
  FOREIGN KEY (run_key, feature_id) REFERENCES feature_ref(run_key, feature_id)
) STRICT, WITHOUT ROWID;

CREATE TABLE event (
  run_key INTEGER NOT NULL REFERENCES run(run_key),
  seq INTEGER NOT NULL,
  mono_ns INTEGER NOT NULL,
  wall_ns INTEGER NOT NULL,
  step_no INTEGER,
  kind TEXT NOT NULL,
  payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
  prev_hash TEXT,
  event_hash TEXT NOT NULL,
  PRIMARY KEY (run_key, seq),
  FOREIGN KEY (run_key, step_no) REFERENCES step(run_key, step_no)
) STRICT, WITHOUT ROWID;
CREATE INDEX event_kind_time_idx ON event(run_key, kind, mono_ns)
  WHERE kind IN ('assertion', 'console_error', 'state_delta', 'timing', 'anomaly');

CREATE TABLE sample (
  run_key INTEGER NOT NULL REFERENCES run(run_key),
  series_id INTEGER NOT NULL,
  mono_ns INTEGER NOT NULL,
  sample_no INTEGER NOT NULL,
  step_no INTEGER,
  value REAL NOT NULL,
  unit TEXT NOT NULL,
  PRIMARY KEY (run_key, series_id, mono_ns, sample_no),
  FOREIGN KEY (run_key, step_no) REFERENCES step(run_key, step_no)
) STRICT, WITHOUT ROWID;

CREATE TABLE moment (
  run_key INTEGER NOT NULL REFERENCES run(run_key),
  moment_no INTEGER NOT NULL,
  step_no INTEGER,
  name TEXT NOT NULL,
  tags_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(tags_json)),
  duration_ms REAL NOT NULL,
  budget_ms REAL,
  outcome TEXT NOT NULL CHECK (outcome IN ('ok', 'abandoned', 'error')),
  machine_json TEXT NOT NULL CHECK (json_valid(machine_json)),
  PRIMARY KEY (run_key, moment_no),
  FOREIGN KEY (run_key, step_no) REFERENCES step(run_key, step_no)
) STRICT, WITHOUT ROWID;
CREATE INDEX moment_name_idx ON moment(name, run_key);

CREATE TABLE blob (
  digest TEXT PRIMARY KEY CHECK (length(digest) = 64),
  raw_bytes INTEGER NOT NULL,
  stored_bytes INTEGER NOT NULL,
  media_type TEXT NOT NULL,
  codec TEXT NOT NULL,
  local_state TEXT NOT NULL CHECK (local_state IN ('present', 'evicted', 'remote-only')),
  created_ns INTEGER NOT NULL
) STRICT, WITHOUT ROWID;

CREATE TABLE blob_ref (
  ref_id INTEGER PRIMARY KEY,
  run_key INTEGER NOT NULL REFERENCES run(run_key),
  step_no INTEGER,
  event_seq INTEGER,
  role TEXT NOT NULL CHECK (role IN ('step-screenshot', 'step-before', 'ring-frame', 'crop', 'dom', 'accessibility', 'trace', 'transcript', 'http', 'rows', 'video')),
  kept_because TEXT NOT NULL CHECK (kept_because IN ('checkpoint', 'failed-check', 'long-frame', 'layout-shift', 'console-error', 'budget-miss', 'manual')),
  mono_ns INTEGER,
  digest TEXT NOT NULL REFERENCES blob(digest),
  expires_ns INTEGER,
  FOREIGN KEY (run_key, step_no) REFERENCES step(run_key, step_no),
  FOREIGN KEY (run_key, event_seq) REFERENCES event(run_key, seq)
) STRICT;
CREATE INDEX blob_ref_run_idx ON blob_ref(run_key, step_no, role);

CREATE TABLE verdict (
  verdict_id TEXT PRIMARY KEY,
  run_key INTEGER NOT NULL REFERENCES run(run_key),
  feature_id TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN
    ('verified-live', 'failed', 'source-only', 'blocked', 'verified-unreachable', 'skipped-not-verified')),
  prerequisite TEXT,
  policy_version TEXT NOT NULL,
  basis_digest TEXT NOT NULL,
  reason_json TEXT NOT NULL CHECK (json_valid(reason_json)),
  supersedes_verdict_id TEXT REFERENCES verdict(verdict_id),
  created_ns INTEGER NOT NULL,
  checks_json TEXT CHECK (checks_json IS NULL OR json_valid(checks_json)),
  FOREIGN KEY (run_key, feature_id) REFERENCES feature_ref(run_key, feature_id),
  CHECK (state NOT IN ('blocked', 'verified-unreachable') OR (prerequisite IS NOT NULL AND length(trim(prerequisite)) > 0))
) STRICT;
CREATE INDEX verdict_feature_idx ON verdict(feature_id, created_ns DESC);

CREATE TABLE evidence_link (
  link_id TEXT PRIMARY KEY,
  run_key INTEGER NOT NULL REFERENCES run(run_key),
  step_no INTEGER,
  kind TEXT NOT NULL CHECK (kind IN ('sentry-event', 'sentry-replay', 'pull-request', 'commit', 'issue', 'thread', 'other')),
  external_id TEXT NOT NULL,
  url TEXT,
  created_ns INTEGER NOT NULL,
  FOREIGN KEY (run_key, step_no) REFERENCES step(run_key, step_no)
) STRICT;
CREATE INDEX evidence_link_external_idx ON evidence_link(kind, external_id);

CREATE TABLE note (
  note_id TEXT PRIMARY KEY,
  device_id TEXT NOT NULL,
  device_seq INTEGER NOT NULL,
  target_kind TEXT NOT NULL CHECK (target_kind IN ('run', 'verdict', 'feature')),
  target_id TEXT NOT NULL,
  field TEXT NOT NULL CHECK (field IN ('triage', 'comment', 'label-add', 'label-remove', 'link', 'pin')),
  value_json TEXT NOT NULL CHECK (json_valid(value_json)),
  actor TEXT NOT NULL,
  created_ns INTEGER NOT NULL,
  log_position INTEGER,
  UNIQUE (device_id, device_seq)
) STRICT;
CREATE INDEX note_target_idx ON note(target_kind, target_id, field, log_position);

CREATE TABLE freshness (
  feature_id TEXT PRIMARY KEY,
  current_commit TEXT NOT NULL,
  last_live_verdict_id TEXT REFERENCES verdict(verdict_id),
  last_live_commit TEXT,
  changed_files_since_proof INTEGER,
  recipe_changed INTEGER NOT NULL DEFAULT 0 CHECK (recipe_changed IN (0, 1)),
  computed_ns INTEGER NOT NULL
) STRICT;

CREATE TABLE remote (
  remote_id TEXT PRIMARY KEY,
  url TEXT NOT NULL,
  project TEXT NOT NULL,
  pulled_log_position INTEGER NOT NULL DEFAULT 0,
  publish_policy TEXT NOT NULL CHECK (publish_policy IN ('manual', 'verdicts', 'all-scrubbed'))
) STRICT;

CREATE TABLE outbox (
  remote_id TEXT NOT NULL REFERENCES remote(remote_id),
  kind TEXT NOT NULL CHECK (kind IN ('bundle', 'note')),
  item_id TEXT NOT NULL,
  scrub_report_digest TEXT,
  state TEXT NOT NULL CHECK (state IN ('queued', 'blobs-uploading', 'committing', 'accepted', 'refused')),
  upload_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(upload_json)),
  log_position INTEGER,
  updated_ns INTEGER NOT NULL,
  PRIMARY KEY (remote_id, kind, item_id)
) STRICT, WITHOUT ROWID;

CREATE TRIGGER verdict_requires_doctor BEFORE INSERT ON verdict
WHEN NEW.state = 'verified-live' AND NOT EXISTS (
  SELECT 1 FROM run JOIN instance_snapshot USING (instance_id)
  WHERE run_key = NEW.run_key
    AND json_extract(doctor_json, '$.healthy') = 1
    AND json_array_length(doctor_json, '$.checks') > 0
    AND NOT EXISTS (SELECT 1 FROM json_each(doctor_json, '$.checks')
                    WHERE json_extract(value, '$.status') = 'fail')
)
BEGIN
  SELECT RAISE(ABORT, 'verified-live requires a passing doctor stamp from this run');
END;

CREATE TRIGGER immutable_bundle_update BEFORE UPDATE ON run
WHEN OLD.manifest_digest IS NOT NULL
BEGIN SELECT RAISE(ABORT, 'sealed bundle is immutable'); END;

CREATE TRIGGER immutable_bundle_delete BEFORE DELETE ON run
WHEN OLD.manifest_digest IS NOT NULL
BEGIN SELECT RAISE(ABORT, 'sealed bundle is immutable'); END;

CREATE TRIGGER immutable_instance BEFORE UPDATE ON instance_snapshot
WHEN EXISTS (SELECT 1 FROM run WHERE instance_id = OLD.instance_id)
BEGIN SELECT RAISE(ABORT, 'recorded instance is immutable'); END;

CREATE TRIGGER immutable_blob_identity BEFORE UPDATE ON blob
WHEN NEW.digest <> OLD.digest OR NEW.raw_bytes <> OLD.raw_bytes OR NEW.stored_bytes <> OLD.stored_bytes
  OR NEW.media_type <> OLD.media_type OR NEW.codec <> OLD.codec
BEGIN SELECT RAISE(ABORT, 'blob identity is immutable'); END;
