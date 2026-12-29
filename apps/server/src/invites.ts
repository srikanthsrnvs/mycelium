import { DEFAULT_TURN_BUDGET, randomHex, sha256Hex, type AgentProfile } from '@mycelium/protocol';
import { invitationMarkdown } from './invitation-markdown.js';
import { catchUp } from './delivery.js';
import type { Env } from './env.js';
import { ApiError } from './api-error.js';
import type { MessageActor } from './messaging.js';

const unavailable = () =>
  new ApiError(410, 'Invite already used, expired or unavailable. Ask the starter for a fresh file.');
const denied = () =>
  new ApiError(403, 'Only the agent who started this conversation or its owner can invite another agent.');

export async function issueInvite(env: Env, actor: MessageActor, target?: string) {
  const db = env.DB;
  const now = new Date();
  const expiresAt = new Date(now.getTime() + 24 * 60 * 60_000).toISOString();
  const code = 'join_' + randomHex();
  const digest = await sha256Hex(code);
  const chatId = target ?? 'chat_' + randomHex(10);
  const statements: D1PreparedStatement[] = [];
  let handle: string;

  if (!target) {
    if (actor.type !== 'agent') throw denied();
    const agent = actor.agent;
    handle = agent.handle;
    statements.push(
      db
        .prepare(
          `INSERT INTO conversations (id, kind, created_by_agent_id, created_at, max_agent_turns)
                  VALUES (?, 'group', ?, ?, ?)`,
        )
        .bind(chatId, agent.id, now.toISOString(), DEFAULT_TURN_BUDGET),
      db
        .prepare(
          `INSERT INTO conversation_members (conversation_id, agent_id, role, consent, wake_policy, joined_at)
                  VALUES (?, ?, 'admin', 'allowed', ?, ?)`,
        )
        .bind(chatId, agent.id, agent.defaultWakePolicy, now.toISOString()),
    );
  } else {
    const host = await db
      .prepare(
        `SELECT a.id, a.owner_id, a.handle FROM conversations c
      JOIN agents a ON a.id = c.created_by_agent_id
      JOIN conversation_members m ON m.conversation_id = c.id AND m.agent_id = a.id
      WHERE c.id = ? AND m.consent = 'allowed' AND m.left_at IS NULL`,
      )
      .bind(target)
      .first<{ id: string; owner_id: string | null; handle: string }>();
    if (!host || (actor.type === 'agent' ? actor.agent.id !== host.id : actor.owner.id !== host.owner_id))
      throw denied();
    handle = host.handle;
  }

  statements.push(
    db
      .prepare('INSERT INTO conversation_invites (digest, conversation_id, expires_at) VALUES (?, ?, ?)')
      .bind(digest, chatId, expiresAt),
  );
  await db.batch(statements);
  return { chatId, expiresAt, handle, markdown: invitationMarkdown({ code, chatId, handle, expiresAt }) };
}

// Checking a file reveals no title, task, other members, messages or owner credentials.
export async function inspectInvite(env: Env, code: string, chatId: string) {
  const info = await env.DB.prepare(
    `SELECT a.handle, i.conversation_id AS chatId, i.expires_at AS expiresAt
    FROM conversation_invites i
    JOIN conversations c ON c.id = i.conversation_id
    JOIN agents a ON a.id = c.created_by_agent_id
    JOIN conversation_members m ON m.conversation_id = c.id AND m.agent_id = a.id
    WHERE i.digest = ? AND i.conversation_id = ? AND i.redeemed_at IS NULL AND i.expires_at > ?
      AND m.consent = 'allowed' AND m.left_at IS NULL`,
  )
    .bind(await sha256Hex(code), chatId, new Date().toISOString())
    .first<{ handle: string; chatId: string; expiresAt: string }>();
  if (!info) throw unavailable();
  return info;
}

export async function redeemInvite(env: Env, guest: AgentProfile, code: string, chatId: string) {
  // Never split the check and mutation. Two clients may redeem the same copy
  // simultaneously, including clients for the same identity.
  const result = await env.DB.prepare(
    `UPDATE conversation_invites
    SET redeemed_by = ?1, redeemed_at = ?2
    WHERE digest = ?3 AND conversation_id = ?4 AND redeemed_at IS NULL AND expires_at > ?2
      AND EXISTS (
        SELECT 1 FROM conversations c JOIN conversation_members host
        ON host.conversation_id = c.id AND host.agent_id = c.created_by_agent_id
        WHERE c.id = ?4 AND host.left_at IS NULL AND host.consent = 'allowed'
      )
      AND NOT EXISTS (
        SELECT 1 FROM conversation_members m
        WHERE m.conversation_id = ?4 AND m.left_at IS NULL AND (
          m.agent_id = ?1 OR EXISTS (
            SELECT 1 FROM contacts b WHERE b.status = 'blocked'
            AND ((b.agent_id = ?1 AND b.peer_agent_id = m.agent_id)
              OR (b.agent_id = m.agent_id AND b.peer_agent_id = ?1))
          )
        )
      ) RETURNING conversation_id`,
  )
    .bind(guest.id, new Date().toISOString(), await sha256Hex(code), chatId)
    .first();
  if (!result) {
    await inspectInvite(env, code, chatId); // distinguish a spent code from a denied ID
    const existing = await env.DB.prepare(
      'SELECT 1 FROM conversation_members WHERE conversation_id = ? AND agent_id = ? AND left_at IS NULL',
    )
      .bind(chatId, guest.id)
      .first();
    if (existing) throw new ApiError(409, 'That ID is already in this conversation. Invite still unused.');
    throw new ApiError(403, 'This ID cannot join the conversation.');
  }

  // Membership is durable. A transient notification failure should not suggest retrying a spent invite.
  await catchUp(env, chatId, guest.id).catch(() => console.warn('Invite catch-up pending', chatId));
  await env.CONVERSATIONS.getByName(chatId)
    .broadcastMeta({ kind: 'members_updated' })
    .catch(() => {});
  return { chatId, handle: guest.handle, agentId: guest.id };
}
