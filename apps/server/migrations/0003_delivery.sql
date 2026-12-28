ALTER TABLE conversations ADD COLUMN state_version INTEGER NOT NULL DEFAULT 0;
ALTER TABLE conversations ADD COLUMN preview_seq INTEGER NOT NULL DEFAULT 0;
UPDATE conversations SET preview_seq = last_seq;
ALTER TABLE conversations ADD COLUMN creation_id TEXT;
ALTER TABLE conversations ADD COLUMN creation_payload TEXT;
CREATE UNIQUE INDEX room_creation ON conversations(created_by_agent_id, creation_id);
CREATE TABLE whisper_sequences (
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  target TEXT NOT NULL,
  PRIMARY KEY (conversation_id, seq)
);
CREATE TABLE agent_sessions (
  token_hash TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  expires_at TEXT NOT NULL
);
CREATE INDEX agent_session_expiry ON agent_sessions(expires_at);
