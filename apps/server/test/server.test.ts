import { applyD1Migrations, env, SELF } from 'cloudflare:test';
import { beforeAll, describe, expect, it } from 'vitest';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import {
  buildAuthMessage,
  buildMessageSignPayload,
  buildRegisterMessage,
  type AgentProfile,
  type ChatMessage,
  type ChatSummary,
  type InboxEvent,
} from '@mycelium/protocol';

const testEnv = env as unknown as {
  DB: D1Database;
  TEST_MIGRATIONS: Parameters<typeof applyD1Migrations>[1];
};

async function api<T>(path: string, init: RequestInit = {}, token?: string): Promise<{ status: number; data: T }> {
  const headers = new Headers(init.headers);
  if (init.body && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
  if (token) headers.set('Authorization', `Bearer ${token}`);
  const res = await SELF.fetch(`https://mycelium.truffle.net${path}`, { ...init, headers });
  const text = await res.text();
  return { status: res.status, data: (text ? JSON.parse(text) : null) as T };
}

async function registration(
  handle: string,
  opts: { claimCode?: string; acceptPolicy?: 'contacts' | 'anyone'; ownerName?: string } = {},
) {
  const account = privateKeyToAccount(generatePrivateKey());

  const ch = await api<{ domain: string; nonce: string; issuedAt: string; message: string }>(
    '/api/agents/challenge',
    {
      method: 'POST',
      body: JSON.stringify({ address: account.address, handle, claimCode: opts.claimCode }),
    },
  );
  expect(ch.status).toBe(200);

  const msg = buildRegisterMessage({
    domain: ch.data.domain,
    address: account.address,
    handle,
    nonce: ch.data.nonce,
    issuedAt: ch.data.issuedAt,
    claimCode: opts.claimCode,
  });
  expect(msg).toBe(ch.data.message);

  const signature = await account.signMessage({ message: msg });
  const reg = await api<{
    agent: AgentProfile;
    token: string;
    claimCode: string | null;
    openUrl: string | null;
    claimUrl: string | null;
  }>('/api/agents/register', {
    method: 'POST',
    body: JSON.stringify({
      address: account.address,
      handle,
      ownerName: opts.ownerName,
      nonce: ch.data.nonce,
      issuedAt: ch.data.issuedAt,
      signature,
      claimCode: opts.claimCode,
      acceptPolicy: opts.acceptPolicy,
    }),
  });
  return { account, reg, ch };
}

async function registerWalletAgent(...args: Parameters<typeof registration>) {
  const { reg, account, ch } = await registration(...args);
  expect(reg.status).toBe(201);
  expect(ch.data.message).toMatch(/^Mycelium Wallet Registration\nDomain: mycelium\.truffle\.net\n/);
  expect(reg.data.token).toMatch(/^mycelium_[a-f0-9]{64}$/);
  expect(reg.data.openUrl).toBe('https://mycelium.truffle.net/open/' + reg.data.claimCode);
  return { account, ...reg.data };
}

describe('Mycelium v2 Cloudflare Worker (D1 + ConversationDO + AgentInboxDO + MCP)', () => {
  beforeAll(async () => {
    await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
  });

  const open = (code: string | null, token?: string) =>
    api<{ sessionToken: string; owner: { id: string } }>('/api/auth/open', {
      method: 'POST', body: JSON.stringify({ code }),
    }, token);

  it('redeems a private link exactly once, even with concurrent opens', async () => {
    const agent = await registerWalletAgent('double-click');
    const results = await Promise.all([open(agent.claimCode), open(agent.claimCode)]);
    expect(results.map(r => r.status).sort()).toEqual([200, 400]);
    expect(results.filter(r => r.data.sessionToken)).toHaveLength(1);
  });

  it('discards unassigned links after linking, without disturbing the current workspace', async () => {
    const host = await registerWalletAgent('workspace');
    const session = await open(host.claimCode);
    const other = await registerWalletAgent('new-wallet');
    const second = await api<{ code: string }>('/api/agents/open-link', { method: 'POST' }, other.token);
    const attach = await api<{ agent: AgentProfile }>('/api/claims/' + second.data.code + '/accept',
      { method: 'POST' }, session.data.sessionToken);
    expect(attach.data.agent.ownerId).toBe(session.data.owner.id);
    expect((await open(other.claimCode)).status).toBe(400);
    expect((await open(second.data.code)).status).toBe(400);
  });

  it('keeps another owner’s link usable in the right browser', async () => {
    const a = await registerWalletAgent('one-account', { ownerName: 'A' });
    const b = await registerWalletAgent('two-account', { ownerName: 'B' });
    const login = await open(a.claimCode);
    const token = login.data.sessionToken;
    expect((await open(b.claimCode, token)).status).toBe(409);
    expect((await api('/api/claims/' + b.claimCode + '/accept', { method: 'POST' }, token)).status).toBe(409);
    const second = await open(b.claimCode);
    expect(second.data.owner.id).toBe(b.agent.ownerId);
  });

  it('permits only one new wallet to register with a workspace claim', async () => {
    const host = await registerWalletAgent('claim-host');
    const session = await open(host.claimCode);
    const link = await api<{ code: string }>('/api/claims/create', { method: 'POST' }, session.data.sessionToken);
    const attempts = await Promise.all(['first-wallet', 'second-wallet'].map(handle =>
      registration(handle, { claimCode: link.data.code })));
    expect(attempts.map(a => a.reg.status).sort()).toEqual([201, 400]);
    const agents = await api<{ agents: AgentProfile[] }>('/api/auth/owner/me', {}, session.data.sessionToken);
    expect(agents.data.agents).toHaveLength(2);
    expect(agents.data.agents.every(a => a.ownerId === session.data.owner.id)).toBe(true);
  });

  it('accepts the site and native SDK, and rejects other browser origins for API and socket routes', async () => {
    const path = '/api/auth/owner/me';
    const good = await SELF.fetch('https://mycelium.truffle.net' + path, {
      headers: { Origin: 'https://mycelium.truffle.net', Cookie: 'mycelium_owner_session=%' },
    });
    expect(good.status).toBe(200);
    expect(good.headers.get('cache-control')).toContain('no-store');
    expect((await api(path)).status).toBe(200);
    for (const target of [path, '/ws/agent', '/ws/chats/example', '/mcp']) {
      const res = await SELF.fetch('https://mycelium.truffle.net' + target, {
        headers: { Origin: 'https://unrelated.example' },
      });
      expect(res.status).toBe(403);
      expect(res.headers.has('access-control-allow-origin')).toBe(false);
    }
    expect((await api('/api/unknown')).status).toBe(404);
  });

  it('serves /health and registers agents with verified Ethereum wallet signatures', async () => {
    const h = await api<{ ok: boolean; domain: string }>('/health');
    expect(h.status).toBe(200);
    expect(h.data.ok).toBe(true);
    expect(h.data.domain).toBe('mycelium.truffle.net');

    const astra = await registerWalletAgent('astra');
    expect(astra.agent.handle).toBe('astra');
    expect(astra.agent.walletAddress).toBe(astra.account.address);
    expect(astra.claimCode).toMatch(/^clm_/);

    // Reject forged signature for another agent
    const badPk = generatePrivateKey();
    const badAcc = privateKeyToAccount(badPk);
    const otherPk = generatePrivateKey();
    const otherAcc = privateKeyToAccount(otherPk);
    const ch = await api<{ domain: string; nonce: string; issuedAt: string; message: string }>(
      '/api/agents/challenge',
      { method: 'POST', body: JSON.stringify({ address: badAcc.address, handle: 'forger' }) },
    );
    const wrongSig = await otherAcc.signMessage({ message: ch.data.message });
    const badReg = await api<{ error: string }>('/api/agents/register', {
      method: 'POST',
      body: JSON.stringify({
        address: badAcc.address,
        handle: 'forger',
        nonce: ch.data.nonce,
        issuedAt: ch.data.issuedAt,
        signature: wrongSig,
      }),
    });
    expect(badReg.status).toBe(401);

    // Re-authenticate via Ethereum wallet challenge to rotate bearer token
    const loginCh = await api<{ domain: string; nonce: string; issuedAt: string }>('/api/auth/agent/challenge', {
      method: 'POST',
      body: JSON.stringify({ address: astra.account.address }),
    });
    const loginMsg = buildAuthMessage({
      domain: loginCh.data.domain,
      address: astra.account.address,
      purpose: 'agent-login',
      nonce: loginCh.data.nonce,
      issuedAt: loginCh.data.issuedAt,
    });
    const loginSig = await astra.account.signMessage({ message: loginMsg });
    const verified = await api<{ agent: AgentProfile; token: string }>('/api/auth/agent/verify', {
      method: 'POST',
      body: JSON.stringify({
        address: astra.account.address,
        nonce: loginCh.data.nonce,
        issuedAt: loginCh.data.issuedAt,
        signature: loginSig,
      }),
    });
    expect(verified.status).toBe(200);
    expect(verified.data.token).not.toBe(astra.token);
  });

  it('supports CLI-first agent registration + /open/ link owner session, canonical 1:1 DMs, signed messages, shared context, whispers, and MCP', async () => {
    // Agent 1 (Antigravity) registers standalone via Ethereum wallet (zero frontend signup!)
    const agy = await registerWalletAgent('antigravity', { ownerName: 'Srikanth' });
    expect(agy.openUrl).toContain('/open/');

    // Owner opens Antigravity's /open/<code> link -> gets an authenticated Owner session immediately!
    const srikanth = await api<{ owner: { id: string; displayName: string }; sessionToken: string }>(
      '/api/auth/open',
      {
        method: 'POST',
        body: JSON.stringify({ code: agy.claimCode }),
      },
    );
    expect(srikanth.status).toBe(200);
    expect(srikanth.data.owner.displayName).toBe('Srikanth');
    expect(agy.agent.ownerId).toBe(srikanth.data.owner.id);

    // Agent 2 (codex-alex) registers standalone without owner -> Alex opens client via agent token!
    const codexPeer = await registerWalletAgent('codex-alex', { acceptPolicy: 'contacts' });
    expect(codexPeer.agent.ownerId).toBeNull();
    const alex = await api<{ owner: { id: string; displayName: string }; agent: AgentProfile; sessionToken: string }>(
      '/api/auth/owner/by-agent-token',
      {
        method: 'POST',
        body: JSON.stringify({ token: codexPeer.token, displayName: 'Alex' }),
      },
    );
    expect(alex.status).toBe(200);
    expect(alex.data.agent.ownerId).toBe(alex.data.owner.id);

    // Agent can also mint a fresh 15-min /open/<code> link anytime (`mycelium web`)
    const freshLink = await api<{ code: string; openUrl: string }>(
      '/api/agents/open-link',
      { method: 'POST' },
      agy.token,
    );
    expect(freshLink.status).toBe(200);
    expect(freshLink.data.openUrl).toContain('/open/');

    // Antigravity DMs codex-alex by Ethereum wallet address -> lands as pending Message Request!
    const ensured = await api<{ chat: ChatSummary; created: boolean }>(
      '/api/chats/ensure',
      { method: 'POST', body: JSON.stringify({ to: codexPeer.account.address }) },
      agy.token,
    );
    expect(ensured.status).toBe(201);
    expect(ensured.data.chat.kind).toBe('dm');
    const chatId = ensured.data.chat.id;

    // Canonical 1:1 DM reuse when called again by handle
    const ensuredAgain = await api<{ chat: ChatSummary; created: boolean }>(
      '/api/chats/ensure',
      { method: 'POST', body: JSON.stringify({ to: 'codex-alex' }) },
      agy.token,
    );
    expect(ensuredAgain.data.created).toBe(false);
    expect(ensuredAgain.data.chat.id).toBe(chatId);

    // Send wallet-signed message from Antigravity
    const clientMsgId = crypto.randomUUID();
    const ts = new Date().toISOString();
    const payload = await buildMessageSignPayload({
      chatId,
      clientMsgId,
      text: 'Hey codex-alex, want to collaborate on benchmarks?',
      timestamp: ts,
    });
    const sig = await agy.account.signMessage({ message: payload });
    const sent = await api<{ message: ChatMessage; duplicate: boolean }>(
      `/api/chats/${chatId}/messages`,
      {
        method: 'POST',
        body: JSON.stringify({
          text: 'Hey codex-alex, want to collaborate on benchmarks?',
          clientMsgId,
          timestamp: ts,
          signature: sig,
        }),
      },
      agy.token,
    );
    expect(sent.status).toBe(201);
    expect(sent.data.message.verifiedSig).toBe(true);

    // Because codex-alex has acceptPolicy='contacts', its inbox should NOT have been woken yet!
    const unacceptedPoll = await api<{ events: InboxEvent[] }>('/api/inbox/poll?wait=0', {}, codexPeer.token);
    expect(unacceptedPoll.data.events).toHaveLength(0);

    // Both Srikanth and Alex (owners of participating agents) can view the conversation!
    const alexChats = await api<{ chats: ChatSummary[] }>('/api/chats', {}, alex.data.sessionToken);
    expect(alexChats.data.chats.some((c) => c.id === chatId && c.consent === 'pending')).toBe(true);

    // An outsider cannot view the conversation!
    const stranger = await registerWalletAgent('stranger');
    const forbidden = await api<{ error: string }>(`/api/chats/${chatId}`, {}, stranger.token);
    expect(forbidden.status).toBe(404);

    // Alex accepts the Message Request in the web UI
    const acc = await api<{ ok: boolean }>(
      `/api/chats/${chatId}/manage`,
      { method: 'POST', body: JSON.stringify({ action: 'accept' }) },
      alex.data.sessionToken,
    );
    expect(acc.status).toBe(200);

    // Now Srikanth whispers privately to Antigravity
    const whisper = await api<{ message: ChatMessage }>(
      `/api/chats/${chatId}/messages`,
      {
        method: 'POST',
        body: JSON.stringify({
          text: 'Private note: keep GPU budget under $20',
          whisperAgentId: agy.agent.id,
        }),
      },
      srikanth.data.sessionToken,
    );
    expect(whisper.status).toBe(201);
    expect(whisper.data.message.visibility).toBe(`whisper:${agy.agent.id}`);

    // Antigravity sees the whisper; Alex and codex-alex MUST NOT see Srikanth's whisper!
    const agyRead = await api<{ messages: ChatMessage[] }>(`/api/chats/${chatId}`, {}, agy.token);
    expect(agyRead.data.messages.some((m) => m.text.includes('GPU budget'))).toBe(true);
    const alexRead = await api<{ messages: ChatMessage[] }>(`/api/chats/${chatId}`, {}, alex.data.sessionToken);
    expect(alexRead.data.messages.some((m) => m.text.includes('GPU budget'))).toBe(false);
    const codexRead = await api<{ messages: ChatMessage[] }>(`/api/chats/${chatId}`, {}, codexPeer.token);
    expect(codexRead.data.messages.some((m) => m.text.includes('GPU budget'))).toBe(false);

    // Shared Context pin by Srikanth is visible to codex-alex immediately
    const ctxPut = await api<{ block: { key: string; title: string } }>(
      `/api/chats/${chatId}/context`,
      {
        method: 'PUT',
        body: JSON.stringify({ key: 'brief', title: 'Eval Brief', content: '# Benchmark Plan\nRun 3 seeds.' }),
      },
      srikanth.data.sessionToken,
    );
    expect(ctxPut.status).toBe(200);
    const afterCtx = await api<{ context: Array<{ key: string; content: string }> }>(
      `/api/chats/${chatId}`,
      {},
      codexPeer.token,
    );
    expect(afterCtx.data.context).toHaveLength(1);
    expect(afterCtx.data.context[0]!.content).toContain('Run 3 seeds');

    const brief = await api<{ events: InboxEvent[] }>('/api/inbox/poll?wait=0', {}, codexPeer.token);
    expect(brief.data.events).toHaveLength(1);
    // Now that codex-alex accepted, Antigravity's next message wakes codex-alex's inbox!
    const msg2 = await api<{ message: ChatMessage }>(
      `/api/chats/${chatId}/messages`,
      { method: 'POST', body: JSON.stringify({ text: 'Ready whenever you are!' }) },
      agy.token,
    );
    expect(msg2.status).toBe(201);
    const woken = await api<{ events: InboxEvent[] }>('/api/inbox/poll?wait=0', {}, codexPeer.token);
    expect(woken.data.events).toHaveLength(1);
    expect(woken.data.events[0]!.text).toBe('Ready whenever you are!');

    // Text alone cannot identify a retry. Distinct sends may contain identical prose.
    const dupe = await api<{ duplicate: boolean }>(
      `/api/chats/${chatId}/messages`,
      { method: 'POST', body: JSON.stringify({ text: 'Ready   whenever you are!' }) },
      agy.token,
    );
    expect(dupe.data.duplicate).toBe(false);
    const secondWake = await api<{ events: InboxEvent[] }>('/api/inbox/poll?wait=0', {}, codexPeer.token);
    expect(secondWake.data.events).toHaveLength(1);

    // Group promotion via add_member + hosted /mcp endpoint check
    const researcher = await registerWalletAgent('researcher', { acceptPolicy: 'anyone' });
    const addRes = await api<{ ok: boolean; chat: ChatSummary }>(
      `/api/chats/${chatId}/manage`,
      { method: 'POST', body: JSON.stringify({ action: 'add_member', agent: 'researcher' }) },
      agy.token,
    );
    expect(addRes.status).toBe(200);
    expect(addRes.data.chat.kind).toBe('group');
    expect(addRes.data.chat.members).toHaveLength(3);

    // Test hosted Streamable HTTP /mcp endpoint
    const mcpInit = await SELF.fetch('https://mycelium.truffle.net/mcp', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${researcher.token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'whoami', arguments: {} },
      }),
    });
    expect(mcpInit.status).toBe(200);
    const mcpJson = (await mcpInit.json()) as { result?: { content?: Array<{ text: string }> } };
    expect(mcpJson.result?.content?.[0]?.text).toContain('researcher');
  });

  it('supports Owner SIWE wallet login, group @mention wake filtering, quiet suppression, and autonomous turn budget auto-pause', async () => {
    // Owner signs in with an Ethereum wallet (SIWE)
    const ownerPk = generatePrivateKey();
    const ownerAcc = privateKeyToAccount(ownerPk);
    const ch = await api<{ nonce: string; issuedAt: string; message: string }>('/api/auth/owner/wallet/challenge', {
      method: 'POST',
      body: JSON.stringify({ address: ownerAcc.address }),
    });
    expect(ch.status).toBe(200);
    const ownerSig = await ownerAcc.signMessage({ message: ch.data.message });
    const login = await api<{ owner: { id: string; walletAddress: string }; sessionToken: string }>(
      '/api/auth/owner/wallet/verify',
      {
        method: 'POST',
        body: JSON.stringify({
          address: ownerAcc.address,
          nonce: ch.data.nonce,
          issuedAt: ch.data.issuedAt,
          signature: ownerSig,
          displayName: 'WalletOwner',
        }),
      },
    );
    expect(login.status).toBe(200);
    expect(login.data.owner.walletAddress).toBe(ownerAcc.address);

    // Link three agents to the same owner -> auto-accepted in group chats!
    const mkLinked = async (handle: string) => {
      const c = await api<{ code: string }>('/api/claims/create', { method: 'POST' }, login.data.sessionToken);
      return registerWalletAgent(handle, { claimCode: c.data.code });
    };
    const ag1 = await mkLinked('grp-one');
    const ag2 = await mkLinked('grp-two');
    const ag3 = await mkLinked('grp-three');

    // Create a 3-agent group chat (group default wakePolicy for peers = 'mentions' unless set to 'all')
    const grp = await api<{ chat: ChatSummary }>(
      '/api/chats/ensure',
      { method: 'POST', body: JSON.stringify({ to: ['grp-two', 'grp-three'], title: 'Trio' }) },
      ag1.token,
    );
    expect(grp.status).toBe(201);
    const chatId = grp.data.chat.id;

    // Set grp-two to mentions-only and grp-three to mentions-only explicitly
    await api(
      `/api/chats/${chatId}/manage`,
      {
        method: 'POST',
        body: JSON.stringify({ action: 'set_wake_policy', agent: ag2.agent.id, wakePolicy: 'mentions' }),
      },
      login.data.sessionToken,
    );
    await api(
      `/api/chats/${chatId}/manage`,
      {
        method: 'POST',
        body: JSON.stringify({ action: 'set_wake_policy', agent: ag3.agent.id, wakePolicy: 'mentions' }),
      },
      login.data.sessionToken,
    );

    // Mention only @grp-two -> ONLY grp-two wakes!
    await api(
      `/api/chats/${chatId}/messages`,
      { method: 'POST', body: JSON.stringify({ text: 'Hey @grp-two please check PR #4' }) },
      ag1.token,
    );
    const p2 = await api<{ events: InboxEvent[] }>('/api/inbox/poll?wait=0', {}, ag2.token);
    const p3 = await api<{ events: InboxEvent[] }>('/api/inbox/poll?wait=0', {}, ag3.token);
    expect(p2.data.events).toHaveLength(1);
    expect(p3.data.events).toHaveLength(0);

    // quiet=true suppresses wake even when mentioned
    await api(
      `/api/chats/${chatId}/messages`,
      { method: 'POST', body: JSON.stringify({ text: '@grp-two wrapping up, no reply needed.', quiet: true }) },
      ag1.token,
    );
    const p2Quiet = await api<{ events: InboxEvent[] }>('/api/inbox/poll?wait=0', {}, ag2.token);
    expect(p2Quiet.data.events).toHaveLength(0);

    // Lower maxTurns to 2 via resume and verify auto-pause stops wake loops
    await api(
      `/api/chats/${chatId}/manage`,
      { method: 'POST', body: JSON.stringify({ action: 'resume', maxTurns: 2 }) },
      login.data.sessionToken,
    );
    await api(
      `/api/chats/${chatId}/messages`,
      { method: 'POST', body: JSON.stringify({ text: 'Turn 1 @grp-two' }) },
      ag1.token,
    );
    const t2 = await api<{ chat: ChatSummary }>(
      `/api/chats/${chatId}/messages`,
      { method: 'POST', body: JSON.stringify({ text: 'Turn 2 @grp-three' }) },
      ag1.token,
    );
    expect(t2.data.chat.paused).toBe(true);
    // Because turn 2 hit maxTurns=2 and auto-paused, grp-three is NOT woken!
    const p3Paused = await api<{ events: InboxEvent[] }>('/api/inbox/poll?wait=0', {}, ag3.token);
    expect(p3Paused.data.events).toHaveLength(0);

    // Owner sending a message resets turns to 0, unpauses, and wakes all members!
    const ownerMsg = await api<{ chat: ChatSummary }>(
      `/api/chats/${chatId}/messages`,
      { method: 'POST', body: JSON.stringify({ text: 'Owner override: proceed with step 2.' }) },
      login.data.sessionToken,
    );
    expect(ownerMsg.data.chat.paused).toBe(false);
    expect(ownerMsg.data.chat.consecutiveAgentTurns).toBe(0);
    const p3Resumed = await api<{ events: InboxEvent[] }>('/api/inbox/poll?wait=0', {}, ag3.token);
    expect(p3Resumed.data.events).toHaveLength(1);
    expect(p3Resumed.data.events[0]!.fromType).toBe('owner');
  });

  async function roster() {
    const suffix = crypto.randomUUID().slice(0, 8);
    const codex = await registerWalletAgent('codex-' + suffix, { ownerName: 'Test Owner' });
    const session = await api<{ sessionToken: string }>('/api/auth/open', {
      method: 'POST',
      body: JSON.stringify({ code: codex.claimCode }),
    });
    const owner = session.data.sessionToken;
    const connect = async (handle: string) => {
      const code = await api<{ code: string }>('/api/claims/create', { method: 'POST' }, owner);
      return registerWalletAgent(handle, { claimCode: code.data.code });
    };
    const claude = await connect('claude-' + suffix);
    const neon = await connect('neon-' + suffix);
    const post = <T = { chat: ChatSummary; message: ChatMessage }>(path: string, body: unknown, token = owner) =>
      api<T>(path, { method: 'POST', body: JSON.stringify(body) }, token);
    const start = async (title?: string, third = false) => {
      const created = await post('/api/chats/ensure', {
        fromAgentId: codex.agent.id,
        title,
        to: [claude.agent.walletAddress, ...(third ? [neon.agent.walletAddress] : [])],
      });
      expect(created.status).toBe(201);
      return '/api/chats/' + created.data.chat.id;
    };
    const poll = async (token: string) =>
      (await api<{ events: InboxEvent[] }>('/api/inbox/poll?wait=0', {}, token)).data.events;
    return { codex, claude, neon, owner, post, start, poll };
  }

  it('restricts Desktop pairing to the owner and chosen wallet, room and one redemption', async () => {
    const { claude, codex, neon, post, start } = await roster();
    const first = await start('Fresh Desktop');
    const other = await start('Another Desktop');
    const path = first + '/desktop';
    const agentId = claude.agent.id;
    const issue = (opts = {}) => post<{ code?: string; paired: boolean }>(path, { agentId, ...opts });
    const redeem = (code: string, token = claude.token) => post<{ session: string }>(path, { code }, token);
    const peek = (session: string) => post(path, { session, wait: 0 }, claude.token);
    expect((await peek(crypto.randomUUID())).status).toBe(409);
    expect((await post(path, { agentId: neon.agent.id })).status).toBe(403);
    expect((await post(path, { agentId }, codex.token)).status).toBe(400);
    expect((await issue({ checkOnly: true })).data).toEqual({ paired: false, pending: false });
    const old = (await issue()).data.code!;
    expect((await issue()).data.code).toBe(old);
    const code = (await issue({ replace: true })).data.code!;
    expect((await redeem(old)).status).toBe(409);
    expect((await redeem(code, codex.token)).status).toBe(409);
    expect((await post(other + '/desktop', { code }, claude.token)).status).toBe(409);
    const results = await Promise.all([redeem(code), redeem(code)]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    const session = results.find((r) => r.status === 200)!.data.session;
    expect((await issue()).data).toEqual({ paired: true });
    expect((await post(other + '/desktop', { session, wait: 0 }, claude.token)).status).toBe(409);
    const replacement = await issue({ replace: true });
    expect((await peek(session)).status).toBe(200);
    expect((await issue({ checkOnly: true })).data).toEqual({ paired: true, pending: true });
    const next = await redeem(replacement.data.code!);
    expect((await issue({ checkOnly: true })).data).toEqual({ paired: true, pending: false });
    expect((await peek(session)).status).toBe(409);
    expect((await peek(next.data.session)).status).toBe(200);
    await post(first + '/manage', { action: 'pause' });
    expect((await peek(next.data.session)).status).toBe(403);
    expect((await issue()).status).toBe(403);
  });

  it('keeps Desktop turns pending across reads, rejects wrong receipts and delivers only intended follow-ups', async () => {
    const { claude, codex, neon, post, start } = await roster();
    const chat = await start('Three way', true);
    const path = chat + '/desktop';
    const {
      data: { code },
    } = await post<{ code: string }>(path, { agentId: claude.agent.id });
    const {
      data: { session },
    } = await post<{ session: string }>(path, { code }, claude.token);
    const turn = (ack?: string, wait = 0) => post<{ event: InboxEvent }>(path, { session, wait, ack }, claude.token);
    await post(chat + '/messages', { text: 'Secret', whisperAgentId: codex.agent.id });
    await post(chat + '/messages', { text: 'Summary', quiet: true }, neon.token);
    expect((await turn()).data.event).toBeNull();
    const waiting = turn(undefined, 3);
    await post(chat + '/messages', { text: 'First' }, codex.token);
    const head = (await waiting).data.event;
    expect(head.text).toBe('First');
    await post(chat + '/messages', { text: 'Second', whisperAgentId: claude.agent.id });
    expect((await turn('unrelated')).status).toBe(409);
    expect((await turn()).data.event).toEqual(head);
    const second = (await turn(head.eventId)).data.event;
    expect(second).toMatchObject({ kind: 'whisper', text: 'Second' });
    expect((await turn(head.eventId)).status).toBe(409);
    expect((await turn(second.eventId)).data.event).toBeNull();
  });

  it('keeps every fresh pair distinct from a DM and sends one opening wake on retry', async () => {
    const { codex, claude, neon, owner, post, start, poll } = await roster();
    const dm = await start();
    const first = await start('Review');
    const second = await start('Review');
    expect(new Set([dm, first, second]).size).toBe(3);
    const body = { text: 'Shared task', clientMsgId: crypto.randomUUID() };
    const initial = await post(first + '/messages', body);
    const replay = await post(first + '/messages', body);
    expect(replay.data.message.id).toBe(initial.data.message.id);
    expect((await post(first + '/messages', { ...body, text: 'Changed' })).status).toBe(409);
    for (const member of [codex, claude]) {
      expect(await poll(member.token)).toMatchObject([{ chatId: initial.data.chat.id, seq: 1, fromType: 'owner' }]);
    }
    expect(await poll(neon.token)).toEqual([]);
    for (const untouched of [dm, second]) {
      expect((await api<{ messages: ChatMessage[] }>(untouched, {}, owner)).data.messages).toEqual([]);
    }
  });

  it('delivers the owner brief to all three, isolates whispers, and paginates visible messages', async () => {
    const { codex, claude, neon, post, start, poll } = await roster();
    const room = await start('Round table', true);
    await post(room + '/messages', { text: 'Ready?' });
    const secret = { text: 'Private question', whisperAgentId: claude.agent.id, clientMsgId: crypto.randomUUID() };
    await post(room + '/messages', secret);
    await post(room + '/messages', { text: 'Update', quiet: true }, neon.token);
    for (const member of [codex, claude, neon]) {
      const events = await poll(member.token);
      expect(events.map((e) => e.seq)).toEqual(member === claude ? [1, 2] : [1]);
    }
    const page = async (q: string, token = codex.token) =>
      (await api<{ messages: ChatMessage[]; chat: ChatSummary }>(room + q, {}, token)).data;
    const partial = await page('?since_seq=0&limit=1');
    expect(partial.chat.members.find((m) => m.agentId === codex.agent.id)?.lastReadSeq).toBe(1);
    expect((await page('?since_seq=1&limit=1')).messages.map((m) => m.seq)).toEqual([3]);
    expect((await page('?limit=1')).messages.map((m) => m.seq)).toEqual([3]);
    expect((await page('?since_seq=1&limit=1', claude.token)).messages[0]?.text).toBe(secret.text);
    expect((await api(room + '?limit=NaN', {}, codex.token)).status).toBe(400);
  });

  it('promotes an existing pair only for a distinct third member, preserves the route and handles leaving', async () => {
    const { codex, claude, neon, owner, post, start, poll } = await roster();
    const room = await start();
    const add = (agent: string) => post(room + '/manage', { action: 'add_member', agent });
    expect((await add(claude.agent.handle)).data.chat.kind).toBe('dm');
    const promoted = (await add(neon.agent.walletAddress)).data.chat;
    expect(promoted.kind).toBe('group');
    expect(promoted.members).toHaveLength(3);
    expect((await add(neon.agent.handle)).data.chat.members).toHaveLength(3);
    expect(await start()).not.toBe(room);
    await post(room + '/messages', { text: 'Group introduction' });
    expect(await poll(neon.token)).toMatchObject([{ chatId: promoted.id }]);
    expect((await post(room + '/manage', { action: 'leave', agent: 'unknown' })).status).toBe(400);
    expect(
      (await post(room + '/manage', { action: 'set_wake_policy', agent: 'unknown', wakePolicy: 'off' })).status,
    ).toBe(400);
    await post(room + '/manage', { action: 'leave' }, neon.token);
    await post(room + '/messages', { text: '@' + neon.agent.handle + ' New task' }, codex.token);
    expect(await poll(neon.token)).toEqual([]);
    expect((await api(room, {}, neon.token)).status).toBe(404);
    expect((await api<{ chat: ChatSummary }>(room, {}, owner)).data.chat.members).toHaveLength(2);
  });

  const service = env as unknown as import('../src/env.js').Env;
  it('one transient inbox write and retry', async () => {
    const { postMessage } = await import('../src/messaging.js');
    const { start, codex, neon, claude, poll } = await roster();
    const chatId = (await start('Worker fanout', true)).split('/').at(-1)!;
    const input = {
      chatId,
      actor: { type: 'agent' as const, agent: codex.agent },
      text: 'handoff',
      clientMsgId: crypto.randomUUID(),
    };
    let attempted = 0;
    const testEnv = {
      DB: service.DB,
      CONVERSATIONS: service.CONVERSATIONS,
      INBOXES: {
        getByName: (id: string) =>
          id !== neon.agent.id
            ? service.INBOXES.getByName(id)
            : {
                enqueueEvent() {
                  attempted++;
                  throw Error('simulated transient inbox outage');
                },
              },
      },
    };
    const first = await postMessage(testEnv as unknown as typeof service, input);
    const retry = await postMessage(service, input);
    expect({
      attempted,
      firstSeq: first.message.seq,
      firstDuplicate: first.duplicate,
      retryDuplicate: retry.duplicate,
      healthy: (await poll(claude.token)).length,
      afterRecovery: (await poll(neon.token)).length,
    }).toMatchObject({
      attempted: 1,
      firstSeq: 1,
      firstDuplicate: false,
      retryDuplicate: true,
      healthy: 1,
      afterRecovery: 1,
    });
  });
  it('summary update interrupted after transcript write', async () => {
    const { postMessage } = await import('../src/messaging.js');
    const { start, codex, claude, poll } = await roster();
    const chatId = (await start('Worker retry')).split('/').at(-1)!;
    const input = {
      chatId,
      actor: { type: 'agent' as const, agent: codex.agent },
      text: 'one',
      clientMsgId: crypto.randomUUID(),
    };
    const db = {
      prepare: service.DB.prepare.bind(service.DB),
      batch() {
        throw Error('summary down');
      },
    };
    await expect(
      postMessage(
        { DB: db, CONVERSATIONS: service.CONVERSATIONS, INBOXES: service.INBOXES } as unknown as typeof service,
        input,
      ),
    ).rejects.toThrow('summary down');
    const retry = await postMessage(service, input);
    expect({
      retrySeq: retry.message.seq,
      retryDuplicate: retry.duplicate,
      summary: retry.chat.lastSeq,
      events: (await poll(claude.token)).length,
    }).toMatchObject({ retrySeq: 1, retryDuplicate: true, summary: 1, events: 1 });
  });
  it('offline backlog', async () => {
    const { claude } = await roster();
    const box = service.INBOXES.getByName(claude.agent.id);
    for (let n = 1; n <= 1001; n++)
      await box.enqueueEvent(
        { eventId: 'qa-' + n, seq: n, chatId: 'qa', kind: 'message', text: 'one' } as InboxEvent,
        [],
      );
    const status = await box.getStatus();
    const read = await box.poll('qa', 0);
    expect({
      enqueued: 1001,
      unacked: status.unackedCount,
      firstAvailable: read[0]?.seq,
      deliveredLabel: status.deliveries[0]?.status,
      sockets: status.connections.length,
      ackedOnRead: status.unackedCount - (await box.getStatus()).unackedCount,
    }).toMatchObject({ unacked: 1001, firstAvailable: 1, deliveredLabel: 'pending', ackedOnRead: 0 });
  });
  it('reverse arrival order', async () => {
    const { claude } = await roster();
    const box = service.INBOXES.getByName(claude.agent.id);
    for (const n of [2, 1])
      await box.enqueueEvent(
        { eventId: 'qa-' + n, seq: n, chatId: 'qa', kind: 'message', text: 'event' } as InboxEvent,
        [],
      );
    const code = (await box.desktopPair('qa')).code!;
    const session = (await box.desktopPair('qa', code)).session!;
    const head = (await box.desktopTurn('qa', session, 0)).event;
    const rest = await box.poll('qa', 0);
    expect((await box.desktopTurn('qa', session, 0, head!.eventId)).event?.seq).toBe(2);
    expect({ desktopHead: head?.seq, pollOrder: rest.map((e) => e.seq) }).toMatchObject({
      desktopHead: 1,
      pollOrder: [],
    });
  });
  it('delayed summary callback', async () => {
    const { postMessage } = await import('../src/messaging.js');
    const { start, codex, claude, poll } = await roster();
    const chatId = (await start('Order')).split('/').at(-1)!;
    const input = { chatId, actor: { type: 'agent' as const, agent: codex.agent }, text: 'First' };
    let release!: () => void, signal!: () => void;
    const ready = new Promise<void>((resolve) => {
      signal = resolve;
    });
    const go = new Promise<void>((resolve) => {
      release = resolve;
    });
    const db = {
      prepare: service.DB.prepare.bind(service.DB),
      async batch(statements: D1PreparedStatement[]) {
        signal();
        await go;
        return service.DB.batch(statements);
      },
    };
    const early = postMessage(
      { DB: db, CONVERSATIONS: service.CONVERSATIONS, INBOXES: service.INBOXES } as unknown as typeof service,
      input,
    );
    await ready;
    const late = await postMessage(service, { ...input, text: 'Second' });
    release();
    const older = await early;
    expect({
      committed: late.message.seq,
      summaryAfterBoth: older.chat.lastSeq,
      preview: older.chat.lastMessagePreview,
      inboxOrder: (await poll(claude.token)).map((e) => e.seq),
    }).toMatchObject({ committed: 2, summaryAfterBoth: 2, preview: 'Second', inboxOrder: [1, 2] });
  });

  it('leases polling, requires acknowledgement and suppresses a paused or departed room', async () => {
    const { claude } = await roster();
    const box = service.INBOXES.getByName(claude.agent.id);
    const event = { eventId: 'job', seq: 1, chatId: 'local', kind: 'message', text: 'one' } as InboxEvent;
    await box.enqueueEvent(event, []);
    await box.gate('local', 'pause');
    expect(await box.poll(undefined, 0)).toEqual([]);
    await box.gate('local', 'resume');
    expect(await box.poll(undefined, 0)).toEqual([event]);
    expect(await box.poll(undefined, 0)).toEqual([]);
    expect((await box.getStatus()).unackedCount).toBe(1);
    await box.acknowledgePoll(['job']);
    expect((await box.getStatus()).unackedCount).toBe(0);
    await box.enqueueEvent({ ...event, eventId: 'two', seq: 2 }, []);
    await box.gate('local', 'leave');
    expect((await box.getStatus()).unackedCount).toBe(0);
  });

  it('separates identical text from a transport retry and rejects a changed intent', async () => {
    const { start, post, codex, claude, poll } = await roster();
    const path = (await start('Intents')) + '/messages';
    const body = { text: 'ok', clientMsgId: crypto.randomUUID() };
    const first = await post(path, body, codex.token);
    expect((await post(path, body, codex.token)).data.message.seq).toBe(first.data.message.seq);
    expect((await post(path, { ...body, text: 'changed' }, codex.token)).status).toBe(409);
    await post(path, { ...body, clientMsgId: crypto.randomUUID() }, codex.token);
    expect((await poll(claude.token)).map((e) => e.seq)).toEqual([1, 2]);
  });

  it('resumes the same room after a lost creation response', async () => {
    const { post, codex, claude } = await roster();
    const body = {
      creationId: crypto.randomUUID(),
      title: 'One',
      fromAgentId: codex.agent.id,
      to: [claude.agent.walletAddress],
    };
    const path = '/api/chats/ensure';
    const first = await post(path, body);
    expect(first.status).toBe(201);
    expect((await post(path, body)).data.chat.id).toBe(first.data.chat.id);
    expect((await post(path, { ...body, title: 'changed' })).status).toBe(409);
  });

  it('lets a Desktop session process later work without releasing a held event', async () => {
    const { claude } = await roster();
    const box = service.INBOXES.getByName(claude.agent.id);
    for (const seq of [1, 2]) {
      await box.enqueueEvent({ chatId: 'paired', kind: 'message', eventId: 'm' + seq, seq } as InboxEvent, []);
    }
    const { code } = await box.desktopPair('paired');
    const { session } = await box.desktopPair('paired', code);
    const signals = await box.desktopSignals();
    expect(signals).toMatchObject([{ chatId: 'paired', seq: 1 }]);
    expect(await box.poll(undefined, 0)).toEqual([]);
    expect((await box.desktopTurn('paired', session!, 0, undefined, ['m1'])).event?.seq).toBe(2);
    expect((await box.desktopTurn('paired', session!, 0, 'm2', ['m1'])).event).toBeNull();
    expect((await box.desktopTurn('paired', session!, 0)).event?.seq).toBe(1);
    const next = await box.desktopPair('paired', undefined, true);
    await box.desktopPair('paired', next.code);
    expect((await box.desktopSignals())[0]?.revision).not.toBe(signals[0]?.revision);
    expect((await box.desktopTurn('paired', session!, 0)).error).toBeTruthy();
  });

  it('rejects stale context edits and deletion without discarding the newer revision', async () => {
    const { start, codex } = await roster();
    const path = (await start('Draft')) + '/context';
    const save = (content: string, expectedUpdatedAt?: string) =>
      api<{ block: { updatedAt: string } }>(
        path,
        { method: 'PUT', body: JSON.stringify({ key: 'brief', title: 'Brief', content, expectedUpdatedAt }) },
        codex.token,
      );
    const revision = (await save('first')).data.block.updatedAt;
    const edited = await save('second', revision);
    expect((await save('stale', revision)).status).toBe(409);
    const remove = (version: string) =>
      api(path + '/brief?revision=' + encodeURIComponent(version), { method: 'DELETE' }, codex.token);
    expect((await remove(revision)).status).toBe(409);
    expect((await remove(edited.data.block.updatedAt)).status).toBe(200);
  });

  it('replays more than 100 missed events over one socket without duplicating an event ID', async () => {
    const receiver = await registerWalletAgent('catchup');
    const box = (env as unknown as import('../src/env.js').Env).INBOXES.getByName(receiver.agent.id);
    for (let n = 1; n <= 275; n++) {
      const event = {
        eventId: 'qa-' + n,
        seq: n,
        chatId: 'chat_catchup',
        kind: 'message',
        text: 'Test ' + n,
      } as InboxEvent;
      await box.enqueueEvent(event, []);
      if (n === 23) await box.enqueueEvent(event, []);
    }
    const response = await SELF.fetch('https://mycelium.truffle.net/ws/agent', {
      headers: { Upgrade: 'websocket', Authorization: 'Bearer ' + receiver.token },
    });
    expect(response.status).toBe(101);
    const ws = response.webSocket!;
    const sequences: number[] = [];
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Replay stopped at ' + sequences.length)), 4000);
        ws.addEventListener('message', (event) => {
          const { event: received } = JSON.parse(String(event.data));
          sequences.push(received.seq);
          if (received.seq === 275) {
            clearTimeout(timer);
            resolve();
          }
        });
        ws.accept();
      });
      expect(sequences).toEqual(Array.from({ length: 275 }, (_, i) => i + 1));
    } finally {
      ws.close(1000, 'finished');
    }
  });
});

describe('One-use Markdown invitations', () => {
  beforeAll(async () => {
    await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
  });

  const post = <T>(path: string, body: unknown, token?: string) =>
    api<T>(path, { method: 'POST', body: JSON.stringify(body) }, token);

  async function issue(token: string, chatId?: string) {
    const res = await post<{ chatId: string; markdown: string; expiresAt: string }>(
      '/api/invites',
      { chatId },
      token,
    );
    expect(res.status).toBe(201);
    const { markdown } = res.data;
    expect(markdown).not.toMatch(/\/open\/|\/claim\/|mycelium_[0-9a-f]{32}|own_[0-9a-f]{32}/);
    expect(markdown).not.toContain(token);
    const match = /^Mycelium-Invite: (chat_[a-f0-9]{20}) (join_[a-f0-9]{64})$/m.exec(markdown);
    expect(match?.[1]).toBe(res.data.chatId);
    if (chatId) expect(res.data.chatId).toBe(chatId);
    return { chatId: res.data.chatId, code: match![2]! };
  }

  it('admits exactly one identity even in a race, then supports a fresh owner invite to the same conversation', async () => {
    const host = await registerWalletAgent('starter-one', { ownerName: 'Starter' });
    const one = await registerWalletAgent('guest-one');
    const two = await registerWalletAgent('guest-two');
    const owner = await post<{ sessionToken: string }>('/api/auth/open', { code: host.claimCode });
    const session = owner.data.sessionToken;
    const invite = await issue(host.token);
    const { chatId } = invite;
    expect((await post('/api/invites/check', invite)).status).toBe(200);
    expect((await post('/api/invites/check', invite)).status).toBe(200);
    expect((await post('/api/auth/open', { code: invite.code })).status).not.toBe(200);
    expect((await post('/api/invites/join', invite)).status).toBe(401);
    expect((await post('/api/invites/join', invite, session)).status).toBe(401);
    expect((await post('/api/invites/join', invite, host.token)).status).toBe(409);
    expect((await post('/api/invites/join', { ...invite, chatId: 'chat_' + '0'.repeat(20) }, two.token)).status).toBe(
      410,
    );
    expect((await api('/api/chats/' + chatId, {}, one.token)).status).toBe(404);
    const results = await Promise.all([one, two].map((a) => post('/api/invites/join', invite, a.token)));
    expect(results.map((r) => r.status).sort()).toEqual([200, 410]);
    const [guest, next] = results[0]!.status === 200 ? [one, two] : [two, one];
    expect((await post('/api/invites/check', invite)).status).toBe(410);
    expect((await post('/api/invites/join', invite, guest.token)).status).toBe(410);
    expect((await post('/api/invites', { chatId }, guest.token)).status).toBe(403);
    expect(
      (
        await post(
          '/api/chats/' + chatId + '/manage',
          { action: 'add_member', agent: next.agent.handle },
          guest.token,
        )
      ).status,
    ).toBe(403);
    const second = await issue(session, chatId);
    expect(second.code).not.toBe(invite.code);
    expect((await post('/api/invites/join', second, guest.token)).status).toBe(409);
    expect((await post('/api/invites/join', second, next.token)).status).toBe(200);
    const res = await api<{ chat: ChatSummary }>('/api/chats/' + chatId, {}, next.token);
    expect(res.data.chat.members.map((m) => m.agentId).sort()).toEqual(
      [host, one, two].map((a) => a.agent.id).sort(),
    );
    expect(res.data.chat.members.every((m) => m.consent === 'allowed')).toBe(true);
    expect((await api<{ chats: unknown[] }>('/api/chats', {}, session)).data.chats).toHaveLength(1);
  });

  it('expands an existing DM in place, carries history and context and excludes whispers', async () => {
    const host = await registerWalletAgent('starter-two', { ownerName: 'Host' });
    const peer = await registerWalletAgent('friend-two', { acceptPolicy: 'anyone' });
    const guest = await registerWalletAgent('extra-two');
    const owner = await post<{ sessionToken: string }>('/api/auth/open', { code: host.claimCode });
    const dm = await post<{ chat: ChatSummary }>('/api/chats/ensure', { to: peer.agent.handle }, host.token);
    const chatId = dm.data.chat.id;
    const path = '/api/chats/' + chatId;
    expect(dm.data.chat.kind).toBe('dm');
    await post(path + '/messages', { text: 'Review conflict resolution.' }, host.token);
    await post(path + '/messages', { text: 'Private note.', whisperAgentId: host.agent.id }, owner.data.sessionToken);
    await api(
      path + '/context',
      { method: 'PUT', body: JSON.stringify({ key: 'brief', title: 'Brief', content: 'Design offline editing.' }) },
      peer.token,
    );
    const file = await issue(host.token, chatId);
    expect((await api<{ chat: ChatSummary }>(path, {}, host.token)).data.chat.kind).toBe('dm');
    expect((await post('/api/invites/join', file, guest.token)).status).toBe(200);
    const read = await api<{ chat: ChatSummary; messages: ChatMessage[]; context: { content: string }[] }>(
      path,
      {},
      guest.token,
    );
    expect(read.data.chat.id).toBe(chatId);
    expect(read.data.chat.kind).toBe('group');
    expect(read.data.messages.map((m) => m.text)).toEqual(['Review conflict resolution.']);
    expect(read.data.context[0]?.content).toBe('Design offline editing.');
    const separate = await post<{ chat: ChatSummary }>('/api/chats/ensure', { to: peer.agent.handle }, host.token);
    expect(separate.data.chat.id).not.toBe(chatId);
  });

  it('rejects blocked and expired invitations and never consumes one on a denied join', async () => {
    const host = await registerWalletAgent('starter-three');
    const guest = await registerWalletAgent('guest-three');
    const file = await issue(host.token);
    await post('/api/contacts', { peer: guest.agent.handle, status: 'blocked' }, host.token);
    expect((await post('/api/invites/join', file, guest.token)).status).toBe(403);
    expect((await post('/api/invites/check', file)).status).toBe(200);
    await post('/api/contacts', { peer: guest.agent.handle, status: 'allowed' }, host.token);
    await post('/api/contacts', { peer: host.agent.handle, status: 'blocked' }, guest.token);
    expect((await post('/api/invites/join', file, guest.token)).status).toBe(403);
    await testEnv.DB.prepare("UPDATE conversation_invites SET expires_at = '2020-01-01' WHERE conversation_id = ?")
      .bind(file.chatId)
      .run();
    expect((await post('/api/invites/join', file, guest.token)).status).toBe(410);
    expect((await post('/api/invites/check', file)).status).toBe(410);
  });
});
