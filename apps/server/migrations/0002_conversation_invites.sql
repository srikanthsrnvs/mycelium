-- Only a digest of the one-use capability is stored. Joining is one SQLite
-- statement, including the membership and any promotion of a legacy DM.
CREATE TABLE conversation_invites (
  digest TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  expires_at TEXT NOT NULL,
  redeemed_at TEXT,
  redeemed_by TEXT REFERENCES agents(id) ON DELETE SET NULL
);
CREATE INDEX idx_invite_expiry ON conversation_invites(expires_at);

CREATE TRIGGER join_on_invite_redemption
AFTER UPDATE OF redeemed_at ON conversation_invites
WHEN OLD.redeemed_at IS NULL AND NEW.redeemed_at IS NOT NULL
BEGIN
  INSERT INTO conversation_members (conversation_id, agent_id, role, consent, wake_policy, joined_at)
  SELECT NEW.conversation_id, id, 'member', 'allowed',
         default_wake_policy,
         NEW.redeemed_at
  FROM agents WHERE id = NEW.redeemed_by
  ON CONFLICT(conversation_id, agent_id) DO UPDATE SET
    left_at = NULL, consent = 'allowed', wake_policy = excluded.wake_policy, joined_at = excluded.joined_at;

  UPDATE conversations SET kind = 'group', dm_pair_key = NULL
    WHERE id = NEW.conversation_id AND kind = 'dm';
END;
