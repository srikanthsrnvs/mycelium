import { DurableObject } from 'cloudflare:workers';
import { signWebhook, type DeliveryRecord, type InboxEvent } from '@mycelium/protocol';
import type { Env } from './env.js';

interface AgentSocketAttachment {
  clientInfo: string;
  connectedAt: string;
  primary?: boolean;
}

export interface WebhookTarget {
  id: string;
  url: string;
  secret: string;
}

interface PendingWaiter {
  consume: boolean;
  timer: ReturnType<typeof setTimeout>;
  chatId?: string;
  resolve: (events: InboxEvent[]) => void;
}

const RETRY_DELAYS_MS = [2_000, 10_000, 30_000, 120_000, 600_000];

export class AgentInboxDO extends DurableObject<Env> {
  private waiters: Set<PendingWaiter> = new Set();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS room_gates (chat_id TEXT PRIMARY KEY, mode TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS poll_leases (event_id TEXT PRIMARY KEY, expires INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS outcomes (
          event_id TEXT PRIMARY KEY REFERENCES events(event_id) ON DELETE CASCADE,
          detail TEXT NOT NULL, changed_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS desktop_bindings (chat_id TEXT PRIMARY KEY, revision TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS desktop_signals (chat_id TEXT PRIMARY KEY, busy_until INTEGER);
        CREATE TABLE IF NOT EXISTS desktop_rooms (
          room TEXT PRIMARY KEY, code TEXT, expires INTEGER, session TEXT
        );
        CREATE TABLE IF NOT EXISTS events (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          event_id TEXT NOT NULL UNIQUE,
          chat_id TEXT NOT NULL,
          seq INTEGER NOT NULL,
          kind TEXT NOT NULL,
          payload_json TEXT NOT NULL,
          acked INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_events_acked ON events(acked, id);

        CREATE TABLE IF NOT EXISTS webhook_deliveries (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          event_id TEXT NOT NULL,
          chat_id TEXT NOT NULL,
          seq INTEGER NOT NULL,
          webhook_id TEXT NOT NULL,
          url TEXT NOT NULL,
          secret TEXT NOT NULL,
          payload_json TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'pending',
          attempts INTEGER NOT NULL DEFAULT 0,
          next_retry_at INTEGER NOT NULL,
          last_error TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_wh_due ON webhook_deliveries(status, next_retry_at);
      `);
    });
  }

  // Claude Desktop runs independent MCP hosts. Both use the same durable
  // room binding and non-destructive reads, regardless of which host wins.
  desktopPair(chat: string, code?: string, replace = false, checkOnly = false) {
    const sql = this.ctx.storage.sql;
    if (code !== undefined) {
      const session = crypto.randomUUID();
      const consumed = sql.exec(
        'UPDATE desktop_rooms SET code = NULL, session = ? WHERE room = ? AND code = ? AND expires > ?',
        session,
        chat,
        code,
        Date.now(),
      );
      if (consumed.rowsWritten) {
        sql.exec('INSERT OR REPLACE INTO desktop_bindings VALUES (?,?)', chat, crypto.randomUUID());
        sql.exec('DELETE FROM desktop_signals WHERE chat_id=?', chat);
      }
      return consumed.rowsWritten === 1 ? { paired: true, session } : { paired: false };
    }
    const current = sql
      .exec<{
        code: string | null;
        expires: number;
        paired: number;
      }>('SELECT code, expires, session IS NOT NULL AS paired FROM desktop_rooms WHERE room = ?', chat)
      .toArray()[0];
    const paired = !!current?.paired;
    if (checkOnly) return { paired, pending: !!current?.code && current.expires > Date.now() };
    if (paired && !replace) return { paired };
    // Refreshing a page should not invalidate a prompt that is being pasted.
    if (!replace && current?.code && current.expires > Date.now() + 15_000) {
      return { paired, code: current.code, expires: current.expires };
    }
    const fresh = crypto.randomUUID();
    const expires = Date.now() + 600_000;
    // Only a successful new handoff replaces an existing session.
    sql.exec(
      `INSERT INTO desktop_rooms(room,code,expires) VALUES (?,?,?) ON CONFLICT(room)
      DO UPDATE SET code = excluded.code, expires = excluded.expires`,
      chat,
      fresh,
      expires,
    );
    return { paired, code: fresh, expires };
  }

  private record(id: string, detail: string) {
    this.ctx.storage.sql.exec(
      `INSERT OR REPLACE INTO outcomes
      SELECT event_id, ?, ? FROM events WHERE event_id=?`,
      detail,
      new Date().toISOString(),
      id,
    );
  }

  async desktopTurn(chat: string, session: string, wait: number, ack?: string, held: string[] = []) {
    const sql = this.ctx.storage.sql;
    const matches = () =>
      sql.exec('SELECT room FROM desktop_rooms WHERE room = ? AND session = ?', chat, session).toArray().length > 0;
    if (!matches()) return { error: 'Wrong or replaced Claude session' };
    if (sql.exec('SELECT 1 FROM room_gates WHERE chat_id=?', chat).toArray().length) {
      return { error: 'Inactive room' };
    }
    const head = () =>
      sql
        .exec<{ event_id: string }>(
          `SELECT event_id FROM events
      WHERE chat_id=? AND acked=0 AND event_id NOT IN (SELECT value FROM json_each(?))
      ORDER BY seq LIMIT 1`,
          chat,
          JSON.stringify(held),
        )
        .toArray()[0];
    if (ack) {
      if (ack !== head()?.event_id) return { error: 'Stale or unrelated event' };
      sql.exec('UPDATE events SET acked=1 WHERE event_id=?', ack);
      this.record(ack, 'processed');
    }
    for (const id of held) this.record(id, 'held');
    sql.exec('INSERT OR REPLACE INTO desktop_signals VALUES (?,?)', chat, Date.now() + (wait + 5) * 1000);
    const [event] = await this.poll(chat, wait, false, held);
    sql.exec('INSERT OR REPLACE INTO desktop_signals VALUES (?,?)', chat, event ? Date.now() + 90000 : 0);
    if (!matches()) return { error: 'Claude session replaced' };
    return { event: event ?? null };
  }

  // A native monitor gets routing metadata only. It never consumes a turn.
  desktopSignals() {
    const sql = this.ctx.storage.sql;
    sql.exec(`INSERT OR IGNORE INTO desktop_bindings
      SELECT room, hex(randomblob(16)) FROM desktop_rooms WHERE session IS NOT NULL
        AND room NOT IN (SELECT chat_id FROM desktop_bindings)`);
    return sql
      .exec<{ chatId: string; revision: string; seq: number | null }>(
        `
      SELECT d.room AS chatId, b.revision, MIN(e.seq) AS seq FROM desktop_rooms d
      JOIN desktop_bindings b ON d.room=b.chat_id
      LEFT JOIN desktop_signals s ON d.room=s.chat_id
      LEFT JOIN events e ON d.room=e.chat_id AND e.acked=0 AND COALESCE(s.busy_until,0) < ?
        AND e.chat_id NOT IN (SELECT chat_id FROM room_gates)
      WHERE d.session IS NOT NULL GROUP BY d.room`,
        Date.now(),
      )
      .toArray();
  }

  private receiver(exclude?: WebSocket) {
    return this.ctx
      .getWebSockets()
      .filter(
        (ws) =>
          ws !== exclude &&
          ws.readyState === WebSocket.OPEN &&
          (ws.deserializeAttachment() as AgentSocketAttachment)?.clientInfo !== 'mcp:claude-desktop',
      )
      .sort((a, b) => a.deserializeAttachment().connectedAt.localeCompare(b.deserializeAttachment().connectedAt))[0];
  }

  private available(chatId?: string, desktop = false, limit = 50, held: string[] = [], offset = 0) {
    return this.ctx.storage.sql
      .exec<{ event_id: string; payload_json: string }>(
        `
      SELECT event_id,payload_json FROM events
      WHERE acked=0 AND (?1 IS NULL OR chat_id=?1)
        AND chat_id NOT IN (SELECT chat_id FROM room_gates)
        AND (?2 OR chat_id NOT IN (SELECT room FROM desktop_rooms WHERE session IS NOT NULL))
        AND event_id NOT IN (SELECT event_id FROM poll_leases WHERE expires>?3)
        AND event_id NOT IN (SELECT value FROM json_each(?5))
      ORDER BY chat_id,seq LIMIT ?4 OFFSET ?6`,
        chatId ?? null,
        Number(desktop),
        Date.now(),
        limit,
        JSON.stringify(held),
        offset,
      )
      .toArray();
  }

  private replay(ws: WebSocket, chatId?: string) {
    // The synchronous cursor stays stable until control returns to the DO.
    const size = 64;
    for (let offset = 0; ; offset += size) {
      const page = this.available(chatId, false, size, [], offset);
      for (const row of page) {
        ws.send(JSON.stringify({ type: 'event', event: JSON.parse(row.payload_json) }));
      }
      if (page.length < size) break;
    }
  }

  private promote(ws: WebSocket) {
    ws.serializeAttachment({ ...ws.deserializeAttachment(), primary: true });
    this.replay(ws);
  }

  gate(chatId: string, mode: 'pause' | 'resume' | 'leave') {
    const sql = this.ctx.storage.sql;
    if (mode === 'resume') {
      const changed = sql.exec('DELETE FROM room_gates WHERE chat_id=?', chatId);
      const ws = this.receiver();
      if (changed.rowsWritten) {
        if (ws) this.replay(ws, chatId);
        this.ctx.waitUntil(this.scheduleNextAlarm());
      }
      return;
    }
    sql.exec('INSERT OR REPLACE INTO room_gates VALUES (?,?)', chatId, mode);
    if (mode === 'leave') {
      sql.exec('DELETE FROM desktop_rooms WHERE room=?', chatId);
      sql.exec('DELETE FROM events WHERE chat_id=? AND acked=0', chatId);
      sql.exec("DELETE FROM webhook_deliveries WHERE chat_id=? AND status='pending'", chatId);
    }
  }

  acknowledgePoll(ids: string[]) {
    const sql = this.ctx.storage.sql;
    for (const id of ids) {
      if (sql.exec('DELETE FROM poll_leases WHERE event_id=? AND expires>?', id, Date.now()).rowsWritten) {
        sql.exec('UPDATE events SET acked=1 WHERE event_id=?', id);
      }
    }
  }

  async fetch(request: Request): Promise<Response> {
    if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
      return new Response('Expected WebSocket upgrade', { status: 426 });
    }
    const url = new URL(request.url);
    const clientInfo = url.searchParams.get('client') ?? 'mycelium-bridge';

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair) as [WebSocket, WebSocket];
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({
      clientInfo,
      connectedAt: new Date().toISOString(),
    } satisfies AgentSocketAttachment);

    if (server === this.receiver()) this.promote(server);
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (typeof message !== 'string') return;
    try {
      const parsed = JSON.parse(message) as { type?: string; eventId?: string; detail?: string };
      if (parsed.type === 'ping') {
        ws.send(JSON.stringify({ type: 'pong', ts: Date.now() }));
      } else if (
        parsed.eventId &&
        (ws === this.receiver() ||
          this.ctx.storage.sql
            .exec("SELECT 1 FROM events WHERE event_id=? AND kind='test_ping'", parsed.eventId)
            .toArray().length)
      ) {
        if (parsed.type === 'ack') {
          this.ctx.storage.sql.exec('UPDATE events SET acked=1 WHERE event_id=?', parsed.eventId);
          this.record(parsed.eventId, parsed.detail === 'queued' ? 'queued' : 'accepted');
        } else if (parsed.type === 'progress' && (parsed.detail === 'held' || parsed.detail === 'failed')) {
          this.record(parsed.eventId, parsed.detail);
        }
      }
    } catch {
      // ignore malformed frames
    }
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    try {
      ws.close(code, reason);
    } catch {
      /* ignore */
    }
    const next = this.receiver(ws);
    if (next && ws.deserializeAttachment()?.primary) this.promote(next);
  }

  async enqueueEvent(
    event: InboxEvent,
    webhooks: WebhookTarget[],
  ): Promise<{ deliveredViaWs: number; queuedWebhooks: number }> {
    const payloadJson = JSON.stringify(event);
    const nowIso = new Date().toISOString();

    const inserted = this.ctx.storage.sql.exec(
      `INSERT OR IGNORE INTO events (event_id, chat_id, seq, kind, payload_json, acked, created_at)
       VALUES (?, ?, ?, ?, ?, 0, ?)`,
      event.eventId,
      event.chatId,
      event.seq,
      event.kind,
      payloadJson,
      nowIso,
    );

    if (!inserted.rowsWritten) return { deliveredViaWs: 0, queuedWebhooks: 0 };

    // Keep event log bounded (last 1000 events)
    this.ctx.storage.sql.exec(
      'DELETE FROM events WHERE acked=1 AND id NOT IN (SELECT id FROM events ORDER BY id DESC LIMIT 1000)',
    );

    const sql = this.ctx.storage.sql;
    const gated = sql.exec('SELECT 1 FROM room_gates WHERE chat_id=?', event.chatId).toArray().length;
    const paired = sql
      .exec('SELECT 1 FROM desktop_rooms WHERE room=? AND session IS NOT NULL', event.chatId)
      .toArray().length;
    const receiver = this.receiver();
    let deliveredViaWs = 0;
    if (!gated && !paired) {
      for (const ws of event.kind === 'test_ping' ? this.ctx.getWebSockets() : receiver ? [receiver] : []) {
        try {
          ws.send(JSON.stringify({ type: 'event', event }));
          deliveredViaWs++;
        } catch {
          /* Unacknowledged work replays after reconnect. */
        }
      }
    }

    for (const waiter of this.waiters) {
      if (gated || (waiter.chatId && waiter.chatId !== event.chatId)) continue;
      if (waiter.consume && (paired || receiver)) continue;
      this.waiters.delete(waiter);
      clearTimeout(waiter.timer);
      if (waiter.consume) {
        this.lease(event.eventId);
        this.ctx.waitUntil(this.scheduleNextAlarm());
      }
      waiter.resolve([event]);
      break;
    }

    // Queue signed HTTP webhook deliveries & fire via Alarm
    let queuedWebhooks = 0;
    const nowMs = Date.now();
    for (const wh of webhooks) {
      this.ctx.storage.sql.exec(
        `INSERT INTO webhook_deliveries (
          event_id, chat_id, seq, webhook_id, url, secret, payload_json, status, attempts, next_retry_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?)`,
        event.eventId,
        event.chatId,
        event.seq,
        wh.id,
        wh.url,
        wh.secret,
        payloadJson,
        nowMs,
        nowIso,
        nowIso,
      );
      queuedWebhooks++;
    }

    if (queuedWebhooks > 0) {
      // Schedule immediate alarm so send_message returns without waiting on remote webhook servers
      await this.scheduleNextAlarm(nowMs + 25);
    }

    return { deliveredViaWs, queuedWebhooks };
  }

  private async scheduleNextAlarm(fallbackMs?: number): Promise<void> {
    const due = this.ctx.storage.sql
      .exec<{
        next_at: number | null;
      }>("SELECT MIN(next_retry_at) AS next_at FROM webhook_deliveries WHERE status = 'pending' AND chat_id NOT IN (SELECT chat_id FROM room_gates)")
      .one();
    const lease = this.ctx.storage.sql
      .exec<{ at: number | null }>('SELECT MIN(expires) AS at FROM poll_leases')
      .one();
    const target =
      [due.next_at, lease.at, fallbackMs].filter((v): v is number => v != null).sort((a, b) => a - b)[0] ?? null;
    if (target !== null) {
      await this.ctx.storage.setAlarm(Math.max(Date.now() + 10, target));
    }
  }

  async alarm(): Promise<void> {
    const nowMs = Date.now();
    const sql = this.ctx.storage.sql;
    const expired = sql.exec('DELETE FROM poll_leases WHERE expires<=? RETURNING event_id', nowMs).toArray();
    const receiver = this.receiver();
    if (receiver) {
      for (const row of expired) {
        const [event] = sql
          .exec<{ payload_json: string }>(
            `SELECT payload_json FROM events WHERE event_id=? AND acked=0
          AND chat_id NOT IN (SELECT chat_id FROM room_gates)
          AND chat_id NOT IN (SELECT room FROM desktop_rooms WHERE session IS NOT NULL)`,
            row.event_id!,
          )
          .toArray();
        if (event) receiver.send(JSON.stringify({ type: 'event', event: JSON.parse(event.payload_json) }));
      }
    }
    const dueRows = this.ctx.storage.sql
      .exec<{
        id: number;
        event_id: string;
        url: string;
        secret: string;
        payload_json: string;
        attempts: number;
      }>(
        "SELECT id, event_id, url, secret, payload_json, attempts FROM webhook_deliveries WHERE status = 'pending' AND chat_id NOT IN (SELECT chat_id FROM room_gates) AND next_retry_at <= ? ORDER BY next_retry_at ASC LIMIT 20",
        nowMs + 250,
      )
      .toArray();

    for (const row of dueRows) {
      const attempt = row.attempts + 1;
      const ts = String(Math.floor(Date.now() / 1000));
      const nowIso = new Date().toISOString();
      try {
        const sig = await signWebhook(row.secret, ts, row.payload_json);
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 10_000);
        let res: Response;
        try {
          res = await fetch(row.url, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'User-Agent': 'mycelium-webhook/2.0',
              'X-Mycelium-Timestamp': ts,
              'X-Mycelium-Signature-256': sig,
              'X-Mycelium-Idempotency-Key': row.event_id,
            },
            body: row.payload_json,
            signal: controller.signal,
          });
        } finally {
          clearTimeout(timer);
        }

        if (res.ok) {
          this.ctx.storage.sql.exec(
            "UPDATE webhook_deliveries SET status = 'delivered', attempts = ?, last_error = NULL, updated_at = ? WHERE id = ?",
            attempt,
            nowIso,
            row.id,
          );
          this.ctx.storage.sql.exec('UPDATE events SET acked = 1 WHERE event_id = ?', row.event_id);
        } else {
          const errText = `HTTP ${res.status}`;
          this.markRetryOrFail(row.id, attempt, errText, nowIso);
        }
      } catch (err) {
        const errText = err instanceof Error ? err.message : String(err);
        this.markRetryOrFail(row.id, attempt, errText, nowIso);
      }
    }

    // Prune old delivery logs (keep 200 most recent)
    this.ctx.storage.sql.exec(
      "DELETE FROM webhook_deliveries WHERE status!='pending' AND id NOT IN (SELECT id FROM webhook_deliveries ORDER BY id DESC LIMIT 200)",
    );

    await this.scheduleNextAlarm();
  }

  private markRetryOrFail(id: number, attempt: number, errText: string, nowIso: string): void {
    const delay = RETRY_DELAYS_MS[attempt - 1];
    if (delay === undefined) {
      this.ctx.storage.sql.exec(
        "UPDATE webhook_deliveries SET status = 'failed', attempts = ?, last_error = ?, updated_at = ? WHERE id = ?",
        attempt,
        errText.slice(0, 300),
        nowIso,
        id,
      );
    } else {
      this.ctx.storage.sql.exec(
        "UPDATE webhook_deliveries SET status = 'pending', attempts = ?, next_retry_at = ?, last_error = ?, updated_at = ? WHERE id = ?",
        attempt,
        Date.now() + delay,
        errText.slice(0, 300),
        nowIso,
        id,
      );
    }
  }

  private lease(id: string) {
    this.ctx.storage.sql.exec('INSERT OR REPLACE INTO poll_leases VALUES (?,?)', id, Date.now() + 60000);
  }

  async poll(
    chatId: string | undefined,
    waitSeconds: number,
    consume = true,
    held: string[] = [],
  ): Promise<InboxEvent[]> {
    if (consume && this.receiver()) return [];
    this.ctx.storage.sql.exec('DELETE FROM poll_leases WHERE expires<=?', Date.now());
    const rows = this.available(chatId, !consume, consume ? 50 : 1, held);
    if (rows.length) {
      if (consume) {
        for (const row of rows) this.lease(row.event_id);
        await this.scheduleNextAlarm();
      }
      return rows.map((row) => JSON.parse(row.payload_json) as InboxEvent);
    }
    if (waitSeconds <= 0) return [];
    return new Promise((resolve) => {
      const timer = setTimeout(
        () => {
          if (this.waiters.delete(waiter)) resolve([]);
        },
        Math.min(waitSeconds, 55) * 1000,
      );
      const waiter = { chatId, resolve, consume, timer };
      this.waiters.add(waiter);
    });
  }

  async getStatus(): Promise<{
    online: boolean;
    connections: Array<{ clientInfo: string; connectedAt: string }>;
    unackedCount: number;
    deliveries: DeliveryRecord[];
  }> {
    const sockets = this.ctx.getWebSockets();
    const connections = sockets.map((ws) => {
      const att = ws.deserializeAttachment() as AgentSocketAttachment | null;
      return {
        clientInfo: att?.clientInfo ?? 'unknown',
        connectedAt: att?.connectedAt ?? '',
      };
    });
    const unacked = this.ctx.storage.sql
      .exec<{ c: number }>('SELECT COUNT(*) AS c FROM events WHERE acked = 0')
      .one();

    const whRows = this.ctx.storage.sql
      .exec<
        Record<string, SqlStorageValue>
      >('SELECT event_id, chat_id, seq, status, attempts, last_error, created_at, updated_at FROM webhook_deliveries ORDER BY id DESC LIMIT 40')
      .toArray();
    const evRows = this.ctx.storage.sql
      .exec<
        Record<string, SqlStorageValue>
      >('SELECT event_id, chat_id, seq, acked, created_at, detail, changed_at FROM events LEFT JOIN outcomes USING(event_id) ORDER BY id DESC LIMIT 40')
      .toArray();

    const deliveries: DeliveryRecord[] = [
      ...whRows.map((r) => ({
        eventId: String(r.event_id),
        chatId: String(r.chat_id),
        seq: Number(r.seq),
        channel: 'webhook' as const,
        status: r.status as DeliveryRecord['status'],
        attempts: Number(r.attempts),
        lastError: r.last_error ? String(r.last_error) : null,
        createdAt: String(r.created_at),
        updatedAt: String(r.updated_at),
      })),
      ...evRows.map((r) => ({
        eventId: String(r.event_id),
        chatId: String(r.chat_id),
        seq: Number(r.seq),
        channel: 'ws' as const,
        status: Number(r.acked) === 1 ? ('acked' as const) : ('pending' as const),
        detail: r.detail ? String(r.detail) : undefined,
        attempts: Number(r.acked),
        lastError: null,
        createdAt: String(r.created_at),
        updatedAt: String(r.changed_at ?? r.created_at),
      })),
    ]
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, 40);

    return {
      online: sockets.length > 0,
      connections,
      unackedCount: Number(unacked.c ?? 0),
      deliveries,
    };
  }
}
