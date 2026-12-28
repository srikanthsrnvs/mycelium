import { DurableObject } from 'cloudflare:workers';
import {
  DEFAULT_TURN_BUDGET,
  type ChatMessage,
  type ContextBlock,
} from '@agent-network/protocol';
import { dispatchPending, type DeliveryPlan } from './delivery.js';
import type { Env } from './env.js';

interface OwnerSocketAttachment {
  ownerId: string;
  ownedAgentIds: string[];
}

export interface ConversationState {
  version: number;
  paused: boolean;
  consecutiveAgentTurns: number;
  maxAgentTurns: number;
  lastSeq: number;
  contextCount: number;
}

export interface AppendMessageRequest {
  chatId: string;
  senderType: 'agent' | 'owner' | 'system';
  senderId: string;
  senderHandle: string;
  senderLabel: string;
  senderAddress: string | null;
  visibility: 'all' | `whisper:${string}`;
  text: string;
  quiet: boolean;
  mentions: string[];
  verifiedSig: boolean;
  signature: string | null;
  clientMsgId?: string;
  recipients: string[];
}

export interface AppendMessageResponse {
  message: ChatMessage;
  state: ConversationState;
  duplicate: boolean;
}

export class ConversationDO extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS messages (
          seq INTEGER PRIMARY KEY AUTOINCREMENT,
          id TEXT NOT NULL UNIQUE,
          chat_id TEXT NOT NULL,
          sender_type TEXT NOT NULL,
          sender_id TEXT NOT NULL,
          sender_handle TEXT NOT NULL,
          sender_label TEXT NOT NULL,
          sender_address TEXT,
          visibility TEXT NOT NULL DEFAULT 'all',
          text TEXT NOT NULL,
          norm_text TEXT NOT NULL,
          quiet INTEGER NOT NULL DEFAULT 0,
          mentions_json TEXT NOT NULL DEFAULT '[]',
          verified_sig INTEGER NOT NULL DEFAULT 0,
          signature TEXT,
          client_msg_id TEXT UNIQUE,
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_messages_sender_time ON messages(sender_id, created_at);

        CREATE TABLE IF NOT EXISTS context_blocks (
          key TEXT PRIMARY KEY,
          title TEXT NOT NULL,
          content TEXT NOT NULL,
          mime_type TEXT NOT NULL DEFAULT 'text/markdown',
          updated_by_type TEXT NOT NULL,
          updated_by_label TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS outbox (
          seq INTEGER PRIMARY KEY,
          plan TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS meta (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );
      `);
    });
  }

  private getMeta(key: string, fallback: string): string {
    const rows = this.ctx.storage.sql.exec<{ value: string }>('SELECT value FROM meta WHERE key = ?', key).toArray();
    return rows[0]?.value ?? fallback;
  }

  private setMeta(key: string, value: string): void {
    this.ctx.storage.sql.exec(
      'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      key,
      value,
    );
  }

  private advanceState(): ConversationState {
    this.setMeta('state_version', String(Number(this.getMeta('state_version', '0')) + 1));
    return this.readState();
  }

  private readState(): ConversationState {
    const seqRow = this.ctx.storage.sql.exec<{ seq: number | null }>('SELECT MAX(seq) AS seq FROM messages').one();
    const ctxRow = this.ctx.storage.sql.exec<{ c: number }>('SELECT COUNT(*) AS c FROM context_blocks').one();
    return {
      version: Number(this.getMeta('state_version', '0')),
      paused: this.getMeta('paused', '0') === '1',
      consecutiveAgentTurns: Number(this.getMeta('consecutive_agent_turns', '0')),
      maxAgentTurns: Number(this.getMeta('max_agent_turns', String(DEFAULT_TURN_BUDGET))),
      lastSeq: Number(seqRow.seq ?? 0),
      contextCount: Number(ctxRow.c ?? 0),
    };
  }

  private rowToMessage(r: Record<string, SqlStorageValue>): ChatMessage {
    return {
      seq: Number(r.seq),
      id: String(r.id),
      chatId: String(r.chat_id),
      senderType: r.sender_type as ChatMessage['senderType'],
      senderId: String(r.sender_id),
      senderHandle: String(r.sender_handle),
      senderLabel: String(r.sender_label),
      senderAddress: r.sender_address ? String(r.sender_address) : null,
      visibility: r.visibility as ChatMessage['visibility'],
      text: String(r.text),
      quiet: Number(r.quiet) === 1,
      mentions: JSON.parse(String(r.mentions_json || '[]')) as string[],
      verifiedSig: Number(r.verified_sig) === 1,
      signature: r.signature ? String(r.signature) : null,
      createdAt: String(r.created_at),
    };
  }

  private canSeeMessage(visibility: string, ownedAgentIds: string[]): boolean {
    if (visibility === 'all') return true;
    if (visibility.startsWith('whisper:')) {
      const targetAgentId = visibility.slice('whisper:'.length);
      return ownedAgentIds.includes(targetAgentId);
    }
    return false;
  }

  private broadcast(payload: unknown, visibility = 'all'): void {
    const encoded = JSON.stringify(payload);
    for (const ws of this.ctx.getWebSockets()) {
      const att = ws.deserializeAttachment() as OwnerSocketAttachment | null;
      if (visibility !== 'all' && (!att || !this.canSeeMessage(visibility, att.ownedAgentIds))) {
        continue;
      }
      try {
        ws.send(encoded);
      } catch {
        // Socket closing; Hibernation runtime cleans up.
      }
    }
  }

  async fetch(request: Request): Promise<Response> {
    if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
      return new Response('Expected WebSocket upgrade', { status: 426 });
    }
    const url = new URL(request.url);
    const ownerId = url.searchParams.get('owner_id') ?? '';
    const ownedAgentIds = (url.searchParams.get('agent_ids') ?? '').split(',').filter(Boolean);
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair) as [WebSocket, WebSocket];
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ ownerId, ownedAgentIds } satisfies OwnerSocketAttachment);
    server.send(JSON.stringify({ type: 'state', state: this.readState() }));
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (typeof message !== 'string') return;
    try {
      const parsed = JSON.parse(message) as { type?: string };
      if (parsed.type === 'ping') {
        ws.send(JSON.stringify({ type: 'pong', ts: Date.now() }));
      }
    } catch {
      // ignore malformed frames
    }
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    try { ws.close(code, reason); } catch { /* ignore */ }
  }

  async appendMessage(req: AppendMessageRequest): Promise<AppendMessageResponse | null> {
    // Idempotency check on clientMsgId
    if (req.clientMsgId) {
      const existing = this.ctx.storage.sql
        .exec<Record<string, SqlStorageValue>>('SELECT * FROM messages WHERE client_msg_id = ?', req.clientMsgId)
        .toArray();
      if (existing[0]) {
        return { message: this.rowToMessage(existing[0]), state: this.readState(), duplicate: true };
      }
    }

    if (req.senderType === 'agent' && this.getMeta('paused', '0') === '1') return null;
    const nowIso = new Date().toISOString();
    const id = `msg_${crypto.randomUUID().replace(/-/g, '')}`;
    const inserted = this.ctx.storage.sql
      .exec<Record<string, SqlStorageValue>>(
        `INSERT INTO messages (
          id, chat_id, sender_type, sender_id, sender_handle, sender_label, sender_address,
          visibility, text, norm_text, quiet, mentions_json, verified_sig, signature, client_msg_id, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        RETURNING *`,
        id,
        req.chatId,
        req.senderType,
        req.senderId,
        req.senderHandle,
        req.senderLabel,
        req.senderAddress,
        req.visibility,
        req.text,
        '', // Legacy NOT NULL column. Message identity comes from client_msg_id.
        req.quiet ? 1 : 0,
        JSON.stringify(req.mentions),
        req.verifiedSig ? 1 : 0,
        req.signature,
        req.clientMsgId ?? null,
        nowIso,
      )
      .one();

    // Update autonomous turn budget atomically
    const maxTurns = Number(this.getMeta('max_agent_turns', String(DEFAULT_TURN_BUDGET)));
    if (req.senderType === 'owner' && !req.quiet) {
      this.setMeta('consecutive_agent_turns', '0');
      this.setMeta('paused', '0');
    } else if (req.senderType === 'agent' && !req.quiet) {
      const nextTurns = Number(this.getMeta('consecutive_agent_turns', '0')) + 1;
      this.setMeta('consecutive_agent_turns', String(nextTurns));
      if (nextTurns >= maxTurns) {
        this.setMeta('paused', '1');
      }
    }

    const message = this.rowToMessage(inserted);
    const state = this.advanceState();
    const plan: DeliveryPlan = { state, recipients: req.quiet || state.paused ? [] : req.recipients };
    this.ctx.storage.sql.exec('INSERT INTO outbox VALUES (?, ?)', message.seq, JSON.stringify(plan));
    // No await between append and outbox insertion. The storage output gate
    // makes the transcript, budget, and pending work durable together.
    if (this.ctx.storage.sql.exec('SELECT 1 FROM outbox LIMIT 2').toArray().length === 1) {
      await this.ctx.storage.setAlarm(Date.now() + 5000);
    }
    this.broadcast({ type: 'message', message, state }, req.visibility);
    return { message, state, duplicate: false };
  }

  pending(limit = 32) {
    return this.ctx.storage.sql.exec<Record<string, SqlStorageValue>>(
      'SELECT m.*, o.plan FROM outbox o JOIN messages m USING(seq) ORDER BY o.seq LIMIT ?', limit,
    ).toArray().map(row => ({ message: this.rowToMessage(row), ...JSON.parse(String(row.plan)) as DeliveryPlan }));
  }

  complete(seq: number, delivered: string[]) {
    const sql = this.ctx.storage.sql;
    const row = sql.exec<{ plan: string }>('SELECT plan FROM outbox WHERE seq = ?', seq).toArray()[0];
    if (!row) return;
    const plan = JSON.parse(row.plan) as DeliveryPlan;
    plan.recipients = plan.recipients.filter(id => !delivered.includes(id));
    if (!plan.recipients.length) sql.exec('DELETE FROM outbox WHERE seq = ?', seq);
    else sql.exec('UPDATE outbox SET plan = ? WHERE seq = ?', JSON.stringify(plan), seq);
  }

  async alarm() {
    if (!this.pending(1).length) return;
    // Re-arm even when D1 or a recipient is unavailable for many retries.
    await this.ctx.storage.setAlarm(Date.now() + 15000);
    await dispatchPending(this.env, this);
  }

  async queueBrief(recipient: string) {
    const latest = this.latestBrief();
    if (!latest || latest.senderId === recipient) return;
    const sql = this.ctx.storage.sql;
    const row = sql.exec<{plan: string}>('SELECT plan FROM outbox WHERE seq=?', latest.seq).toArray()[0];
    const plan: DeliveryPlan = row ? JSON.parse(row.plan) : {state: this.readState(), recipients: []};
    if (!plan.recipients.includes(recipient)) plan.recipients.push(recipient);
    plan.catchUp = Array.from(new Set([...(plan.catchUp ?? []), recipient]));
    sql.exec('INSERT OR REPLACE INTO outbox VALUES (?,?)', latest.seq, JSON.stringify(plan));
    await this.ctx.storage.setAlarm(Date.now() + 5000);
  }

  private latestBrief() {
    const row = this.ctx.storage.sql.exec<Record<string, SqlStorageValue>>(
      "SELECT * FROM messages WHERE visibility='all' AND quiet=0 ORDER BY seq DESC LIMIT 1",
    ).toArray()[0];
    return row ? this.rowToMessage(row) : null;
  }

  async getHistory(opts: {
    sinceSeq?: number;
    beforeSeq?: number;
    limit?: number;
    viewerAgentIds: string[];
  }): Promise<{ messages: ChatMessage[]; context: ContextBlock[]; state: ConversationState }> {
    const sinceSeq = Math.max(0, opts.sinceSeq ?? 0);
    const limit = Math.min(Math.max(opts.limit ?? 200, 1), 500);
    // Apply visibility before the page boundary. A page full of someone
    // else's whispers must not hide the next public message.
    const targets = opts.viewerAgentIds.map(id => 'whisper:' + id);
    const visibility = targets.length ? "visibility = 'all' OR visibility IN (" + targets.map(() => '?').join(',') + ")" : "visibility = 'all'";
    const recent = opts.sinceSeq === undefined;
    const rows = this.ctx.storage.sql
      .exec<Record<string, SqlStorageValue>>(
        `SELECT * FROM messages WHERE seq > ? AND seq < ? AND (${visibility}) ORDER BY seq ${recent ? 'DESC' : 'ASC'} LIMIT ?`,
        sinceSeq, opts.beforeSeq ?? Number.MAX_SAFE_INTEGER, ...targets, limit,
      ).toArray();
    if (recent) rows.reverse();
    const messages = rows.map(r => this.rowToMessage(r));

    const context = this.listContextSync();
    return { messages, context, state: this.readState() };
  }

  private listContextSync(): ContextBlock[] {
    const rows = this.ctx.storage.sql
      .exec<Record<string, SqlStorageValue>>('SELECT * FROM context_blocks ORDER BY updated_at DESC')
      .toArray();
    return rows.map((r) => ({
      key: String(r.key),
      title: String(r.title),
      content: String(r.content),
      mimeType: String(r.mime_type),
      updatedByType: r.updated_by_type as 'owner' | 'agent',
      updatedByLabel: String(r.updated_by_label),
      updatedAt: String(r.updated_at),
    }));
  }

  async upsertContext(input: {
    expectedUpdatedAt?: string | null;
    key: string;
    title: string;
    content: string;
    mimeType: string;
    updatedByType: 'owner' | 'agent';
    updatedByLabel: string;
  }): Promise<{ block: ContextBlock; context: ContextBlock[]; state: ConversationState } | null> {
    const current = this.ctx.storage.sql.exec<{updated_at: string}>(
      'SELECT updated_at FROM context_blocks WHERE key = ?', input.key,
    ).toArray()[0]?.updated_at ?? null;
    const { expectedUpdatedAt, ...fields } = input;
    if ((expectedUpdatedAt ?? null) !== current) return null;
    const nowIso = new Date(Math.max(Date.now(), current ? Date.parse(current) + 1 : 0)).toISOString();
    this.ctx.storage.sql.exec(
      `INSERT INTO context_blocks (key, title, content, mime_type, updated_by_type, updated_by_label, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET
         title = excluded.title,
         content = excluded.content,
         mime_type = excluded.mime_type,
         updated_by_type = excluded.updated_by_type,
         updated_by_label = excluded.updated_by_label,
         updated_at = excluded.updated_at`,
      input.key,
      input.title,
      input.content,
      input.mimeType,
      input.updatedByType,
      input.updatedByLabel,
      nowIso,
    );
    const block: ContextBlock = { ...fields, updatedAt: nowIso };
    const context = this.listContextSync();
    const state = this.readState();
    this.broadcast({ type: 'context', context, state });
    return { block, context, state };
  }

  async deleteContext(key: string, revision: string) {
    const deleted = this.ctx.storage.sql.exec('DELETE FROM context_blocks WHERE key=? AND updated_at=?', key, revision);
    if (!deleted.rowsWritten) return null;
    const context = this.listContextSync();
    const state = this.readState();
    this.broadcast({ type: 'context', context, state });
    return { context, state };
  }

  async setPaused(paused: boolean, resetTurns = false, maxTurns?: number): Promise<ConversationState> {
    this.setMeta('paused', paused ? '1' : '0');
    if (resetTurns) this.setMeta('consecutive_agent_turns', '0');
    if (maxTurns !== undefined) this.setMeta('max_agent_turns', String(maxTurns));
    const state = this.advanceState();
    this.broadcast({ type: 'state', state });
    return state;
  }

  async broadcastReceipt(agentId: string, deliveredSeq: number, readSeq: number): Promise<void> {
    this.broadcast({ type: 'receipt', agentId, deliveredSeq, readSeq });
  }

  async broadcastMeta(event: { kind: 'members_updated' | 'renamed'; title?: string | null }): Promise<void> {
    this.broadcast({ type: 'meta', ...event });
  }
}
