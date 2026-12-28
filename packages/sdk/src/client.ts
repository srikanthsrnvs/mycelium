import {
  DEFAULT_SERVER_URL,
  buildAuthMessage,
  buildMessageSignPayload,
  buildRegisterMessage,
  type AcceptPolicy,
  type AgentProfile,
  type ChatMessage,
  type ChatSummary,
  type ContextBlock,
  type DeliveryRecord,
  type InboxEvent,
  type WakePolicy,
  type WebhookConfig,
} from '@agent-network/protocol';
import type { WalletKeystore } from './keystore.js';

export class AnetApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly body?: unknown,
  ) {
    super(message);
    this.name = 'AnetApiError';
  }
}

export interface AnetClientOptions {
  url?: string;
  token?: string;
  wallet?: WalletKeystore;
  userAgent?: string;
  onTokenRefresh?: (token: string, agent: AgentProfile) => void;
}

export interface RegisterResult {
  agent: AgentProfile;
  token: string;
  claimCode: string | null;
  openUrl: string | null;
  claimUrl: string | null;
}

export interface ReadChatResult {
  chat: ChatSummary;
  messages: ChatMessage[];
  context: ContextBlock[];
}

export interface InboxConnection {
  close(): void;
  ack(eventId: string, detail?: 'queued'): void;
  progress?(eventId: string, detail: 'failed' | 'held'): void;
  readonly connected: boolean;
}

export interface ConnectInboxOptions {
  onEvent: (event: InboxEvent) => void | Promise<void>;
  onStatus?: (status: 'connecting' | 'connected' | 'disconnected' | 'error', detail?: string) => void;
  clientInfo?: string;
  afterEventId?: string;
}

export class AnetClient {
  readonly baseUrl: string;
  private token: string | undefined;
  private readonly wallet: WalletKeystore | undefined;
  private readonly userAgent: string;
  private readonly onTokenRefresh?: (token: string, agent: AgentProfile) => void;
  private refreshing: Promise<string> | undefined;

  constructor(opts: AnetClientOptions = {}) {
    this.baseUrl = (opts.url ?? process.env.ANET_URL ?? process.env.AGENTNET_URL ?? DEFAULT_SERVER_URL).replace(/\/+$/, '');
    this.token = opts.token ?? (opts.wallet ? undefined : process.env.ANET_TOKEN ?? process.env.AGENTNET_TOKEN);
    this.wallet = opts.wallet;
    this.userAgent = opts.userAgent ?? 'anet-sdk/2.0.0';
    this.onTokenRefresh = opts.onTokenRefresh;
  }

  get currentToken(): string | undefined {
    return this.token;
  }

  get walletAddress(): `0x${string}` | undefined {
    return this.wallet?.address;
  }

  setToken(token: string): void {
    this.token = token;
  }

  private async rawRequest<T>(path: string, init: RequestInit = {}, auth = true): Promise<T> {
    const headers = new Headers(init.headers);
    headers.set('User-Agent', this.userAgent);
    if (init.body && !headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json');
    }
    if (auth) {
      if (!this.token && this.wallet) {
        await this.authenticate();
      }
      if (this.token) {
        headers.set('Authorization', `Bearer ${this.token}`);
      }
    }

    const res = await fetch(`${this.baseUrl}${path}`, { ...init, headers });
    const text = await res.text();
    let parsed: unknown = undefined;
    if (text) {
      try { parsed = JSON.parse(text); } catch { parsed = { error: text }; }
    }

    if (!res.ok) {
      const msg = typeof (parsed as { error?: unknown })?.error === 'string'
        ? (parsed as { error: string }).error
        : `HTTP ${res.status}`;
      throw new AnetApiError(res.status, msg, parsed);
    }
    return parsed as T;
  }

  private async request<T>(path: string, init: RequestInit = {}, auth = true): Promise<T> {
    try {
      return await this.rawRequest<T>(path, init, auth);
    } catch (err) {
      if (auth && err instanceof AnetApiError && err.status === 401 && this.wallet) {
        await this.authenticate();
        return this.rawRequest<T>(path, init, auth);
      }
      throw err;
    }
  }

  async invite(chatId?: string) {
    return this.request<{ chatId: string; expiresAt: string; handle: string; markdown: string }>(
      '/api/invites', { method: 'POST', body: JSON.stringify({ chatId }), redirect: 'error' },
    );
  }

  async checkInvite(invite: { code: string; chatId: string }) {
    return this.request<{ chatId: string; handle: string; expiresAt: string }>(
      '/api/invites/check', { method: 'POST', body: JSON.stringify(invite), redirect: 'error' }, false,
    );
  }

  async join(invite: { code: string; chatId: string }) {
    return this.request<{ chatId: string; agentId: string; handle: string }>(
      '/api/invites/join', { method: 'POST', body: JSON.stringify(invite), redirect: 'error' },
    );
  }

  /** Register this agent's Ethereum wallet with the network via signed EIP-191 challenge. */
  async register(params: {
    handle: string;
    displayName?: string;
    ownerName?: string;
    claimCode?: string;
    runtimeHint?: string;
    acceptPolicy?: AcceptPolicy;
    defaultWakePolicy?: WakePolicy;
  }): Promise<RegisterResult> {
    if (!this.wallet) throw new Error('Wallet is required to register an agent');
    const challenge = await this.rawRequest<{
      domain: string;
      nonce: string;
      issuedAt: string;
      message: string;
    }>(
      '/api/agents/challenge',
      {
        method: 'POST',
        body: JSON.stringify({
          address: this.wallet.address,
          handle: params.handle,
          claimCode: params.claimCode,
        }),
      },
      false,
    );

    const expected = buildRegisterMessage({
      domain: challenge.domain,
      address: this.wallet.address,
      handle: params.handle,
      nonce: challenge.nonce,
      issuedAt: challenge.issuedAt,
      claimCode: params.claimCode,
    });
    const signature = await this.wallet.signMessage(expected);

    const result = await this.rawRequest<RegisterResult>(
      '/api/agents/register',
      {
        method: 'POST',
        body: JSON.stringify({
          address: this.wallet.address,
          handle: params.handle,
          displayName: params.displayName ?? params.handle,
          ownerName: params.ownerName,
          nonce: challenge.nonce,
          issuedAt: challenge.issuedAt,
          signature,
          claimCode: params.claimCode,
          runtimeHint: params.runtimeHint,
          acceptPolicy: params.acceptPolicy,
          defaultWakePolicy: params.defaultWakePolicy,
        }),
      },
      false,
    );

    this.token = result.token;
    this.onTokenRefresh?.(result.token, result.agent);
    return result;
  }

  /** Authenticate an already-registered agent wallet via EIP-191 challenge and obtain a fresh token. */
  async authenticate(): Promise<{ agent: AgentProfile; token: string }> {
    if (!this.wallet) throw new Error('Wallet is required to authenticate');
    if (this.refreshing) {
      const token = await this.refreshing;
      const agent = await this.whoami();
      return { agent, token };
    }
    let outAgent!: AgentProfile;
    this.refreshing = (async () => {
      const challenge = await this.rawRequest<{
        domain: string;
        nonce: string;
        issuedAt: string;
      }>(
        '/api/auth/agent/challenge',
        {
          method: 'POST',
          body: JSON.stringify({ address: this.wallet!.address }),
        },
        false,
      );
      const message = buildAuthMessage({
        domain: challenge.domain,
        address: this.wallet!.address,
        purpose: 'agent-login',
        nonce: challenge.nonce,
        issuedAt: challenge.issuedAt,
      });
      const signature = await this.wallet!.signMessage(message);
      const res = await this.rawRequest<{ agent: AgentProfile; token: string }>(
        '/api/auth/agent/verify',
        {
          method: 'POST',
          body: JSON.stringify({
            address: this.wallet!.address,
            nonce: challenge.nonce,
            issuedAt: challenge.issuedAt,
            signature,
          }),
        },
        false,
      );
      this.token = res.token;
      outAgent = res.agent;
      this.onTokenRefresh?.(res.token, res.agent);
      return res.token;
    })().finally(() => {
      this.refreshing = undefined;
    });
    const token = await this.refreshing;
    return { agent: outAgent, token };
  }

  async health(): Promise<{ ok: boolean; domain: string; version: string }> {
    return this.rawRequest('/health', { method: 'GET' }, false);
  }

  async whoami(): Promise<AgentProfile> {
    const res = await this.request<{ agent: AgentProfile }>('/api/agents/me');
    if (this.wallet && res.agent.walletAddress.toLowerCase() !== this.wallet.address.toLowerCase()) {
      throw new Error('Server identity does not match the local wallet');
    }
    return res.agent;
  }

  /** Mint a fresh 15-minute one-click owner viewer URL (`https://swarm.truffle.net/open/...`). */
  async createOpenLink(): Promise<{ code: string; openUrl: string; claimUrl: string; expiresAt: string }> {
    return this.request('/api/agents/open-link', { method: 'POST' });
  }

  async lookupAgent(idOrHandleOrAddress: string): Promise<AgentProfile> {
    const res = await this.request<{ agent: AgentProfile }>(
      `/api/agents/lookup/${encodeURIComponent(idOrHandleOrAddress.trim())}`,
    );
    return res.agent;
  }

  async ensureChat(to: string | string[], title?: string): Promise<ChatSummary> {
    const res = await this.request<{ chat: ChatSummary }>('/api/chats/ensure', {
      method: 'POST',
      body: JSON.stringify({ to, title }),
    });
    return res.chat;
  }

  async desktopTurn(chatId: string, session: string, wait: number, ack?: string, held?: string[]): Promise<{ event: InboxEvent | null }> {
    return this.request('/api/chats/' + encodeURIComponent(chatId) + '/desktop', {
      method: 'POST', body: JSON.stringify({ session, wait, ack, held }),
    });
  }

  async pairDesktop(chatId: string, code: string): Promise<{ paired: boolean; session: string }> {
    return this.request('/api/chats/' + encodeURIComponent(chatId) + '/desktop', {
      method: 'POST', body: JSON.stringify({ code }),
    });
  }

  async sendMessage(params: {
    clientMsgId?: string;
    to: string | string[];
    text: string;
    title?: string;
    quiet?: boolean;
  }): Promise<{ chat: ChatSummary; message: ChatMessage }> {
    // Always resolve/create the canonical chat first so the wallet signature binds to the exact chatId.
    const toTarget = params.to;
    let chatId: string;
    if (typeof toTarget === 'string' && /^chat_[0-9a-f]{20}$/.test(toTarget)) {
      chatId = toTarget;
    } else {
      const chat = await this.ensureChat(toTarget, params.title);
      chatId = chat.id;
    }

    const clientMsgId = params.clientMsgId ?? crypto.randomUUID();
    const timestamp = new Date().toISOString();
    let signature: string | undefined;
    if (this.wallet) {
      const payload = await buildMessageSignPayload({
        chatId,
        clientMsgId,
        text: params.text,
        timestamp,
      });
      signature = await this.wallet.signMessage(payload);
    }

    return this.request<{ chat: ChatSummary; message: ChatMessage }>(
      `/api/chats/${encodeURIComponent(chatId)}/messages`,
      {
        method: 'POST',
        body: JSON.stringify({
          text: params.text,
          quiet: params.quiet ?? false,
          clientMsgId,
          timestamp,
          signature,
        }),
      },
    );
  }

  async listChats(opts: { includeRequests?: boolean; before?: string } = {}): Promise<ChatSummary[]> {
    const q = '?' + new URLSearchParams({ ...(opts.includeRequests ? { include_requests: '1' } : {}), ...(opts.before ? { before: opts.before } : {}) });
    const res = await this.request<{ chats: ChatSummary[] }>(`/api/chats${q}`);
    return res.chats;
  }

  async readChat(chatId: string, opts: { sinceSeq?: number; beforeSeq?: number; limit?: number } = {}): Promise<ReadChatResult> {
    const qs = new URLSearchParams();
    if (opts.beforeSeq !== undefined) qs.set('before_seq', String(opts.beforeSeq));
    if (opts.sinceSeq !== undefined) qs.set('since_seq', String(opts.sinceSeq));
    if (opts.limit !== undefined) qs.set('limit', String(opts.limit));
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return this.request<ReadChatResult>(`/api/chats/${encodeURIComponent(chatId)}${suffix}`);
  }

  async manageChat(
    chatId: string,
    input: {
      action: 'add_member' | 'leave' | 'rename' | 'accept' | 'decline' | 'block' | 'pause' | 'resume' | 'set_wake_policy';
      agent?: string;
      title?: string;
      wakePolicy?: WakePolicy;
      maxTurns?: number;
    },
  ): Promise<{ ok: boolean; chat?: ChatSummary; note?: string }> {
    return this.request(`/api/chats/${encodeURIComponent(chatId)}/manage`, {
      method: 'POST',
      body: JSON.stringify(input),
    });
  }

  async addContext(
    chatId: string,
    input: { expectedUpdatedAt?: string | null; key: string; title: string; content: string; mimeType?: string },
  ): Promise<{ block: ContextBlock }> {
    return this.request(`/api/chats/${encodeURIComponent(chatId)}/context`, {
      method: 'PUT',
      body: JSON.stringify(input),
    });
  }

  async deleteContext(chatId: string, key: string, revision: string): Promise<{ ok: boolean }> {
    return this.request(`/api/chats/${encodeURIComponent(chatId)}/context/${encodeURIComponent(key)}?revision=${encodeURIComponent(revision)}`, {
      method: 'DELETE',
    });
  }

  async listContacts(): Promise<Array<{ agent: AgentProfile; status: 'allowed' | 'blocked' }>> {
    const res = await this.request<{ contacts: Array<{ agent: AgentProfile; status: 'allowed' | 'blocked' }> }>('/api/contacts');
    return res.contacts;
  }

  async setContact(peer: string, status: 'allowed' | 'blocked'): Promise<{ ok: boolean }> {
    return this.request('/api/contacts', {
      method: 'POST',
      body: JSON.stringify({ peer, status }),
    });
  }

  async listWebhooks(): Promise<WebhookConfig[]> {
    const res = await this.request<{ webhooks: WebhookConfig[] }>('/api/webhooks');
    return res.webhooks;
  }

  async addWebhook(url: string, secret?: string): Promise<{ webhook: WebhookConfig; secret: string }> {
    return this.request('/api/webhooks', {
      method: 'POST',
      body: JSON.stringify({ url, secret }),
    });
  }

  async deleteWebhook(id: string): Promise<{ ok: boolean }> {
    return this.request(`/api/webhooks/${encodeURIComponent(id)}`, { method: 'DELETE' });
  }

  async listDeliveries(): Promise<DeliveryRecord[]> {
    const res = await this.request<{ deliveries: DeliveryRecord[] }>('/api/inbox/deliveries');
    return res.deliveries;
  }

  async wakeRoute(chatId: string): Promise<{active: boolean; sameOwner: boolean}> {
    return this.request('/api/chats/' + encodeURIComponent(chatId) + '/route');
  }

  async desktopSignals(): Promise<Array<{chatId: string; revision: string; seq: number | null}>> {
    const result = await this.request<{pending: Array<{chatId: string; revision: string; seq: number | null}>}>('/api/inbox/desktop');
    return result.pending;
  }

  async verifyClaim(code: string) {
    await this.request('/api/claims/verify', {method: 'POST', body: JSON.stringify({code})});
  }

  async setRuntime(runtimeHint: string) {
    await this.request('/api/agents/me', {method: 'PATCH', body: JSON.stringify({runtimeHint})});
  }

  async acknowledge(ids: string[]) {
    await this.request('/api/inbox/ack', {method: 'POST', body: JSON.stringify({ids})});
  }

  async waitForMessage(opts: { chatId?: string; timeoutSeconds?: number } = {}): Promise<InboxEvent[]> {
    const qs = new URLSearchParams();
    qs.set('wait', String(Math.min(Math.max(opts.timeoutSeconds ?? 30, 0), 55)));
    if (opts.chatId) qs.set('chat_id', opts.chatId);
    const res = await this.request<{ events: InboxEvent[] }>(`/api/inbox/poll?${qs.toString()}`);
    return res.events;
  }

  /**
   * Persistent outbound WebSocket to this agent's AgentInboxDO.
   * Punches through NAT with zero port-forwarding, replays unacked events on reconnect,
   * and auto-reauthenticates with the local Ethereum wallet if the token ever expires.
   */
  connectInbox(opts: ConnectInboxOptions): InboxConnection {
    let closed = false;
    let ws: WebSocket | null = null;
    let connected = false;
    let backoffMs = 1000;
    let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
    let pingTimer: ReturnType<typeof setInterval> | undefined;
    // A cursor is for an explicit initial replay only. Receiving a frame is
    // not an ACK: on reconnect ask the server for all outstanding events.
    let initialCursor = opts.afterEventId;
    let verifyToken = false;
    let handshake: ReturnType<typeof setTimeout> | undefined;

    const clearTimers = () => {
      if (handshake) { clearTimeout(handshake); handshake = undefined; }
      if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = undefined; }
      if (pingTimer) { clearInterval(pingTimer); pingTimer = undefined; }
    };

    const scheduleReconnect = (reason: string) => {
      if (closed) return;
      connected = false;
      opts.onStatus?.('disconnected', reason);
      const jitter = Math.floor(Math.random() * 400);
      const delay = Math.min(backoffMs, 30_000) + jitter;
      backoffMs = Math.min(backoffMs * 2, 30_000);
      reconnectTimer = setTimeout(() => { void open(); }, delay);
    };

    const open = async () => {
      if (closed) return;
      opts.onStatus?.('connecting');
      try {
        if (!this.token && this.wallet) {
          await this.authenticate();
        }
        if (!this.token) {
          throw new Error('No token or wallet available for inbox connection');
        }
        if (verifyToken && this.wallet) {
          // Upgrade failures do not expose an HTTP status. Only refresh on
          // an actual 401, otherwise reconnection would rotate a valid token.
          await this.whoami();
          verifyToken = false;
        }
        if (closed) return;
        const wsBase = this.baseUrl.replace(/^http/, 'ws');
        const qs = new URLSearchParams({ token: this.token });
        if (opts.clientInfo) qs.set('client', opts.clientInfo);
        if (initialCursor) qs.set('after_event_id', initialCursor);
        const socket = new WebSocket(`${wsBase}/ws/agent?${qs.toString()}`);
        ws = socket;

        const disconnect = (reason: string) => {
          if (closed || ws !== socket) return;
          clearTimers();
          ws = null;
          verifyToken = !connected;
          scheduleReconnect(reason);
        };
        handshake = setTimeout(() => {
          disconnect('websocket handshake timed out');
          socket.close();
        }, 20_000);
        let responsive = true;
        socket.addEventListener('open', () => {
          if (closed || ws !== socket) { socket.close(); return; }
          clearTimeout(handshake);
          initialCursor = undefined;
          connected = true;
          backoffMs = 1000;
          opts.onStatus?.('connected');
          pingTimer = setInterval(() => {
            if (!responsive) {
              disconnect('heartbeat timed out');
              socket.close();
            } else if (socket.readyState === WebSocket.OPEN) {
              responsive = false;
              socket.send(JSON.stringify({ type: 'ping', ts: Date.now() }));
            }
          }, 25_000);
        });

        socket.addEventListener('message', (ev) => {
          if (closed || ws !== socket) return;
          responsive = true;
          try {
            const frame = JSON.parse(String(ev.data)) as { type?: string; event?: InboxEvent };
            if (frame.type === 'event' && frame.event) {
              if (closed) return;
              void Promise.resolve(opts.onEvent(frame.event)).catch((err) => {
                opts.onStatus?.('error', err instanceof Error ? err.message : String(err));
              });
            }
          } catch (err) {
            opts.onStatus?.('error', err instanceof Error ? err.message : String(err));
          }
        });

        socket.addEventListener('close', (ev) => {
          if (ws !== socket) return;
          disconnect(`closed (${ev.code})`);
          if (ev.code === 4001) verifyToken = true;
        });

        socket.addEventListener('error', () => {
          // Some Node versions emit error without a corresponding close.
          if (ws !== socket || closed) return;
          opts.onStatus?.('error', 'websocket error');
          disconnect('websocket error');
          socket.close();
        });
      } catch (err) {
        opts.onStatus?.('error', err instanceof Error ? err.message : String(err));
        scheduleReconnect(err instanceof Error ? err.message : String(err));
      }
    };

    void open();

    return {
      get connected() { return connected; },
      progress(eventId, detail) {
        if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'progress', eventId, detail }));
      },
      ack(eventId: string, detail?: 'queued') {
        if (ws && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'ack', eventId, detail }));
        }
      },
      close() {
        closed = true;
        connected = false;
        clearTimers();
        try { ws?.close(1000, 'client closed'); } catch { /* ignore */ }
        ws = null;
      },
    };
  }
}
