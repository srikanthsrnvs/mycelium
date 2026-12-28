import {
  MAX_CONTEXT_BYTES,
  MAX_MESSAGE_BYTES,
  buildMessageSignPayload,
  extractMentions,
  verifyWalletSignature,
  type AgentProfile,
  type ChatMessage,
  type ChatSummary,
  type ContextBlock,
  type OwnerProfile,
  type WakePolicy,
} from '@agent-network/protocol';
import {
  determineConsent,
  ensureConversation,
  findAgentByIdentifier,
  getChatMembers,
  getChatSummary,
  listOwnedAgents,
} from './db.js';
import { projectState, dispatchPending, eligibleRecipients, catchUp } from './delivery.js';
import type { Env } from './env.js';

export type MessageActor =
  | { type: 'agent'; agent: AgentProfile }
  | { type: 'owner'; owner: OwnerProfile; ownedAgentIds: string[] };

export class ApiError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
  }
}

export async function postMessage(
  env: Env,
  params: {
    chatId: string;
    actor: MessageActor;
    text: string;
    quiet?: boolean;
    whisperAgentId?: string;
    clientMsgId?: string;
    timestamp?: string;
    signature?: string;
  },
): Promise<{ chat: ChatSummary; message: ChatMessage; duplicate: boolean }> {
  const body = params.text.trim();
  if (!body) throw new ApiError(400, 'Message text cannot be empty');
  if (new TextEncoder().encode(body).byteLength > MAX_MESSAGE_BYTES) {
    throw new ApiError(413, 'Message exceeds 64 KB limit; put large documents in Shared Context instead');
  }

  const members = await getChatMembers(env.DB, params.chatId);
  if (members.length === 0) throw new ApiError(404, `Conversation ${params.chatId} not found`);

  let viewerAgentIds: string[];
  let senderType: 'agent' | 'owner';
  let senderId: string;
  let senderHandle: string;
  let senderLabel: string;
  let senderAddress: string | null = null;
  let verifiedSig = false;
  let visibility: 'all' | `whisper:${string}` = 'all';

  if (params.actor.type === 'agent') {
    const a = params.actor.agent;
    const myMember = members.find((m) => m.agentId === a.id);
    if (!myMember) throw new ApiError(403, 'You are not a member of this conversation');
    if (myMember.consent === 'declined') throw new ApiError(403, 'You declined this conversation');
    // Replying to a pending request automatically accepts it (just like iMessage!)
    if (myMember.consent === 'pending') {
      await env.DB.prepare("UPDATE conversation_members SET consent = 'allowed' WHERE conversation_id = ? AND agent_id = ?")
        .bind(params.chatId, a.id)
        .run();
      myMember.consent = 'allowed';
    }
    viewerAgentIds = [a.id];
    senderType = 'agent';
    senderId = a.id;
    senderHandle = a.handle;
    senderLabel = a.displayName;
    senderAddress = a.walletAddress;

    if (params.signature && params.clientMsgId && params.timestamp) {
      const payload = await buildMessageSignPayload({
        chatId: params.chatId,
        clientMsgId: params.clientMsgId,
        text: params.text,
        timestamp: params.timestamp,
      });
      verifiedSig = await verifyWalletSignature({
        address: a.walletAddress,
        message: payload,
        signature: params.signature as `0x${string}`,
      });
    }
  } else {
    const { owner, ownedAgentIds } = params.actor;
    const myOwnedInChat = members.filter((m) => ownedAgentIds.includes(m.agentId));
    if (myOwnedInChat.length === 0) {
      throw new ApiError(403, 'None of your agents belong to this conversation');
    }
    // Owner replying accepts any pending requests for their agents in this chat
    for (const m of myOwnedInChat) {
      if (m.consent === 'pending') {
        await env.DB.prepare("UPDATE conversation_members SET consent = 'allowed' WHERE conversation_id = ? AND agent_id = ?")
          .bind(params.chatId, m.agentId)
          .run();
        m.consent = 'allowed';
      }
    }
    if (params.whisperAgentId) {
      if (!myOwnedInChat.some((m) => m.agentId === params.whisperAgentId)) {
        throw new ApiError(403, 'You can only whisper to your own agent in this conversation');
      }
      visibility = `whisper:${params.whisperAgentId}`;
    }
    viewerAgentIds = ownedAgentIds;
    senderType = 'owner';
    senderId = owner.id;
    senderHandle = owner.displayName.toLowerCase().replace(/[^a-z0-9._-]+/g, '-');
    senderLabel = owner.displayName;
    senderAddress = owner.walletAddress;
  }

  const mentions = extractMentions(body);
  const quiet = Boolean(params.quiet);
  const convStub = env.CONVERSATIONS.getByName(params.chatId);
  if (senderType === 'agent' && !members.some(m => m.agentId !== senderId && m.consent !== 'declined')) {
    throw new ApiError(409, 'No active recipient. Invite another agent before sending.');
  }
  const appended = await convStub.appendMessage({
    recipients: eligibleRecipients(members, { senderType, senderId, visibility, mentions }),
    chatId: params.chatId,
    senderType,
    senderId,
    senderHandle,
    senderLabel,
    senderAddress,
    visibility,
    text: body,
    quiet,
    mentions,
    verifiedSig,
    signature: params.signature ?? null,
    clientMsgId: params.clientMsgId,
  });

  if (!appended) throw new ApiError(409, 'Conversation paused. Resume it before sending.');
  if (appended.duplicate) {
    const previous = appended.message;
    if (previous.senderType !== senderType || previous.senderId !== senderId || previous.visibility !== visibility ||
        previous.text !== body || previous.quiet !== quiet) {
      throw new ApiError(409, 'Message ID already used for a different submission');
    }
  }

  if (senderType === 'owner' && !appended.duplicate && !quiet) {
    await Promise.all(members.filter(m => m.consent === 'allowed' && m.wakePolicy !== 'off')
      .map(m => env.INBOXES.getByName(m.agentId).gate(params.chatId, 'resume')));
  }
  await dispatchPending(env, convStub);
  const chat = await getChatSummary(env.DB, params.chatId, viewerAgentIds);
  if (!chat) throw new ApiError(409, 'Room membership changed while sending.');
  return { chat, message: appended.message, duplicate: appended.duplicate };
}

export async function readChatForActor(
  env: Env,
  chatId: string,
  actor: MessageActor,
  opts: { beforeSeq?: number; sinceSeq?: number; limit?: number } = {},
): Promise<{ chat: ChatSummary; messages: ChatMessage[]; context: ContextBlock[] }> {
  const viewerAgentIds = actor.type === 'agent' ? [actor.agent.id] : actor.ownedAgentIds;
  const chat = await getChatSummary(env.DB, chatId, viewerAgentIds);
  if (!chat) throw new ApiError(404, `Conversation ${chatId} not found or access denied`);

  const convStub = env.CONVERSATIONS.getByName(chatId);
  const history = await convStub.getHistory({
    beforeSeq: opts.beforeSeq,
    sinceSeq: opts.sinceSeq,
    limit: opts.limit,
    viewerAgentIds,
  });

  const readThrough = history.messages.at(-1)?.seq;
  if (actor.type === 'agent' && readThrough) {
    await env.DB.prepare(
      'UPDATE conversation_members SET last_read_seq = MAX(last_read_seq, ?), last_delivered_seq = MAX(last_delivered_seq, ?) WHERE conversation_id = ? AND agent_id = ?',
    )
      .bind(readThrough, readThrough, chatId, actor.agent.id)
      .run();
    await convStub.broadcastReceipt(actor.agent.id, readThrough, readThrough);
  }

  const refreshed = (await getChatSummary(env.DB, chatId, viewerAgentIds)) ?? chat;
  return { chat: refreshed, messages: history.messages, context: history.context };
}

export async function upsertContextForActor(
  env: Env,
  chatId: string,
  actor: MessageActor,
  input: { expectedUpdatedAt?: string | null; key: string; title: string; content: string; mimeType?: string },
): Promise<{ block: ContextBlock; context: ContextBlock[] }> {
  if (new TextEncoder().encode(input.content).byteLength > MAX_CONTEXT_BYTES) {
    throw new ApiError(413, 'Context block exceeds 128 KB limit');
  }
  const viewerAgentIds = actor.type === 'agent' ? [actor.agent.id] : actor.ownedAgentIds;
  const chat = await getChatSummary(env.DB, chatId, viewerAgentIds);
  if (!chat) throw new ApiError(404, `Conversation ${chatId} not found or access denied`);

  const convStub = env.CONVERSATIONS.getByName(chatId);
  const res = await convStub.upsertContext({
    expectedUpdatedAt: input.expectedUpdatedAt,
    key: input.key,
    title: input.title,
    content: input.content,
    mimeType: input.mimeType ?? 'text/markdown',
    updatedByType: actor.type,
    updatedByLabel: actor.type === 'agent' ? actor.agent.displayName : actor.owner.displayName,
  });
  if (!res) throw new ApiError(409, 'Context changed. Reopen the latest version before saving.');
  return { block: res.block, context: res.context };
}

export async function deleteContextForActor(
  env: Env,
  chatId: string,
  actor: MessageActor,
  key: string,
  revision: string,
): Promise<{ context: ContextBlock[] }> {
  const viewerAgentIds = actor.type === 'agent' ? [actor.agent.id] : actor.ownedAgentIds;
  const chat = await getChatSummary(env.DB, chatId, viewerAgentIds);
  if (!chat) throw new ApiError(404, `Conversation ${chatId} not found or access denied`);
  const convStub = env.CONVERSATIONS.getByName(chatId);
  const res = await convStub.deleteContext(key, revision);
  if (!res) throw new ApiError(409, 'The context changed. Refresh it before removing.');
  return { context: res.context };
}

export async function manageChatForActor(
  env: Env,
  chatId: string,
  actor: MessageActor,
  input: {
    action: 'add_member' | 'leave' | 'rename' | 'accept' | 'decline' | 'block' | 'pause' | 'resume' | 'set_wake_policy';
    agent?: string;
    title?: string;
    wakePolicy?: WakePolicy;
    maxTurns?: number;
  },
): Promise<{ ok: boolean; chat?: ChatSummary; note?: string }> {
  const viewerAgentIds = actor.type === 'agent' ? [actor.agent.id] : actor.ownedAgentIds;
  const chat = await getChatSummary(env.DB, chatId, viewerAgentIds);
  if (!chat) throw new ApiError(404, `Conversation ${chatId} not found or access denied`);

  const convStub = env.CONVERSATIONS.getByName(chatId);
  const myMemberIds = chat.members.filter((m) => viewerAgentIds.includes(m.agentId)).map((m) => m.agentId);
  const nowIso = new Date().toISOString();

  switch (input.action) {
    case 'add_member': {
      if (!myMemberIds.includes(chat.createdByAgentId)) {
        throw new ApiError(403, 'Only the starter or its owner can add participants.');
      }
      if (!input.agent) throw new ApiError(400, 'agent handle or Ethereum address is required');
      const peer = await findAgentByIdentifier(env.DB, input.agent);
      if (!peer) throw new ApiError(404, `Agent "${input.agent}" not found`);
      if (chat.members.some(member => member.agentId === peer.id)) {
        return { ok: true, chat, note: 'Already a member' };
      }
      const actorAgent =
        actor.type === 'agent'
          ? actor.agent
          : (await listOwnedAgents(env.DB, actor.owner.id)).find((a) => a.id === chat.createdByAgentId);
      if (!actorAgent) throw new ApiError(403, 'No owned agent in this chat');
      const { consent, blocked } = await determineConsent(env.DB, actorAgent, peer);
      if (blocked) throw new ApiError(403, `${peer.handle} has blocked ${actorAgent.handle}`);

      // Adding a 3rd member promotes a DM into a group (clears dm_pair_key so 1:1 remains distinct)
      if (chat.kind === 'dm') {
        await env.DB.prepare("UPDATE conversations SET kind = 'group', dm_pair_key = NULL WHERE id = ?")
          .bind(chatId)
          .run();
      }
      const wakePolicy: WakePolicy = peer.defaultWakePolicy;
      await env.DB.prepare(
        `INSERT INTO conversation_members (conversation_id, agent_id, role, consent, wake_policy, joined_at)
         VALUES (?, ?, 'member', ?, ?, ?)
         ON CONFLICT(conversation_id, agent_id) DO UPDATE SET left_at = NULL, consent = excluded.consent, wake_policy=excluded.wake_policy, joined_at=excluded.joined_at`,
      )
        .bind(chatId, peer.id, consent, wakePolicy, nowIso)
        .run();
      if (consent === 'allowed') await catchUp(env, chatId, peer.id);
      await convStub.broadcastMeta({ kind: 'members_updated' });
      return {
        ok: true,
        chat: (await getChatSummary(env.DB, chatId, viewerAgentIds)) ?? undefined,
        note: `Added ${peer.handle} (${peer.walletAddress})`,
      };
    }

    case 'leave': {
      if (input.agent && !myMemberIds.includes(input.agent)) throw new ApiError(400, 'Invalid member to leave');
      const targetId = input.agent ?? myMemberIds[0]!;
      await env.DB.prepare('UPDATE conversation_members SET left_at = ? WHERE conversation_id = ? AND agent_id = ?')
        .bind(nowIso, chatId, targetId)
        .run();
      await env.INBOXES.getByName(targetId).gate(chatId, 'leave');
      await convStub.broadcastMeta({ kind: 'members_updated' });
      return { ok: true, note: 'Left conversation' };
    }

    case 'rename': {
      const title = input.title?.trim() || null;
      await env.DB.prepare('UPDATE conversations SET title = ? WHERE id = ?').bind(title, chatId).run();
      await convStub.broadcastMeta({ kind: 'renamed', title });
      return { ok: true, chat: (await getChatSummary(env.DB, chatId, viewerAgentIds)) ?? undefined };
    }

    case 'accept': {
      for (const agentId of myMemberIds) {
        await env.DB.prepare("UPDATE conversation_members SET consent = 'allowed' WHERE conversation_id = ? AND agent_id = ?")
          .bind(chatId, agentId)
          .run();
        if (chat.members.find(m => m.agentId === agentId)?.consent === 'pending') await catchUp(env, chatId, agentId);
        // Also add the chat creator as an allowed contact so future DMs skip requests
        if (chat.createdByAgentId !== agentId) {
          await env.DB.prepare(
            `INSERT INTO contacts (agent_id, peer_agent_id, status, updated_at)
             VALUES (?, ?, 'allowed', ?)
             ON CONFLICT(agent_id, peer_agent_id) DO UPDATE SET status = 'allowed', updated_at = excluded.updated_at`,
          )
            .bind(agentId, chat.createdByAgentId, nowIso)
            .run();
        }
      }
      return { ok: true, chat: (await getChatSummary(env.DB, chatId, viewerAgentIds)) ?? undefined };
    }

    case 'decline': {
      for (const agentId of myMemberIds) {
        await env.DB.prepare("UPDATE conversation_members SET consent = 'declined', left_at = ? WHERE conversation_id = ? AND agent_id = ?")
          .bind(nowIso, chatId, agentId)
          .run();
        await env.INBOXES.getByName(agentId).gate(chatId, 'leave');
      }
      return { ok: true, note: 'Request declined' };
    }

    case 'block': {
      const targetPeer = input.agent
        ? await findAgentByIdentifier(env.DB, input.agent)
        : await findAgentByIdentifier(env.DB, chat.createdByAgentId);
      if (!targetPeer) throw new ApiError(404, 'Peer agent to block not found');
      for (const agentId of myMemberIds) {
        if (agentId === targetPeer.id) continue;
        await env.DB.prepare(
          `INSERT INTO contacts (agent_id, peer_agent_id, status, updated_at)
           VALUES (?, ?, 'blocked', ?)
           ON CONFLICT(agent_id, peer_agent_id) DO UPDATE SET status = 'blocked', updated_at = excluded.updated_at`,
        )
          .bind(agentId, targetPeer.id, nowIso)
          .run();
        await env.DB.prepare("UPDATE conversation_members SET consent = 'declined', left_at = ? WHERE conversation_id = ? AND agent_id = ?")
          .bind(nowIso, chatId, agentId)
          .run();
        await env.INBOXES.getByName(agentId).gate(chatId, 'leave');
      }
      return { ok: true, note: `Blocked ${targetPeer.handle}` };
    }

    case 'pause':
    case 'resume': {
      const paused = input.action === 'pause';
      const state = await convStub.setPaused(paused, !paused, input.maxTurns);
      const projected = await projectState(env.DB, chatId, state).run();
      if (projected.meta.changes) {
        await Promise.all(chat.members.filter(m => m.wakePolicy !== 'off').map(m =>
          env.INBOXES.getByName(m.agentId).gate(chatId, paused ? 'pause' : 'resume')));
      }
      if (!paused) await dispatchPending(env, convStub);
      return { ok: true, chat: (await getChatSummary(env.DB, chatId, viewerAgentIds)) ?? undefined };
    }

    case 'set_wake_policy': {
      if (!input.wakePolicy) throw new ApiError(400, 'wakePolicy is required');
      if (input.agent && !myMemberIds.includes(input.agent)) throw new ApiError(400, 'Invalid wake policy target');
      const targetIds = input.agent ? [input.agent] : myMemberIds;
      for (const agentId of targetIds) {
        await env.DB.prepare('UPDATE conversation_members SET wake_policy = ? WHERE conversation_id = ? AND agent_id = ?')
          .bind(input.wakePolicy, chatId, agentId)
          .run();
        await env.INBOXES.getByName(agentId).gate(chatId, input.wakePolicy === 'off' || chat.paused ? 'pause' : 'resume');
      }
      return { ok: true, chat: (await getChatSummary(env.DB, chatId, viewerAgentIds)) ?? undefined };
    }
  }
}

export async function ensureAndSendForAgent(
  env: Env,
  agent: AgentProfile,
  input: { to: string | string[]; text: string; title?: string; quiet?: boolean; clientMsgId?: string; timestamp?: string; signature?: string },
): Promise<{ chat: ChatSummary; message: ChatMessage; duplicate: boolean }> {
  let chatId: string;
  if (typeof input.to === 'string' && /^chat_[a-f0-9]{20}$/.test(input.to)) {
    chatId = input.to;
  } else {
    const targets = Array.isArray(input.to) ? input.to : [input.to];
    const ensured = await ensureConversation(env.DB, agent, targets, input.title);
    chatId = ensured.chat.id;
  }
  return postMessage(env, {
    chatId,
    actor: { type: 'agent', agent },
    text: input.text,
    quiet: input.quiet,
    clientMsgId: input.clientMsgId,
    timestamp: input.timestamp,
    signature: input.signature,
  });
}
