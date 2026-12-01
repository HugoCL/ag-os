import type { DatabaseSync } from "node:sqlite";

const sourceMigration = `
    ALTER TABLE chat ADD COLUMN externally_sourced INTEGER NOT NULL DEFAULT 0 CHECK (externally_sourced IN (0, 1));
    ALTER TABLE chat_turn ADD COLUMN source_ids TEXT;
    CREATE TABLE chat_source_result (
      org_id TEXT NOT NULL,
      id TEXT NOT NULL,
      turn_id TEXT NOT NULL,
      source_id TEXT NOT NULL,
      source_key TEXT NOT NULL,
      label TEXT NOT NULL,
      excerpt TEXT NOT NULL,
      PRIMARY KEY (org_id, id),
      UNIQUE (org_id, turn_id, source_id),
      FOREIGN KEY (org_id, turn_id) REFERENCES chat_turn(org_id, id) ON DELETE CASCADE
    ) STRICT;
  `;

export const migrations = [
  `
    CREATE TABLE org (
      org_id TEXT PRIMARY KEY NOT NULL
    ) STRICT;
    CREATE TABLE workspace (
      org_id TEXT NOT NULL REFERENCES org(org_id),
      id TEXT NOT NULL,
      name TEXT NOT NULL,
      PRIMARY KEY (org_id, id)
    ) STRICT;
    CREATE TABLE bundle (
      org_id TEXT NOT NULL REFERENCES org(org_id),
      id TEXT NOT NULL,
      manifest TEXT NOT NULL,
      PRIMARY KEY (org_id, id)
    ) STRICT;
    CREATE TABLE blob (
      org_id TEXT NOT NULL REFERENCES org(org_id),
      hash TEXT NOT NULL,
      bytes BLOB NOT NULL,
      PRIMARY KEY (org_id, hash)
    ) STRICT;
    CREATE TABLE bundle_file (
      org_id TEXT NOT NULL,
      bundle_id TEXT NOT NULL,
      path TEXT NOT NULL,
      blob_hash TEXT NOT NULL,
      PRIMARY KEY (org_id, bundle_id, path),
      FOREIGN KEY (org_id, bundle_id) REFERENCES bundle(org_id, id),
      FOREIGN KEY (org_id, blob_hash) REFERENCES blob(org_id, hash)
    ) STRICT;
    CREATE TABLE app (
      org_id TEXT NOT NULL,
      id TEXT NOT NULL,
      name TEXT NOT NULL,
      workspace_id TEXT NOT NULL,
      bundle_id TEXT NOT NULL,
      runtime TEXT NOT NULL CHECK (runtime IN ('isolate', 'container')),
      PRIMARY KEY (org_id, id),
      FOREIGN KEY (org_id, workspace_id) REFERENCES workspace(org_id, id),
      FOREIGN KEY (org_id, bundle_id) REFERENCES bundle(org_id, id)
    ) STRICT;
    CREATE TABLE audit_event (
      org_id TEXT NOT NULL REFERENCES org(org_id),
      sequence INTEGER NOT NULL,
      at TEXT NOT NULL,
      kind TEXT NOT NULL,
      subject_id TEXT NOT NULL,
      previous_hash TEXT,
      hash TEXT NOT NULL,
      PRIMARY KEY (org_id, sequence)
    ) STRICT;
  `,
  `
    ALTER TABLE audit_event ADD COLUMN detail TEXT;
    CREATE TABLE resource (
      org_id TEXT NOT NULL,
      id TEXT NOT NULL,
      workspace_id TEXT NOT NULL,
      type TEXT NOT NULL CHECK (type IN ('kv')),
      PRIMARY KEY (org_id, id),
      FOREIGN KEY (org_id, workspace_id) REFERENCES workspace(org_id, id)
    ) STRICT;
    CREATE TABLE capability_grant (
      org_id TEXT NOT NULL,
      id TEXT NOT NULL,
      app_id TEXT NOT NULL,
      resource_id TEXT NOT NULL,
      binding TEXT NOT NULL,
      methods TEXT NOT NULL,
      revoked_at TEXT,
      PRIMARY KEY (org_id, id),
      FOREIGN KEY (org_id, app_id) REFERENCES app(org_id, id),
      FOREIGN KEY (org_id, resource_id) REFERENCES resource(org_id, id)
    ) STRICT;
    CREATE UNIQUE INDEX capability_grant_live_binding
      ON capability_grant (org_id, app_id, binding) WHERE revoked_at IS NULL;
    CREATE TABLE process (
      org_id TEXT NOT NULL,
      id TEXT NOT NULL,
      app_id TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('running', 'stopped')),
      PRIMARY KEY (org_id, id),
      FOREIGN KEY (org_id, app_id) REFERENCES app(org_id, id)
    ) STRICT;
    CREATE TABLE kv_entry (
      org_id TEXT NOT NULL,
      resource_id TEXT NOT NULL,
      key TEXT NOT NULL,
      value TEXT NOT NULL,
      PRIMARY KEY (org_id, resource_id, key),
      FOREIGN KEY (org_id, resource_id) REFERENCES resource(org_id, id)
    ) STRICT;
  `,
  `
    ALTER TABLE resource RENAME TO resource_v2;
    ALTER TABLE capability_grant RENAME TO capability_grant_v2;
    ALTER TABLE kv_entry RENAME TO kv_entry_v2;
    DROP INDEX capability_grant_live_binding;
    CREATE TABLE resource (
      org_id TEXT NOT NULL,
      id TEXT NOT NULL,
      workspace_id TEXT NOT NULL,
      type TEXT NOT NULL CHECK (type IN ('kv', 'sqlite')),
      PRIMARY KEY (org_id, id),
      FOREIGN KEY (org_id, workspace_id) REFERENCES workspace(org_id, id)
    ) STRICT;
    CREATE TABLE capability_grant (
      org_id TEXT NOT NULL,
      id TEXT NOT NULL,
      app_id TEXT NOT NULL,
      resource_id TEXT NOT NULL,
      binding TEXT NOT NULL,
      methods TEXT NOT NULL,
      revoked_at TEXT,
      PRIMARY KEY (org_id, id),
      FOREIGN KEY (org_id, app_id) REFERENCES app(org_id, id),
      FOREIGN KEY (org_id, resource_id) REFERENCES resource(org_id, id)
    ) STRICT;
    CREATE UNIQUE INDEX capability_grant_live_binding
      ON capability_grant (org_id, app_id, binding) WHERE revoked_at IS NULL;
    CREATE TABLE kv_entry (
      org_id TEXT NOT NULL,
      resource_id TEXT NOT NULL,
      key TEXT NOT NULL,
      value TEXT NOT NULL,
      PRIMARY KEY (org_id, resource_id, key),
      FOREIGN KEY (org_id, resource_id) REFERENCES resource(org_id, id)
    ) STRICT;
    INSERT INTO resource SELECT * FROM resource_v2;
    INSERT INTO capability_grant SELECT * FROM capability_grant_v2;
    INSERT INTO kv_entry SELECT * FROM kv_entry_v2;
    DROP TABLE kv_entry_v2;
    DROP TABLE capability_grant_v2;
    DROP TABLE resource_v2;
  `,
  `
    CREATE TABLE user (
      org_id TEXT NOT NULL REFERENCES org(org_id),
      id TEXT NOT NULL,
      issuer TEXT NOT NULL,
      subject TEXT NOT NULL,
      email TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('admin', 'member')),
      PRIMARY KEY (org_id, id),
      UNIQUE (org_id, issuer, subject)
    ) STRICT;
    CREATE TABLE session (
      org_id TEXT NOT NULL,
      hash TEXT NOT NULL,
      user_id TEXT NOT NULL,
      expires INTEGER NOT NULL,
      PRIMARY KEY (org_id, hash),
      FOREIGN KEY (org_id, user_id) REFERENCES user(org_id, id)
    ) STRICT;
    CREATE TABLE api_token (
      org_id TEXT NOT NULL,
      hash TEXT NOT NULL,
      id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      name TEXT NOT NULL,
      expires INTEGER NOT NULL,
      PRIMARY KEY (org_id, hash),
      UNIQUE (org_id, id),
      FOREIGN KEY (org_id, user_id) REFERENCES user(org_id, id)
    ) STRICT;
    ALTER TABLE workspace ADD COLUMN owner_id TEXT;
    CREATE TABLE bundle_owner (
      org_id TEXT NOT NULL,
      bundle_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      PRIMARY KEY (org_id, bundle_id, user_id),
      FOREIGN KEY (org_id, bundle_id) REFERENCES bundle(org_id, id),
      FOREIGN KEY (org_id, user_id) REFERENCES user(org_id, id)
    ) STRICT;
    ALTER TABLE bundle ADD COLUMN local_owner INTEGER NOT NULL DEFAULT 1 CHECK (local_owner IN (0, 1));
    ALTER TABLE audit_event ADD COLUMN actor_id TEXT;
    CREATE UNIQUE INDEX audit_refused_attempt ON audit_event (org_id, subject_id, actor_id) WHERE kind = 'auth.refused';
  `,
  `
    ALTER TABLE process ADD COLUMN exit_reason TEXT;
    CREATE TABLE workspace_bundle (
      org_id TEXT NOT NULL,
      workspace_id TEXT NOT NULL,
      bundle_id TEXT NOT NULL,
      PRIMARY KEY (org_id, workspace_id, bundle_id),
      FOREIGN KEY (org_id, workspace_id) REFERENCES workspace(org_id, id),
      FOREIGN KEY (org_id, bundle_id) REFERENCES bundle(org_id, id)
    ) STRICT;
  `,
  `
    INSERT OR IGNORE INTO workspace_bundle (org_id, workspace_id, bundle_id)
      SELECT org_id, workspace_id, bundle_id FROM app;
    CREATE TABLE org_policy (
      org_id TEXT NOT NULL REFERENCES org(org_id),
      key TEXT NOT NULL,
      value REAL NOT NULL,
      PRIMARY KEY (org_id, key)
    ) STRICT;
    ALTER TABLE user ADD COLUMN role_managed INTEGER NOT NULL DEFAULT 0 CHECK (role_managed IN (0, 1));
    CREATE INDEX app_in_workspace ON app (org_id, workspace_id, bundle_id);
    CREATE INDEX running_process_by_app ON process (org_id, app_id) WHERE state = 'running';
    CREATE TABLE audit_anchor (
      org_id TEXT PRIMARY KEY NOT NULL REFERENCES org(org_id),
      sequence INTEGER NOT NULL,
      hash TEXT NOT NULL
    ) STRICT;
    CREATE TABLE observation (
      org_id TEXT NOT NULL REFERENCES org(org_id),
      sequence INTEGER NOT NULL,
      process_id TEXT NOT NULL,
      grant_id TEXT NOT NULL,
      resource_id TEXT NOT NULL,
      PRIMARY KEY (org_id, sequence)
    ) STRICT;
  `,
  `
    ALTER TABLE capability_grant ADD COLUMN approval TEXT NOT NULL DEFAULT 'auto' CHECK (approval IN ('auto', 'manual'));
    CREATE TABLE action (
      org_id TEXT NOT NULL,
      id TEXT NOT NULL,
      grant_id TEXT NOT NULL,
      process_id TEXT NOT NULL,
      method TEXT NOT NULL,
      args TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('proposed', 'approved', 'denied', 'applying', 'applied', 'failed', 'unknown')),
      PRIMARY KEY (org_id, id),
      FOREIGN KEY (org_id, grant_id) REFERENCES capability_grant(org_id, id),
      FOREIGN KEY (org_id, process_id) REFERENCES process(org_id, id)
    ) STRICT;
    CREATE INDEX action_by_grant_state ON action (org_id, grant_id, state);
    CREATE INDEX action_recovery ON action (state) WHERE state IN ('approved', 'applying');
  `,
  `
    CREATE TABLE app_publication (
      org_id TEXT NOT NULL REFERENCES org(org_id),
      id TEXT NOT NULL,
      origin TEXT NOT NULL,
      app_id TEXT NOT NULL,
      active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
      PRIMARY KEY (org_id, id),
      FOREIGN KEY (org_id, app_id) REFERENCES app(org_id, id)
    ) STRICT;
    CREATE UNIQUE INDEX app_publication_live_origin ON app_publication (origin) WHERE active = 1;
    CREATE TABLE app_handoff (
      org_id TEXT NOT NULL,
      hash TEXT NOT NULL,
      publication_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      binding TEXT NOT NULL,
      expires INTEGER NOT NULL,
      PRIMARY KEY (org_id, hash),
      FOREIGN KEY (org_id, publication_id) REFERENCES app_publication(org_id, id),
      FOREIGN KEY (org_id, user_id) REFERENCES user(org_id, id)
    ) STRICT;
    CREATE TABLE app_session (
      org_id TEXT NOT NULL,
      hash TEXT NOT NULL,
      publication_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      expires INTEGER NOT NULL,
      PRIMARY KEY (org_id, hash),
      FOREIGN KEY (org_id, publication_id) REFERENCES app_publication(org_id, id),
      FOREIGN KEY (org_id, user_id) REFERENCES user(org_id, id)
    ) STRICT;
  `,
  `
    CREATE TABLE chat (
      org_id TEXT NOT NULL,
      id TEXT NOT NULL,
      workspace_id TEXT NOT NULL,
      owner_id TEXT NOT NULL,
      title TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (org_id, id),
      FOREIGN KEY (org_id, workspace_id) REFERENCES workspace(org_id, id),
      FOREIGN KEY (org_id, owner_id) REFERENCES user(org_id, id)
    ) STRICT;
    CREATE INDEX chat_by_owner_updated ON chat (org_id, owner_id, updated_at DESC, id DESC);
    CREATE INDEX chat_by_owner_workspace_updated ON chat (org_id, owner_id, workspace_id, updated_at DESC, id DESC);
    CREATE TABLE chat_turn (
      org_id TEXT NOT NULL,
      chat_id TEXT NOT NULL,
      sequence INTEGER NOT NULL,
      id TEXT NOT NULL,
      request_id TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('streaming', 'completed', 'cancelled', 'failed', 'interrupted')),
      user_message TEXT NOT NULL,
      assistant_message TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (org_id, chat_id, sequence),
      UNIQUE (org_id, id),
      UNIQUE (org_id, chat_id, request_id),
      FOREIGN KEY (org_id, chat_id) REFERENCES chat(org_id, id)
    ) STRICT;
    CREATE UNIQUE INDEX chat_turn_in_flight ON chat_turn (org_id, chat_id) WHERE state = 'streaming';
    CREATE INDEX chat_turn_recovery ON chat_turn (state) WHERE state = 'streaming';
  `,
  sourceMigration,
  (db: DatabaseSync) => {
    // Main and the App Draft branch both assigned version 10 to different migrations.
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'chat_source_result'").get()) {
      db.exec(sourceMigration);
    }
    db.exec(`
    CREATE TABLE IF NOT EXISTS app_draft (
      org_id TEXT NOT NULL,
      id TEXT NOT NULL,
      workspace_id TEXT NOT NULL,
      owner_id TEXT NOT NULL,
      chat_id TEXT NOT NULL,
      spec TEXT NOT NULL CHECK (json_valid(spec)),
      state TEXT NOT NULL CHECK (state IN ('previewed', 'cancelled', 'confirmed')),
      app_id TEXT CHECK ((state = 'confirmed') = (app_id IS NOT NULL)),
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (org_id, id),
      UNIQUE (org_id, app_id),
      FOREIGN KEY (org_id, workspace_id) REFERENCES workspace(org_id, id),
      FOREIGN KEY (org_id, owner_id) REFERENCES user(org_id, id),
      FOREIGN KEY (org_id, app_id) REFERENCES app(org_id, id)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS app_draft_by_chat ON app_draft (org_id, owner_id, chat_id, created_at);
  `);
  },
  `
    ALTER TABLE chat_source_result ADD COLUMN rows TEXT CHECK (json_valid(rows));
    ALTER TABLE app_draft ADD COLUMN source_seed TEXT CHECK (json_valid(source_seed));
  `,
  `
    CREATE TABLE app_access_policy (
      org_id TEXT NOT NULL,
      app_id TEXT NOT NULL,
      provider TEXT,
      version INTEGER NOT NULL,
      PRIMARY KEY (org_id, app_id),
      FOREIGN KEY (org_id, app_id) REFERENCES app(org_id, id)
    ) STRICT;
    CREATE TABLE app_identity_link (
      org_id TEXT NOT NULL,
      app_id TEXT NOT NULL,
      provider TEXT NOT NULL,
      issuer TEXT NOT NULL,
      subject TEXT NOT NULL,
      user_id TEXT NOT NULL,
      PRIMARY KEY (org_id, app_id, provider, issuer, subject),
      UNIQUE (org_id, app_id, provider, user_id),
      FOREIGN KEY (org_id, app_id) REFERENCES app(org_id, id),
      FOREIGN KEY (org_id, user_id) REFERENCES user(org_id, id)
    ) STRICT;
    CREATE TABLE app_link_attempt (
      hash TEXT PRIMARY KEY,
      org_id TEXT NOT NULL,
      publication_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      provider TEXT NOT NULL,
      version INTEGER NOT NULL,
      binding TEXT NOT NULL,
      expires INTEGER NOT NULL,
      issuer TEXT,
      subject TEXT,
      FOREIGN KEY (org_id, publication_id) REFERENCES app_publication(org_id, id),
      FOREIGN KEY (org_id, user_id) REFERENCES user(org_id, id)
    ) STRICT;
    ALTER TABLE app_session ADD COLUMN provider TEXT;
    ALTER TABLE app_session ADD COLUMN version INTEGER NOT NULL DEFAULT 0;
  `,
  `
    CREATE TABLE chat_share (
      org_id TEXT NOT NULL,
      id TEXT NOT NULL,
      owner_id TEXT NOT NULL,
      recipient_id TEXT NOT NULL,
      recipient_email TEXT NOT NULL,
      title TEXT NOT NULL,
      messages TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      revoked_at INTEGER,
      PRIMARY KEY (org_id, id),
      FOREIGN KEY (org_id, owner_id) REFERENCES user(org_id, id),
      FOREIGN KEY (org_id, recipient_id) REFERENCES user(org_id, id)
    ) STRICT;
    CREATE INDEX chat_share_owner ON chat_share (org_id, owner_id, created_at DESC, id DESC);
  `,
  `
    CREATE TABLE recipient_grant (
      org_id TEXT NOT NULL,
      id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('chat_share', 'blueprint_share')),
      owner_id TEXT NOT NULL,
      recipient_id TEXT NOT NULL,
      recipient_email TEXT NOT NULL,
      payload TEXT NOT NULL CHECK (json_valid(payload)),
      created_at INTEGER NOT NULL,
      revoked_at INTEGER,
      PRIMARY KEY (org_id, id),
      FOREIGN KEY (org_id, owner_id) REFERENCES user(org_id, id),
      FOREIGN KEY (org_id, recipient_id) REFERENCES user(org_id, id)
    ) STRICT;
    CREATE INDEX recipient_grant_owner ON recipient_grant (org_id, kind, owner_id, created_at DESC, id DESC);
    INSERT INTO recipient_grant
      SELECT org_id, id, 'chat_share', owner_id, recipient_id, recipient_email,
             json_object('title', title, 'messages', json(messages)), created_at, revoked_at
      FROM chat_share;
    DROP TABLE chat_share;

    CREATE TABLE blueprint_install (
      org_id TEXT NOT NULL,
      recipient_id TEXT NOT NULL,
      request_id TEXT NOT NULL,
      share_id TEXT NOT NULL,
      workspace_id TEXT NOT NULL,
      app_id TEXT NOT NULL,
      spec TEXT NOT NULL CHECK (json_valid(spec)),
      installed_at INTEGER NOT NULL,
      PRIMARY KEY (org_id, recipient_id, request_id),
      UNIQUE (org_id, app_id),
      FOREIGN KEY (org_id, recipient_id) REFERENCES user(org_id, id),
      FOREIGN KEY (org_id, share_id) REFERENCES recipient_grant(org_id, id),
      FOREIGN KEY (org_id, workspace_id) REFERENCES workspace(org_id, id),
      FOREIGN KEY (org_id, app_id) REFERENCES app(org_id, id)
    ) STRICT;

    CREATE VIEW shell_app_spec AS
      SELECT d.org_id, d.app_id, d.spec, d.source_seed IS NOT NULL AS sourced, d.updated_at
      FROM app_draft d WHERE d.app_id IS NOT NULL
      UNION ALL
      SELECT org_id, app_id, spec, 0, installed_at
      FROM blueprint_install;
  `,
  `
    CREATE TABLE data_requirement (
      org_id TEXT NOT NULL REFERENCES org(org_id),
      subject_kind TEXT NOT NULL CHECK (subject_kind IN ('chat', 'app', 'resource')),
      subject_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      source_id TEXT NOT NULL,
      source_key TEXT NOT NULL,
      credential_ref TEXT CHECK (credential_ref IS NULL OR credential_ref <> ''),
      label TEXT NOT NULL,
      recorded_at INTEGER NOT NULL
    ) STRICT;
    CREATE UNIQUE INDEX data_requirement_identity ON data_requirement
      (org_id, subject_kind, subject_id, kind, source_id, source_key, ifnull(credential_ref, ''));

    INSERT INTO data_requirement
      SELECT c.org_id, 'chat', c.id, 'mcp_source', s.source_id, s.source_key, NULL, s.label,
             CAST(strftime('%s', 'now') AS INTEGER) * 1000
      FROM chat_source_result s
      JOIN chat_turn t ON t.org_id = s.org_id AND t.id = s.turn_id
      JOIN chat c ON c.org_id = t.org_id AND c.id = t.chat_id
      WHERE s.source_id <> '' AND s.source_key <> '' ORDER BY s.rowid
      ON CONFLICT DO NOTHING;
    INSERT INTO data_requirement
      SELECT c.org_id, 'chat', c.id, 'unverifiable', '', '', NULL, 'Fuente no verificable',
             CAST(strftime('%s', 'now') AS INTEGER) * 1000
      FROM chat c
      WHERE c.externally_sourced = 1 AND NOT EXISTS (
        SELECT 1 FROM data_requirement q WHERE q.org_id = c.org_id AND q.subject_kind = 'chat' AND q.subject_id = c.id)
      ON CONFLICT DO NOTHING;

    INSERT INTO data_requirement
      SELECT q.org_id, 'app', d.app_id, q.kind, q.source_id, q.source_key, q.credential_ref, q.label,
             CAST(strftime('%s', 'now') AS INTEGER) * 1000
      FROM app_draft d
      JOIN data_requirement q ON q.org_id = d.org_id AND q.subject_kind = 'chat' AND q.subject_id = d.chat_id
      WHERE d.source_seed IS NOT NULL AND d.app_id IS NOT NULL
      ORDER BY q.rowid
      ON CONFLICT DO NOTHING;
    INSERT INTO data_requirement
      SELECT d.org_id, 'app', d.app_id, 'mcp_source',
             json_extract(d.source_seed, '$.sourceId'), json_extract(d.source_seed, '$.sourceKey'), NULL,
             COALESCE((SELECT s.label FROM chat_source_result s
                       WHERE s.org_id = d.org_id AND s.id = json_extract(d.source_seed, '$.resultId')),
                      'Fuente no disponible'),
             CAST(strftime('%s', 'now') AS INTEGER) * 1000
      FROM app_draft d
      WHERE d.source_seed IS NOT NULL AND d.app_id IS NOT NULL
        AND json_type(d.source_seed, '$.sourceId') = 'text' AND length(json_extract(d.source_seed, '$.sourceId')) > 0
        AND json_type(d.source_seed, '$.sourceKey') = 'text' AND length(json_extract(d.source_seed, '$.sourceKey')) > 0
      ON CONFLICT DO NOTHING;
    INSERT INTO data_requirement
      SELECT d.org_id, 'app', d.app_id, 'unverifiable', '', '', NULL, 'Fuente no verificable',
             CAST(strftime('%s', 'now') AS INTEGER) * 1000
      FROM app_draft d
      WHERE d.source_seed IS NOT NULL AND d.app_id IS NOT NULL
        AND NOT COALESCE(
          json_type(d.source_seed, '$.sourceId') = 'text' AND length(json_extract(d.source_seed, '$.sourceId')) > 0
          AND json_type(d.source_seed, '$.sourceKey') = 'text' AND length(json_extract(d.source_seed, '$.sourceKey')) > 0,
          0)
      ON CONFLICT DO NOTHING;
    INSERT INTO data_requirement
      SELECT q.org_id, 'resource', g.resource_id, q.kind, q.source_id, q.source_key, q.credential_ref, q.label,
             CAST(strftime('%s', 'now') AS INTEGER) * 1000
      FROM data_requirement q
      JOIN capability_grant g ON g.org_id = q.org_id AND g.app_id = q.subject_id AND g.binding = 'ITEMS'
      WHERE q.subject_kind = 'app'
        AND g.rowid = (SELECT min(f.rowid) FROM capability_grant f
                       WHERE f.org_id = g.org_id AND f.app_id = g.app_id AND f.binding = 'ITEMS')
      ON CONFLICT DO NOTHING;

    DROP VIEW shell_app_spec;
    CREATE VIEW shell_app_spec AS
      SELECT d.org_id, d.app_id, d.spec, d.updated_at
      FROM app_draft d WHERE d.app_id IS NOT NULL
      UNION ALL
      SELECT org_id, app_id, spec, installed_at
      FROM blueprint_install;
    ALTER TABLE chat DROP COLUMN externally_sourced;
  `,
  `
    CREATE INDEX capability_grant_by_app ON capability_grant (org_id, app_id);
    CREATE INDEX capability_grant_by_resource ON capability_grant (org_id, resource_id);
  `,
  `
    ALTER TABLE recipient_grant ADD COLUMN requirements TEXT NOT NULL DEFAULT '[]'
      CHECK (json_valid(requirements) AND json_type(requirements) = 'array');
  `,
  `
    ALTER TABLE chat ADD COLUMN agent_profile TEXT
      CHECK (agent_profile IS NULL OR (json_valid(agent_profile) AND length(agent_profile) <= 16384));
  `,
  `
    -- The actor of the invocation that proposed the action, so an approved write keeps it.
    ALTER TABLE action ADD COLUMN actor TEXT CHECK (actor IS NULL OR json_valid(actor));
    -- Every invocation so far came from the owner of the workspace. The local owner has no user row.
    UPDATE action SET actor = (
      SELECT json_object('kind', 'person', 'userId', COALESCE(w.owner_id, 'local-owner'), 'level', 'owner')
      FROM capability_grant g
      JOIN app ON app.org_id = g.org_id AND app.id = g.app_id
      JOIN workspace w ON w.org_id = app.org_id AND w.id = app.workspace_id
      WHERE g.org_id = action.org_id AND g.id = action.grant_id
    );
  `,
  `
    -- The Bundle that \`init\` last finished for, or NULL when it has not run. It runs again for a new Bundle.
    ALTER TABLE app ADD COLUMN init_bundle TEXT;
  `,
  `
    ALTER TABLE app ADD COLUMN change_sequence INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE resource ADD COLUMN change_sequence INTEGER NOT NULL DEFAULT 0;
    CREATE TABLE change_hash_key (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      secret BLOB NOT NULL CHECK (length(secret) = 32)
    );
    INSERT INTO change_hash_key VALUES (1, randomblob(32));
  `,
  `
    ALTER TABLE app ADD COLUMN requirement_version INTEGER NOT NULL DEFAULT 0;
    CREATE TABLE flow (
      org_id TEXT NOT NULL,
      id TEXT NOT NULL,
      workspace_id TEXT NOT NULL,
      name TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
      enabled_version INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (org_id, id),
      FOREIGN KEY (org_id, workspace_id) REFERENCES workspace(org_id, id)
    ) STRICT;
    CREATE TABLE flow_version (
      org_id TEXT NOT NULL,
      flow_id TEXT NOT NULL,
      version INTEGER NOT NULL,
      spec TEXT NOT NULL CHECK (json_valid(spec)),
      created_at INTEGER NOT NULL,
      PRIMARY KEY (org_id, flow_id, version),
      FOREIGN KEY (org_id, flow_id) REFERENCES flow(org_id, id)
    ) STRICT;
    CREATE TABLE flow_run (
      org_id TEXT NOT NULL,
      id TEXT NOT NULL,
      flow_id TEXT NOT NULL,
      version INTEGER NOT NULL,
      workspace_id TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('active', 'paused', 'blocked', 'done', 'failed')),
      input TEXT NOT NULL CHECK (json_valid(input)),
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (org_id, id),
      FOREIGN KEY (org_id, flow_id, version) REFERENCES flow_version(org_id, flow_id, version),
      FOREIGN KEY (org_id, workspace_id) REFERENCES workspace(org_id, id)
    ) STRICT;
    CREATE INDEX flow_run_by_workspace ON flow_run (org_id, workspace_id, state);
    CREATE TABLE flow_step (
      org_id TEXT NOT NULL,
      id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      node_id TEXT NOT NULL,
      position INTEGER NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('ready', 'started', 'waiting', 'skipped', 'done', 'failed', 'unknown')),
      invocation_id TEXT,
      attempts TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(attempts) AND json_type(attempts) = 'array'),
      effect_marker INTEGER NOT NULL DEFAULT 0 CHECK (effect_marker IN (0, 1)),
      restart_retried INTEGER NOT NULL DEFAULT 0 CHECK (restart_retried IN (0, 1)),
      busy_waits INTEGER NOT NULL DEFAULT 0,
      not_before INTEGER NOT NULL DEFAULT 0,
      output TEXT CHECK (output IS NULL OR json_valid(output)),
      error TEXT,
      PRIMARY KEY (org_id, id),
      UNIQUE (org_id, run_id, node_id),
      FOREIGN KEY (org_id, run_id) REFERENCES flow_run(org_id, id)
    ) STRICT;
    CREATE INDEX flow_step_by_run ON flow_step (org_id, run_id, position);
    CREATE INDEX flow_step_started ON flow_step (state) WHERE state = 'started';
    CREATE TABLE flow_link (
      org_id TEXT NOT NULL,
      upstream_app_id TEXT NOT NULL,
      downstream_app_id TEXT NOT NULL,
      flow_id TEXT NOT NULL,
      version INTEGER NOT NULL,
      recorded_at INTEGER NOT NULL,
      PRIMARY KEY (org_id, upstream_app_id, downstream_app_id, flow_id),
      FOREIGN KEY (org_id, upstream_app_id) REFERENCES app(org_id, id),
      FOREIGN KEY (org_id, downstream_app_id) REFERENCES app(org_id, id),
      FOREIGN KEY (org_id, flow_id) REFERENCES flow(org_id, id)
    ) STRICT;
  `,
  `
    CREATE TABLE flow_trigger (
      org_id TEXT NOT NULL,
      flow_id TEXT NOT NULL,
      version INTEGER NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('trigger.schedule', 'trigger.change')),
      cursor INTEGER NOT NULL,
      PRIMARY KEY (org_id, flow_id, version),
      FOREIGN KEY (org_id, flow_id, version) REFERENCES flow_version(org_id, flow_id, version)
    ) STRICT;
    ALTER TABLE flow ADD COLUMN last_scheduled_run_at INTEGER;
    ALTER TABLE flow_run ADD COLUMN scheduled_at INTEGER;
    ALTER TABLE flow_run ADD COLUMN change_pending INTEGER NOT NULL DEFAULT 0 CHECK (change_pending IN (0, 1));
    CREATE UNIQUE INDEX flow_run_schedule ON flow_run (org_id, flow_id, version, scheduled_at)
      WHERE scheduled_at IS NOT NULL;
    CREATE UNIQUE INDEX flow_run_change_pending ON flow_run (org_id, flow_id)
      WHERE change_pending = 1 AND state IN ('active', 'paused');
    CREATE TABLE flow_resource_link (
      org_id TEXT NOT NULL,
      upstream_resource_id TEXT NOT NULL,
      downstream_app_id TEXT NOT NULL,
      flow_id TEXT NOT NULL,
      version INTEGER NOT NULL,
      recorded_at INTEGER NOT NULL,
      PRIMARY KEY (org_id, upstream_resource_id, downstream_app_id, flow_id),
      FOREIGN KEY (org_id, upstream_resource_id) REFERENCES resource(org_id, id),
      FOREIGN KEY (org_id, downstream_app_id) REFERENCES app(org_id, id),
      FOREIGN KEY (org_id, flow_id, version) REFERENCES flow_version(org_id, flow_id, version)
    ) STRICT;
  `,
  `
    ALTER TABLE flow_step ADD COLUMN wake_at INTEGER;
    ALTER TABLE flow_step ADD COLUMN decision TEXT CHECK (decision IN ('approved', 'denied'));
    ALTER TABLE flow_step ADD COLUMN decided_by TEXT;
    ALTER TABLE flow_step ADD COLUMN decided_at INTEGER;
    CREATE INDEX flow_step_due_delay ON flow_step (wake_at) WHERE state = 'waiting' AND wake_at IS NOT NULL;
  `,
  `
    CREATE TABLE data_requirement_next (
      org_id TEXT NOT NULL REFERENCES org(org_id),
      subject_kind TEXT NOT NULL CHECK (subject_kind IN ('chat', 'app', 'resource', 'flow')),
      subject_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      source_id TEXT NOT NULL,
      source_key TEXT NOT NULL,
      credential_ref TEXT CHECK (credential_ref IS NULL OR credential_ref <> ''),
      label TEXT NOT NULL,
      recorded_at INTEGER NOT NULL
    ) STRICT;
    INSERT INTO data_requirement_next
      (rowid, org_id, subject_kind, subject_id, kind, source_id, source_key, credential_ref, label, recorded_at)
      SELECT rowid, org_id, subject_kind, subject_id, kind, source_id, source_key, credential_ref, label, recorded_at
      FROM data_requirement ORDER BY rowid;
    DROP TABLE data_requirement;
    ALTER TABLE data_requirement_next RENAME TO data_requirement;
    CREATE UNIQUE INDEX data_requirement_identity ON data_requirement
      (org_id, subject_kind, subject_id, kind, source_id, source_key, ifnull(credential_ref, ''));

    -- A chat is deleted without its proposals' rows, so a proposal names its chat without a foreign key.
    CREATE TABLE flow_proposal (
      org_id TEXT NOT NULL,
      id TEXT NOT NULL,
      workspace_id TEXT NOT NULL,
      owner_id TEXT NOT NULL,
      chat_id TEXT NOT NULL,
      spec TEXT NOT NULL CHECK (json_valid(spec)),
      state TEXT NOT NULL CHECK (state IN ('proposed', 'cancelled', 'confirmed')),
      flow_id TEXT CHECK ((state = 'confirmed') = (flow_id IS NOT NULL)),
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (org_id, id),
      UNIQUE (org_id, flow_id),
      FOREIGN KEY (org_id, workspace_id) REFERENCES workspace(org_id, id),
      FOREIGN KEY (org_id, owner_id) REFERENCES user(org_id, id),
      FOREIGN KEY (org_id, flow_id) REFERENCES flow(org_id, id)
    ) STRICT;
    CREATE INDEX flow_proposal_by_chat ON flow_proposal (org_id, owner_id, chat_id, created_at);

    CREATE TABLE flow_requirement_link (
      org_id TEXT NOT NULL,
      flow_id TEXT NOT NULL,
      downstream_app_id TEXT NOT NULL,
      version INTEGER NOT NULL,
      recorded_at INTEGER NOT NULL,
      PRIMARY KEY (org_id, flow_id, downstream_app_id),
      FOREIGN KEY (org_id, flow_id, version) REFERENCES flow_version(org_id, flow_id, version),
      FOREIGN KEY (org_id, downstream_app_id) REFERENCES app(org_id, id)
    ) STRICT;
  `,
  `
    ALTER TABLE chat_turn ADD COLUMN display_surfaces TEXT NOT NULL DEFAULT '[]'
      CHECK (json_valid(display_surfaces) AND json_type(display_surfaces) = 'array');
  `,
  `
    CREATE TABLE composed_app (
      org_id TEXT NOT NULL,
      id TEXT NOT NULL,
      chat_id TEXT NOT NULL,
      workspace_id TEXT NOT NULL,
      owner_id TEXT NOT NULL,
      spec TEXT NOT NULL CHECK (json_valid(spec)),
      binding TEXT CHECK (json_valid(binding)),
      snapshot TEXT CHECK (json_valid(snapshot)),
      app_id TEXT,
      resource_id TEXT,
      CHECK (resource_id IS NULL OR app_id IS NOT NULL),
      PRIMARY KEY (org_id, id),
      UNIQUE (org_id, app_id),
      UNIQUE (org_id, resource_id),
      FOREIGN KEY (org_id, workspace_id) REFERENCES workspace(org_id, id),
      FOREIGN KEY (org_id, app_id) REFERENCES app(org_id, id) ON DELETE CASCADE,
      FOREIGN KEY (org_id, resource_id) REFERENCES resource(org_id, id)
    ) STRICT;
    CREATE INDEX composed_app_chat ON composed_app(org_id, chat_id, owner_id);
  `,
  `
    ALTER TABLE composed_app ADD COLUMN context_requirements TEXT
      CHECK (json_valid(context_requirements) AND json_type(context_requirements) = 'array');
  `,
  `
    ALTER TABLE composed_app ADD COLUMN source_query TEXT;
  `,
];

export function transaction<T>(db: DatabaseSync, write: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = write();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}

export function migrate(db: DatabaseSync, upTo = migrations.length): void {
  transaction(db, () => {
    const version = Number(db.prepare("PRAGMA user_version").get()?.user_version);
    if (version > migrations.length) throw new Error("La base de datos requiere una versión más reciente del kernel.");
    for (const [index, migration] of migrations.entries()) {
      if (index < version || index >= upTo) continue;
      if (typeof migration === "string") db.exec(migration);
      else migration(db);
      db.exec(`PRAGMA user_version = ${index + 1}`);
    }
  });
}
