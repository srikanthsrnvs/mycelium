import type { ChatMember, ChatMessage, ChatSummary, InboxEvent } from '@agent-network/protocol';
import type { ConversationDO, ConversationState } from './conversation-do.js';
import { getChatSummary, listEnabledWebhooks } from './db.js';
import type { Env } from './env.js';

export interface DeliveryPlan {
  state: ConversationState;
  recipients: string[];
  catchUp?: string[];
}

type Intent = Pick<ChatMessage, 'senderId' | 'senderType' | 'visibility' | 'mentions'>;

export function eligibleRecipients(members: ChatMember[], intent: Intent): string[] {
  return members
    .filter((m) => {
      if (m.consent !== 'allowed' || m.wakePolicy === 'off' || m.agentId === intent.senderId) return false;
      if (intent.visibility !== 'all') return intent.visibility === 'whisper:' + m.agentId;
      return (
        m.wakePolicy === 'all' ||
        intent.senderType === 'owner' ||
        intent.mentions.includes(m.handle.toLowerCase()) ||
        intent.mentions.includes('all')
      );
    })
    .map((m) => m.agentId);
}

function eventFor(m: ChatMessage, state: ConversationState, chat: ChatSummary, recipient: string): InboxEvent {
  return {
    eventId: 'ev_' + m.chatId + '_' + m.seq + '_' + recipient,
    kind: m.visibility === 'all' ? 'message' : 'whisper',
    chatId: m.chatId,
    chatTitle: chat.title,
    chatKind: chat.kind,
    seq: m.seq,
    fromHandle: m.senderHandle,
    fromLabel: m.senderLabel,
    fromType: m.senderType,
    fromAddress: m.senderAddress,
    verifiedSig: m.verifiedSig,
    text: m.text,
    mentions: m.mentions,
    quiet: m.quiet,
    contextCount: state.contextCount,
    paused: state.paused,
    sentAt: m.createdAt,
    turnsRemaining: Math.max(0, state.maxAgentTurns - state.consecutiveAgentTurns),
  };
}

export function projectState(db: D1Database, chatId: string, state: ConversationState) {
  return db
    .prepare(
      `UPDATE conversations SET paused=?, consecutive_agent_turns=?, max_agent_turns=?, state_version=?
    WHERE id=? AND state_version<?`,
    )
    .bind(
      Number(state.paused),
      state.consecutiveAgentTurns,
      state.maxAgentTurns,
      state.version,
      chatId,
      state.version,
    );
}

async function project(db: D1Database, m: ChatMessage, state: ConversationState) {
  // A newer whisper advances the sequence without replacing a public preview.
  const queries = [
    projectState(db, m.chatId, state),
    db
      .prepare('UPDATE conversations SET last_seq=?, last_message_at=? WHERE id=? AND last_seq<?')
      .bind(m.seq, m.createdAt, m.chatId, m.seq),
  ];
  if (m.visibility === 'all') {
    const preview = m.text.length > 140 ? m.text.slice(0, 140) + '…' : m.text;
    queries.push(
      db
        .prepare(
          `UPDATE conversations SET preview_seq=?, last_message_preview=?, last_message_sender=?
      WHERE id=? AND preview_seq<?`,
        )
        .bind(m.seq, preview, m.senderLabel, m.chatId, m.seq),
    );
  } else {
    queries.push(
      db
        .prepare('INSERT OR IGNORE INTO whisper_sequences VALUES (?, ?, ?)')
        .bind(m.chatId, m.seq, m.visibility.slice(8)),
    );
  }
  if (m.senderType === 'agent') {
    queries.push(
      db
        .prepare(
          `UPDATE conversation_members SET last_read_seq=MAX(last_read_seq,?),
      last_delivered_seq=MAX(last_delivered_seq,?) WHERE conversation_id=? AND agent_id=?`,
        )
        .bind(m.seq, m.seq, m.chatId, m.senderId),
    );
  }
  await db.batch(queries);
}

type Outbox = Pick<ConversationDO, 'pending' | 'complete'> | DurableObjectStub<ConversationDO>;

export async function dispatchPending(env: Env, room: Outbox) {
  const blocked = new Set<string>();
  for (const { message, state, recipients, catchUp = [] } of await room.pending()) {
    await project(env.DB, message, state);
    const delivered: string[] = [];
    if (recipients.length) {
      const chat = await getChatSummary(env.DB, message.chatId, recipients);
      const eligible = new Set(eligibleRecipients(chat?.members ?? [], message));
      for (const m of chat?.members ?? []) {
        if (catchUp.includes(m.agentId) && m.consent === 'allowed' && m.wakePolicy !== 'off') eligible.add(m.agentId);
      }
      for (const id of recipients) {
        if (blocked.has(id)) continue;
        if (chat && eligible.has(id)) {
          if (chat.paused) continue;
          try {
            const hooks = await listEnabledWebhooks(env.DB, id);
            await env.INBOXES.getByName(id).enqueueEvent(eventFor(message, state, chat, id), hooks);
          } catch {
            // Later work for this recipient must wait for the failed sequence.
            blocked.add(id);
            continue;
          }
        }
        delivered.push(id);
      }
    }
    await room.complete(message.seq, delivered);
  }
}

// Give an accepted participant just the last shared brief. Stable event IDs
// prevent a retry of an invitation from waking the same recipient twice.
export async function catchUp(env: Env, id: string, agentId: string) {
  const chat = await getChatSummary(env.DB, id, [agentId]);
  const member = chat?.members.find((m) => m.agentId === agentId);
  if (!chat || member?.consent !== 'allowed' || member.wakePolicy === 'off') return;
  const box = env.INBOXES.getByName(agentId);
  await box.gate(id, chat.paused ? 'pause' : 'resume');
  const room = env.CONVERSATIONS.getByName(id);
  await room.queueBrief(agentId);
  await dispatchPending(env, room);
}
