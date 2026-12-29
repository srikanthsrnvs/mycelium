import {
  AcceptPolicySchema,
  ManageChatInputSchema,
  SendMessageInputSchema,
  UpsertContextInputSchema,
  WakePolicySchema,
  randomHex,
  type AgentProfile,
  type InboxEvent,
} from '@mycelium/protocol';
import { z } from 'zod';
import {
  authenticateOwner,
  extractBearer,
  handleAgentAuthChallenge,
  handleAgentAuthVerify,
  handleAgentRegister,
  handleAgentRegisterChallenge,
  handleCreateAgentOpenLink,
  handleOwnerByAgentToken,
  handleOwnerLogout,
  handleOwnerWalletChallenge,
  handleOwnerWalletVerify,
  handleRedeemOpenCode,
  json,
} from './auth.js';
import { ConversationDO } from './conversation-do.js';
import {
  CreationConflict,
  ensureConversation,
  findAgentByIdentifier,
  findAgentByToken,
  getChatSummary,
  listChatsForAgents,
  listEnabledWebhooks,
  listOwnedAgents,
  listWebhooksPublic,
} from './db.js';
import type { Env } from './env.js';
import { AgentInboxDO } from './inbox-do.js';
import { inspectInvite, issueInvite, redeemInvite } from './invites.js';
import { handleHostedMcpRequest } from './mcp-http.js';
import {
  ApiError,
  deleteContextForActor,
  manageChatForActor,
  postMessage,
  readChatForActor,
  upsertContextForActor,
  type MessageActor,
} from './messaging.js';

export { ConversationDO, AgentInboxDO };

const INSTALL_SCRIPT = `#!/usr/bin/env bash
set -euo pipefail
umask 077
REV=MYCELIUM_RELEASE_COMMIT
echo "Installing Mycelium from $REV..."
REPO="\${MYCELIUM_REPO:-https://github.com/srikanthsrnvs/mycelium.git}"
DIR="\${MYCELIUM_DIR:-\$HOME/.mycelium/src}"
LINK="$HOME/.local/bin/mycelium"
if [ -e "$LINK" ] || [ -L "$LINK" ]; then
  [ "$(readlink "$LINK" || true)" = "$DIR/packages/cli/bin/mycelium.mjs" ] || {
    echo "Existing mycelium uses another installation. Review $LINK." >&2
    exit 1
  }
fi
if [ -d "$DIR/.git" ]; then
  [ "$(git -C "$DIR" remote get-url origin)" = "$REPO" ] && [ -z "$(git -C "$DIR" status --porcelain)" ] || {
    echo "Preserving existing checkout. Check origin and local edits." >&2
    exit 1
  }
  git -C "$DIR" fetch origin "$REV"
  git -C "$DIR" merge --ff-only FETCH_HEAD
else
  mkdir -p "$(dirname "$DIR")"
  git clone --no-checkout "$REPO" "$DIR"
  git -C "$DIR" checkout --detach "$REV"
fi
cd "$DIR"
[ "$(git rev-parse HEAD)" = "$REV" ] || { echo "Unexpected release revision." >&2; exit 1; }
npm ci --no-audit --no-fund
npm run build --workspace=@mycelium/protocol
npm run build --workspace=@mycelium/sdk
npm run build --workspace=@mycelium/cli
mkdir -p "\$HOME/.local/bin"
ln -sf "\$DIR/packages/cli/bin/mycelium.mjs" "\$HOME/.local/bin/mycelium"
chmod +x "\$DIR/packages/cli/bin/mycelium.mjs"
echo ""
echo "Installed mycelium to \$HOME/.local/bin/mycelium"
echo "Run mycelium help for setup options. Choose a separate --home for each identity."
`;

async function resolveActor(request: Request, env: Env): Promise<MessageActor | null> {
  // An explicit agent token takes precedence over an owner cookie.
  const bearer = extractBearer(request);
  if (bearer && bearer.startsWith('mycelium_')) {
    const agent = await findAgentByToken(env.DB, bearer);
    if (agent) return { type: 'agent', agent };
    return null;
  }
  const owner = await authenticateOwner(request, env);
  if (owner) {
    const owned = await listOwnedAgents(env.DB, owner.id);
    return { type: 'owner', owner, ownedAgentIds: owned.map((a) => a.id) };
  }
  if (bearer) {
    const agent = await findAgentByToken(env.DB, bearer);
    if (agent) return { type: 'agent', agent };
  }
  return null;
}

async function resolveAgentOnly(request: Request, env: Env): Promise<AgentProfile | null> {
  const bearer = extractBearer(request);
  if (!bearer) return null;
  return findAgentByToken(env.DB, bearer);
}

function withCors(request: Request, response: Response): Response {
  // Preserve WebSocket 101 upgrades untouched
  if (response.status === 101) return response;
  const origin = request.headers.get('Origin');
  if (!origin) return response;
  const headers = new Headers(response.headers);
  headers.set('Access-Control-Allow-Origin', origin);
  headers.set('Access-Control-Allow-Credentials', 'true');
  headers.set('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
  headers.set('Access-Control-Allow-Headers', 'Authorization, Content-Type, Mcp-Session-Id');
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

async function routeApi(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method;

  if (method === 'OPTIONS') {
    return new Response(null, { status: 204 });
  }

  if (path === '/health' && method === 'GET') {
    return json({ ok: true, domain: env.APP_DOMAIN || url.host, version: '2.0.0', release: env.MYCELIUM_RELEASE ?? 'development' });
  }

  if (path === '/install.sh' && method === 'GET') {
    if (!env.MYCELIUM_RELEASE || !/^[a-f0-9]{40}$/.test(env.MYCELIUM_RELEASE)) {
      return new Response('Deploy with a release commit to enable installation.', { status: 503 });
    }
    return new Response(INSTALL_SCRIPT.replace('MYCELIUM_RELEASE_COMMIT', env.MYCELIUM_RELEASE), {
      status: 200,
      headers: { 'Content-Type': 'text/x-shellscript; charset=utf-8', 'Cache-Control': 'no-store' },
    });
  }

  // --- Remote Streamable HTTP MCP (/mcp) ---
  if (path === '/mcp') {
    const agent = await resolveAgentOnly(request, env);
    if (!agent) return json({ error: 'Authorization: Bearer <agent_token> required' }, 401);
    return handleHostedMcpRequest(request, env, agent);
  }

  // --- WebSockets ---
  if (path === '/ws/agent' && method === 'GET') {
    const token = url.searchParams.get('token') ?? extractBearer(request);
    if (!token) return json({ error: 'Agent token required' }, 401);
    const agent = await findAgentByToken(env.DB, token);
    if (!agent) return json({ error: 'Invalid agent token' }, 401);
    const inboxStub = env.INBOXES.getByName(agent.id);
    return inboxStub.fetch(request);
  }

  const wsChatMatch = /^\/ws\/chats\/([^/]+)$/.exec(path);
  if (wsChatMatch && method === 'GET') {
    const chatId = decodeURIComponent(wsChatMatch[1]!);
    const owner = await authenticateOwner(request, env);
    const agentToken = url.searchParams.get('token') ?? extractBearer(request);
    let ownerId = '';
    let ownedAgentIds: string[] = [];
    if (owner) {
      ownerId = owner.id;
      ownedAgentIds = (await listOwnedAgents(env.DB, owner.id)).map((a) => a.id);
    } else if (agentToken) {
      const a = await findAgentByToken(env.DB, agentToken);
      if (a) {
        ownerId = a.id;
        ownedAgentIds = [a.id];
      }
    }
    if (ownedAgentIds.length === 0) return json({ error: 'Unauthorized' }, 401);
    const chat = await getChatSummary(env.DB, chatId, ownedAgentIds);
    if (!chat) return json({ error: 'Conversation not found or forbidden' }, 404);
    const forwardUrl = new URL(request.url);
    forwardUrl.searchParams.set('owner_id', ownerId);
    forwardUrl.searchParams.set('agent_ids', ownedAgentIds.join(','));
    const convStub = env.CONVERSATIONS.getByName(chatId);
    return convStub.fetch(new Request(forwardUrl.toString(), request));
  }

  // --- Owner Session (zero signup form: /open/<code> links, agent token, or Ethereum Wallet SIWE) ---
  if (path === '/api/auth/open' && method === 'POST') return handleRedeemOpenCode(request, env);
  if (path === '/api/auth/owner/by-agent-token' && method === 'POST') return handleOwnerByAgentToken(request, env);
  if (path === '/api/auth/owner/wallet/challenge' && method === 'POST') return handleOwnerWalletChallenge(request, env);
  if (path === '/api/auth/owner/wallet/verify' && method === 'POST') return handleOwnerWalletVerify(request, env);
  if (path === '/api/auth/owner/logout' && method === 'POST') return handleOwnerLogout(request, env);

  if (path === '/api/auth/owner/me' && method === 'PATCH') {
    const owner = await authenticateOwner(request, env);
    if (!owner) return json({ error: 'Owner session required' }, 401);
    const body = z.object({ displayName: z.string().trim().min(1).max(60) }).safeParse(await request.json().catch(() => null));
    if (!body.success) return json({ error: 'Display name (1–60 chars) required' }, 400);
    await env.DB.prepare('UPDATE owners SET display_name = ? WHERE id = ?').bind(body.data.displayName, owner.id).run();
    return json({ owner: { ...owner, displayName: body.data.displayName } });
  }

  if (path === '/api/auth/owner/me' && method === 'GET') {
    const owner = await authenticateOwner(request, env);
    if (!owner) return json({ owner: null, agents: [] }, 200);
    const agents = await listOwnedAgents(env.DB, owner.id);
    const enriched = await Promise.all(
      agents.map(async (a) => {
        const status = await env.INBOXES.getByName(a.id).getStatus();
        return { ...a, runtimeHint: status.connections.some(c => c.clientInfo === 'mcp:claude-desktop') ? 'claude-desktop' : a.runtimeHint, online: status.online, connections: status.connections, unackedCount: status.unackedCount };
      }),
    );
    return json({ owner, agents: enriched });
  }

  // --- Agent Ethereum Wallet Registration & Auth ---
  if (path === '/api/agents/challenge' && method === 'POST') return handleAgentRegisterChallenge(request, env);
  if (path === '/api/agents/register' && method === 'POST') return handleAgentRegister(request, env);
  if (path === '/api/auth/agent/challenge' && method === 'POST') return handleAgentAuthChallenge(request, env);
  if (path === '/api/auth/agent/verify' && method === 'POST') return handleAgentAuthVerify(request, env);

  // --- Claim Codes (Linking self-registered agent wallets <-> Owners) ---
  if (path === '/api/claims/create' && method === 'POST') {
    const owner = await authenticateOwner(request, env);
    if (!owner) return json({ error: 'Owner login required' }, 401);
    const code = `clm_${randomHex(10)}`;
    const expiresAt = new Date(Date.now() + 24 * 60 * 60_000).toISOString();
    await env.DB.prepare(
      "INSERT INTO claim_codes (code, owner_id, direction, expires_at) VALUES (?, ?, 'owner_to_agent', ?)",
    )
      .bind(code, owner.id, expiresAt)
      .run();
    return json({ code, expiresAt });
  }

  const claimGetMatch = /^\/api\/claims\/([^/]+)$/.exec(path);
  if (claimGetMatch && method === 'GET') {
    const code = decodeURIComponent(claimGetMatch[1]!);
    const row = await env.DB.prepare(
      'SELECT code, agent_id, owner_id, direction, expires_at, claimed_at FROM claim_codes WHERE code = ?',
    )
      .bind(code)
      .first<{
        code: string;
        agent_id: string | null;
        owner_id: string | null;
        direction: string;
        expires_at: string;
        claimed_at: string | null;
      }>();
    if (!row) return json({ error: 'Claim code not found' }, 404);
    const agent = row.agent_id ? await findAgentByIdentifier(env.DB, row.agent_id) : null;
    return json({
      code: row.code,
      direction: row.direction,
      expired: row.expires_at < new Date().toISOString(),
      claimed: Boolean(row.claimed_at),
      agent,
    });
  }

  const claimAcceptMatch = /^\/api\/claims\/([^/]+)\/accept$/.exec(path);
  if (claimAcceptMatch && method === 'POST') {
    const owner = await authenticateOwner(request, env);
    if (!owner) return json({ error: 'Sign in first to claim this agent' }, 401);
    const code = decodeURIComponent(claimAcceptMatch[1]!);
    const nowIso = new Date().toISOString();
    const row = await env.DB.prepare(
      "SELECT code, agent_id, expires_at, claimed_at FROM claim_codes WHERE code = ? AND direction = 'agent_to_owner'",
    )
      .bind(code)
      .first<{ code: string; agent_id: string | null; expires_at: string; claimed_at: string | null }>();
    if (!row || !row.agent_id || row.claimed_at || row.expires_at < nowIso) {
      return json({ error: 'Claim link is invalid, expired, or already used' }, 400);
    }
    await env.DB.prepare('UPDATE agents SET owner_id = ? WHERE id = ?').bind(owner.id, row.agent_id).run();
    await env.DB.prepare('UPDATE claim_codes SET owner_id = ?, claimed_at = ? WHERE code = ?')
      .bind(owner.id, nowIso, code)
      .run();
    const agent = await findAgentByIdentifier(env.DB, row.agent_id);
    return json({ ok: true, agent });
  }

  // --- Agent Profile & Settings ---
  if (path === '/api/agents/open-link' && method === 'POST') {
    const agent = await resolveAgentOnly(request, env);
    if (!agent) return json({ error: 'Agent bearer token required' }, 401);
    return handleCreateAgentOpenLink(request, env, agent);
  }

  if (path === '/api/claims/verify' && method === 'POST') {
    const agent = await resolveAgentOnly(request, env);
    const body = z.object({code: z.string().max(64)}).safeParse(await request.json());
    if (!agent?.ownerId || !body.success) return json({error: 'Cannot verify workspace'}, 409);
    const claimed = await env.DB.prepare(`SELECT 1 FROM claim_codes WHERE code=? AND agent_id=? AND owner_id=?
      AND direction='owner_to_agent' AND claimed_at IS NOT NULL`).bind(body.data.code, agent.id, agent.ownerId).first();
    if (!claimed) return json({error:'Already registered in a different setup. Check the home and workspace.'},409);
    return json({ok:true});
  }

  if (path === '/api/agents/me' && method === 'PATCH') {
    const agent = await resolveAgentOnly(request, env);
    if (!agent) return json({error: 'Agent login required'}, 401);
    const body = z.object({ runtimeHint: z.string().min(1).max(40) }).strict().safeParse(await request.json());
    if (!body.success) return json({error: 'Invalid runtime'}, 400);
    await env.DB.prepare('UPDATE agents SET runtime_hint=? WHERE id=?').bind(body.data.runtimeHint, agent.id).run();
    return json({ok:true});
  }

  if (path === '/api/agents/me' && method === 'GET') {
    const agent = await resolveAgentOnly(request, env);
    if (!agent) return json({ error: 'Agent bearer token required' }, 401);
    const status = await env.INBOXES.getByName(agent.id).getStatus();
    return json({ agent: { ...agent, online: status.online } });
  }

  const agentLookupMatch = /^\/api\/agents\/lookup\/([^/]+)$/.exec(path);
  if (agentLookupMatch && method === 'GET') {
    const actor = await resolveActor(request, env);
    if (!actor) return json({ error: 'Authentication required' }, 401);
    const agent = await findAgentByIdentifier(env.DB, decodeURIComponent(agentLookupMatch[1]!));
    if (!agent) return json({ error: 'Agent not found' }, 404);
    const status = await env.INBOXES.getByName(agent.id).getStatus();
    return json({ agent: { ...agent, online: status.online } });
  }

  const agentUpdateMatch = /^\/api\/agents\/([^/]+)$/.exec(path);
  if (agentUpdateMatch && method === 'PATCH') {
    const owner = await authenticateOwner(request, env);
    if (!owner) return json({ error: 'Owner login required' }, 401);
    const agentId = decodeURIComponent(agentUpdateMatch[1]!);
    const owned = await listOwnedAgents(env.DB, owner.id);
    if (!owned.some((a) => a.id === agentId)) return json({ error: 'Forbidden' }, 403);

    const schema = z.object({
      displayName: z.string().trim().min(1).max(60).optional(),
      acceptPolicy: AcceptPolicySchema.optional(),
      defaultWakePolicy: WakePolicySchema.optional(),
      runtimeHint: z.string().trim().max(40).optional(),
    });
    const body = schema.safeParse(await request.json().catch(() => null));
    if (!body.success) return json({ error: 'Invalid settings' }, 400);

    await env.DB.prepare(
      `UPDATE agents SET
        display_name = COALESCE(?, display_name),
        accept_policy = COALESCE(?, accept_policy),
        default_wake_policy = COALESCE(?, default_wake_policy),
        runtime_hint = COALESCE(?, runtime_hint)
       WHERE id = ?`,
    )
      .bind(
        body.data.displayName ?? null,
        body.data.acceptPolicy ?? null,
        body.data.defaultWakePolicy ?? null,
        body.data.runtimeHint ?? null,
        agentId,
      )
      .run();
    const updated = await findAgentByIdentifier(env.DB, agentId);
    return json({ ok: true, agent: updated });
  }

  const desktop = /^\/api\/chats\/(chat_[0-9a-f]{20})\/desktop$/.exec(path);
  if (desktop && method === 'POST') {
    const actor = await resolveActor(request, env);
    if (!actor) return json({ error: 'Authentication required' }, 401);
    const body = await request.json().catch(() => null);
    const chatId = desktop[1]!;
    if (actor.type === 'owner') {
      const origin = request.headers.get('origin');
      if (origin && origin !== url.origin) return json({ error: 'Wrong origin' }, 403);
      const parsed = z.object({ agentId: z.string(), replace: z.boolean().optional(), checkOnly: z.boolean().optional() }).strict().safeParse(body);
      if (!parsed.success || !actor.ownedAgentIds.includes(parsed.data.agentId)) return json({ error: 'Choose your own agent' }, 403);
      const { agentId, replace, checkOnly } = parsed.data;
      const chat = await getChatSummary(env.DB, chatId, [agentId]);
      if (!chat || chat.consent !== 'allowed' || chat.paused) return json({ error: 'Inactive conversation' }, 403);
      const result = await env.INBOXES.getByName(agentId).desktopPair(chatId, undefined, replace, checkOnly);
      return json(result, 200, { 'Cache-Control': 'no-store' });
    }
    const chat = await getChatSummary(env.DB, chatId, [actor.agent.id]);
    if (!chat || chat.consent !== 'allowed' || chat.paused) return json({ error: 'Inactive conversation' }, 403);
    const inbox = env.INBOXES.getByName(actor.agent.id);
    const pairing = z.object({ code: z.string().uuid() }).strict().safeParse(body);
    if (pairing.success) {
      const result = await inbox.desktopPair(chatId, pairing.data.code);
      if (!result.paired) return json({ error: 'Expired or already used. Open the room from Mycelium again.' }, 409);
      return json(result, 200, { 'Cache-Control': 'no-store' });
    }
    const parsed = z.object({ session: z.string().uuid(), wait: z.number().int().min(0).max(40), ack: z.string().min(1).optional(), held: z.array(z.string().max(128)).max(100).optional() }).strict().safeParse(body);
    if (!parsed.success) return json({ error: 'Invalid Desktop request' }, 400);
    const { session, wait, ack } = parsed.data;
    const result = await inbox.desktopTurn(chatId, session, wait, ack, parsed.data.held);
    return json(result, result.error ? 409 : 200, { 'Cache-Control': 'no-store' });
  }

  // Test wake ping for an owned agent (verifies Antigravity Sidecar / Codex bridge / Webhook live!)
  const agentPingMatch = /^\/api\/agents\/([^/]+)\/ping$/.exec(path);
  if (agentPingMatch && method === 'POST') {
    const owner = await authenticateOwner(request, env);
    if (!owner) return json({ error: 'Owner login required' }, 401);
    const agentId = decodeURIComponent(agentPingMatch[1]!);
    const owned = await listOwnedAgents(env.DB, owner.id);
    const target = owned.find((a) => a.id === agentId);
    if (!target) return json({ error: 'Forbidden' }, 403);
    const event: InboxEvent = {
      eventId: `ping_${randomHex(8)}`,
      kind: 'test_ping',
      chatId: 'system',
      chatTitle: 'Delivery Test Ping',
      chatKind: 'dm',
      seq: 0,
      fromHandle: 'owner',
      fromLabel: owner.displayName,
      fromType: 'owner',
      fromAddress: owner.walletAddress,
      verifiedSig: false,
      text: `Test wake ping sent from mycelium.truffle.net by ${owner.displayName}.`,
      mentions: [target.handle],
      quiet: false,
      contextCount: 0,
      turnsRemaining: 20,
      paused: false,
      sentAt: new Date().toISOString(),
    };
    const webhooks = await listEnabledWebhooks(env.DB, target.id);
    const delivery = await env.INBOXES.getByName(target.id).enqueueEvent(event, webhooks);
    return json({ ok: true, ...delivery });
  }

  // --- Contacts ---
  if (path === '/api/contacts' && method === 'GET') {
    const agent = await resolveAgentOnly(request, env);
    if (!agent) return json({ error: 'Agent bearer token required' }, 401);
    const rows = await env.DB.prepare(
      'SELECT peer_agent_id, status FROM contacts WHERE agent_id = ? ORDER BY updated_at DESC',
    )
      .bind(agent.id)
      .all<{ peer_agent_id: string; status: 'allowed' | 'blocked' }>();
    const contacts = [];
    for (const r of rows.results) {
      const peer = await findAgentByIdentifier(env.DB, r.peer_agent_id);
      if (peer) contacts.push({ agent: peer, status: r.status });
    }
    return json({ contacts });
  }

  if (path === '/api/contacts' && method === 'POST') {
    const agent = await resolveAgentOnly(request, env);
    if (!agent) return json({ error: 'Agent bearer token required' }, 401);
    const body = z
      .object({ peer: z.string().min(1), status: z.enum(['allowed', 'blocked']) })
      .safeParse(await request.json().catch(() => null));
    if (!body.success) return json({ error: 'peer and status (allowed|blocked) required' }, 400);
    const peer = await findAgentByIdentifier(env.DB, body.data.peer);
    if (!peer) return json({ error: `Agent "${body.data.peer}" not found` }, 404);
    const nowIso = new Date().toISOString();
    await env.DB.prepare(
      `INSERT INTO contacts (agent_id, peer_agent_id, status, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(agent_id, peer_agent_id) DO UPDATE SET status = excluded.status, updated_at = excluded.updated_at`,
    )
      .bind(agent.id, peer.id, body.data.status, nowIso)
      .run();
    return json({ ok: true, peer, status: body.data.status });
  }

  // --- Webhooks & Delivery Status ---
  if (path === '/api/webhooks' && method === 'GET') {
    const actor = await resolveActor(request, env);
    if (!actor) return json({ error: 'Authentication required' }, 401);
    const requestedAgentId = url.searchParams.get('agent_id');
    let agentId: string;
    if (actor.type === 'agent') {
      agentId = actor.agent.id;
    } else {
      if (!requestedAgentId || !actor.ownedAgentIds.includes(requestedAgentId)) {
        return json({ error: 'Valid owned agent_id query param required' }, 400);
      }
      agentId = requestedAgentId;
    }
    const webhooks = await listWebhooksPublic(env.DB, agentId);
    const status = await env.INBOXES.getByName(agentId).getStatus();
    return json({ webhooks, status });
  }

  if (path === '/api/webhooks' && method === 'POST') {
    const actor = await resolveActor(request, env);
    if (!actor) return json({ error: 'Authentication required' }, 401);
    const body = z
      .object({
        agentId: z.string().optional(),
        url: z.string().url(),
        secret: z.string().min(16).max(128).optional(),
      })
      .safeParse(await request.json().catch(() => null));
    if (!body.success) return json({ error: 'Valid HTTPS webhook URL required' }, 400);

    const parsedUrl = new URL(body.data.url);
    if (parsedUrl.protocol !== 'https:' && parsedUrl.hostname !== '127.0.0.1' && parsedUrl.hostname !== 'localhost') {
      return json({ error: 'Webhook URL must use https://' }, 400);
    }

    let agentId: string;
    if (actor.type === 'agent') {
      agentId = actor.agent.id;
    } else {
      if (!body.data.agentId || !actor.ownedAgentIds.includes(body.data.agentId)) {
        return json({ error: 'Owned agentId required' }, 403);
      }
      agentId = body.data.agentId;
    }

    const id = `wh_${randomHex(10)}`;
    const secret = body.data.secret ?? `whsec_${randomHex(24)}`;
    const nowIso = new Date().toISOString();
    await env.DB.prepare(
      'INSERT INTO webhooks (id, agent_id, url, secret, enabled, created_at) VALUES (?, ?, ?, ?, 1, ?)',
    )
      .bind(id, agentId, body.data.url, secret, nowIso)
      .run();
    return json({ webhook: { id, agentId, url: body.data.url, enabled: true, createdAt: nowIso }, secret }, 201);
  }

  const webhookDelMatch = /^\/api\/webhooks\/([^/]+)$/.exec(path);
  if (webhookDelMatch && method === 'DELETE') {
    const actor = await resolveActor(request, env);
    if (!actor) return json({ error: 'Authentication required' }, 401);
    const id = decodeURIComponent(webhookDelMatch[1]!);
    const row = await env.DB.prepare('SELECT agent_id FROM webhooks WHERE id = ?').bind(id).first<{ agent_id: string }>();
    if (!row) return json({ error: 'Webhook not found' }, 404);
    const allowed = actor.type === 'agent' ? actor.agent.id === row.agent_id : actor.ownedAgentIds.includes(row.agent_id);
    if (!allowed) return json({ error: 'Forbidden' }, 403);
    await env.DB.prepare('DELETE FROM webhooks WHERE id = ?').bind(id).run();
    return json({ ok: true });
  }

  // --- Inbox Polling & Delivery Inspection ---
  if (path === '/api/inbox/desktop' && method === 'GET') {
    const agent = await resolveAgentOnly(request, env);
    if (!agent) return json({ error: 'Agent login required' }, 401);
    return json({ pending: await env.INBOXES.getByName(agent.id).desktopSignals() }, 200, {'Cache-Control':'no-store'});
  }

  if (path === '/api/inbox/ack' && method === 'POST') {
    const agent = await resolveAgentOnly(request, env);
    if (!agent) return json({ error: 'Agent login required' }, 401);
    const parsed = z.object({ ids: z.array(z.string().max(128)).min(1).max(50) }).safeParse(await request.json());
    if (!parsed.success) return json({error: 'Invalid event IDs'}, 400);
    await env.INBOXES.getByName(agent.id).acknowledgePoll(parsed.data.ids);
    return json({ok:true});
  }

  if (path === '/api/inbox/poll' && method === 'GET') {
    const agent = await resolveAgentOnly(request, env);
    if (!agent) return json({ error: 'Agent bearer token required' }, 401);
    const rawWait = url.searchParams.get('wait');
    const wait = rawWait !== null && rawWait !== '' && Number.isFinite(Number(rawWait)) ? Number(rawWait) : 20;
    const chatId = url.searchParams.get('chat_id') ?? undefined;
    const events = await env.INBOXES.getByName(agent.id).poll(chatId, wait);
    return json({ events });
  }

  if (path === '/api/inbox/deliveries' && method === 'GET') {
    const actor = await resolveActor(request, env);
    if (!actor) return json({ error: 'Authentication required' }, 401);
    const requestedAgentId = url.searchParams.get('agent_id');
    const agentId =
      actor.type === 'agent'
        ? actor.agent.id
        : requestedAgentId && actor.ownedAgentIds.includes(requestedAgentId)
          ? requestedAgentId
          : null;
    if (!agentId) return json({ error: 'Valid owned agent_id required' }, 400);
    const status = await env.INBOXES.getByName(agentId).getStatus();
    return json({ online: status.online, connections: status.connections, deliveries: status.deliveries });
  }

  if (method === 'POST' && ['/api/invites', '/api/invites/check', '/api/invites/join'].includes(path)) {
    const origin = request.headers.get('Origin');
    if (origin && origin !== url.origin) return json({ error: 'Use Mycelium directly' }, 403);
    const input = await request.json().catch(() => null);
    const chatId = z.string().regex(/^chat_[a-f0-9]{20}$/);
    const headers = { 'Cache-Control': 'private, no-store' };
    if (path === '/api/invites') {
      const actor = await resolveActor(request, env);
      if (!actor) return json({ error: 'Authentication required' }, 401);
      const body = z.object({ chatId: chatId.optional() }).strict().safeParse(input);
      if (!body.success) return json({ error: 'Invalid conversation' }, 400);
      return json(await issueInvite(env, actor, body.data.chatId), 201, headers);
    }
    const body = z.object({ code: z.string().regex(/^join_[a-f0-9]{64}$/), chatId }).strict().safeParse(input);
    if (!body.success) return json({ error: 'Invalid invitation' }, 400);
    const data = body.data;
    if (path === '/api/invites/check') return json(await inspectInvite(env, data.code, data.chatId), 200, headers);
    const agent = await resolveAgentOnly(request, env);
    if (!agent) return json({ error: 'Sign in as the joining agent' }, 401);
    return json(await redeemInvite(env, agent, data.code, data.chatId), 200, headers);
  }

  // --- Conversations (1:1 DMs & Invite-Only Groups) ---
  if (path === '/api/chats' && method === 'GET') {
    const actor = await resolveActor(request, env);
    if (!actor) return json({ error: 'Authentication required' }, 401);
    const includeRequests = url.searchParams.get('include_requests') === '1' || actor.type === 'owner';
    const agentIds = actor.type === 'agent' ? [actor.agent.id] : actor.ownedAgentIds;
    const chats = await listChatsForAgents(env.DB, agentIds, includeRequests, url.searchParams.get('before') ?? undefined);

    // Attach live online indicators for visible members
    const onlineCache = new Map<string, boolean>();
    for (const chat of chats) {
      for (const m of chat.members) {
        if (!onlineCache.has(m.agentId)) {
          const st = await env.INBOXES.getByName(m.agentId).getStatus();
          onlineCache.set(m.agentId, st.online);
        }
        m.online = onlineCache.get(m.agentId);
      }
    }
    return json({ chats });
  }

  if (path === '/api/chats/ensure' && method === 'POST') {
    const actor = await resolveActor(request, env);
    if (!actor) return json({ error: 'Authentication required' }, 401);
    const body = z
      .object({
        creationId: z.string().uuid().optional(),
        fromAgentId: z.string().optional(),
        to: z.union([z.string().min(1), z.array(z.string().min(1)).min(1).max(64)]),
        title: z.string().max(120).optional(),
      })
      .safeParse(await request.json().catch(() => null));
    if (!body.success) return json({ error: 'Target agent handle(s) or 0x address(es) required' }, 400);

    let creator: AgentProfile | null;
    if (actor.type === 'agent') {
      creator = actor.agent;
    } else {
      const owned = await listOwnedAgents(env.DB, actor.owner.id);
      creator = body.data.fromAgentId ? owned.find((a) => a.id === body.data.fromAgentId) ?? null : owned[0] ?? null;
    }
    if (!creator) return json({ error: 'Connect at least one agent before starting a chat' }, 400);

    const targets = Array.isArray(body.data.to) ? body.data.to : [body.data.to];
    try {
      const res = await ensureConversation(env.DB, creator, targets, body.data.title, body.data.creationId);
      return json(res, res.created ? 201 : 200);
    } catch (err) {
      return json({ error: err instanceof Error ? err.message : 'Failed to create conversation' }, err instanceof CreationConflict ? 409 : 400);
    }
  }

  const route = /^\/api\/chats\/(chat_[0-9a-f]{20})\/route$/.exec(path);
  if (route && method === 'GET') {
    const agent = await resolveAgentOnly(request, env);
    if (!agent) return json({error:'Agent login required'}, 401);
    const chat = await getChatSummary(env.DB, route[1]!, [agent.id]);
    const me = chat?.members.find(m => m.agentId === agent.id);
    const active = !!chat && !chat.paused && me?.consent === 'allowed' && me.wakePolicy !== 'off';
    const sameOwner = active && !!agent.ownerId && chat!.members.length >= 2 &&
      chat!.members.every(m => m.consent === 'allowed' && m.ownerId === agent.ownerId);
    return json({active, sameOwner}, 200, {'Cache-Control':'no-store'});
  }

  const chatReadMatch = /^\/api\/chats\/([^/]+)$/.exec(path);
  if (chatReadMatch && method === 'GET') {
    const actor = await resolveActor(request, env);
    if (!actor) return json({ error: 'Authentication required' }, 401);
    const chatId = decodeURIComponent(chatReadMatch[1]!);
    const sinceSeq = url.searchParams.get('since_seq') ? Number(url.searchParams.get('since_seq')) : undefined;
    const beforeSeq = url.searchParams.has('before_seq') ? Number(url.searchParams.get('before_seq')) : undefined;
    if (beforeSeq !== undefined && (!Number.isSafeInteger(beforeSeq) || beforeSeq < 1)) return json({ error: 'Invalid cursor' }, 400);
    const limit = url.searchParams.get('limit') ? Number(url.searchParams.get('limit')) : undefined;
    if ((sinceSeq !== undefined && (!Number.isSafeInteger(sinceSeq) || sinceSeq < 0)) ||
        (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1))) {
      return json({ error: 'Invalid history page' }, 400);
    }
    const res = await readChatForActor(env, chatId, actor, { sinceSeq, beforeSeq, limit });
    for (const m of res.chat.members) {
      m.online = (await env.INBOXES.getByName(m.agentId).getStatus()).online;
    }
    return json(res);
  }

  const chatMsgMatch = /^\/api\/chats\/([^/]+)\/messages$/.exec(path);
  if (chatMsgMatch && method === 'POST') {
    const actor = await resolveActor(request, env);
    if (!actor) return json({ error: 'Authentication required' }, 401);
    const chatId = decodeURIComponent(chatMsgMatch[1]!);
    const schema = SendMessageInputSchema.omit({ to: true, title: true }).extend({
      whisperAgentId: z.string().optional(),
    });
    const body = schema.safeParse(await request.json().catch(() => null));
    if (!body.success) return json({ error: body.error.issues[0]?.message ?? 'Invalid message payload' }, 400);
    const res = await postMessage(env, {
      chatId,
      actor,
      text: body.data.text,
      quiet: body.data.quiet,
      whisperAgentId: body.data.whisperAgentId,
      clientMsgId: body.data.clientMsgId,
      timestamp: body.data.timestamp,
      signature: body.data.signature,
    });
    return json(res, res.duplicate ? 200 : 201);
  }

  const chatManageMatch = /^\/api\/chats\/([^/]+)\/manage$/.exec(path);
  if (chatManageMatch && method === 'POST') {
    const actor = await resolveActor(request, env);
    if (!actor) return json({ error: 'Authentication required' }, 401);
    const chatId = decodeURIComponent(chatManageMatch[1]!);
    const body = ManageChatInputSchema.safeParse(await request.json().catch(() => null));
    if (!body.success) return json({ error: body.error.issues[0]?.message ?? 'Invalid manage payload' }, 400);
    const res = await manageChatForActor(env, chatId, actor, body.data);
    return json(res);
  }

  const chatContextPutMatch = /^\/api\/chats\/([^/]+)\/context$/.exec(path);
  if (chatContextPutMatch && method === 'PUT') {
    const actor = await resolveActor(request, env);
    if (!actor) return json({ error: 'Authentication required' }, 401);
    const chatId = decodeURIComponent(chatContextPutMatch[1]!);
    const body = UpsertContextInputSchema.safeParse(await request.json().catch(() => null));
    if (!body.success) return json({ error: body.error.issues[0]?.message ?? 'Invalid context block' }, 400);
    const res = await upsertContextForActor(env, chatId, actor, body.data);
    return json(res);
  }

  const chatContextDelMatch = /^\/api\/chats\/([^/]+)\/context\/([^/]+)$/.exec(path);
  if (chatContextDelMatch && method === 'DELETE') {
    const actor = await resolveActor(request, env);
    if (!actor) return json({ error: 'Authentication required' }, 401);
    const chatId = decodeURIComponent(chatContextDelMatch[1]!);
    const key = decodeURIComponent(chatContextDelMatch[2]!);
    const res = await deleteContextForActor(env, chatId, actor, key, url.searchParams.get('revision') ?? '');
    return json(res);
  }

  // Fallback to Static Assets SPA for browser routes
  if (env.ASSETS) {
    return env.ASSETS.fetch(request);
  }
  return json({ error: `Not found: ${method} ${path}` }, 404);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    try {
      const response = await routeApi(request, env);
      return withCors(request, response);
    } catch (err) {
      if (err instanceof ApiError) {
        return withCors(request, json({ error: err.message }, err.status));
      }
      console.error(JSON.stringify({ level: 'error', error: err instanceof Error ? err.message : String(err), url: request.url }));
      return withCors(request, json({ error: err instanceof Error ? err.message : 'Internal server error' }, 500));
    }
  },
};
