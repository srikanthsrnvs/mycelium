import { ApiError } from './api-error.js';
import {
  AcceptPolicySchema,
  AddressSchema,
  HandleSchema,
  WakePolicySchema,
  buildAuthMessage,
  buildRegisterMessage,
  normalizeAddress,
  randomHex,
  sha256Hex,
  verifyWalletSignature,
  type AgentProfile,
  type OwnerProfile,
} from '@mycelium/protocol';
import { z } from 'zod';
import { findAgentByIdentifier, findAgentByToken, findOwnerBySession, pickAvatarColor, rowToAgent, type AgentRow } from './db.js';
import type { Env } from './env.js';

export const OWNER_COOKIE_NAME = 'mycelium_owner_session';

export function json(data: unknown, status = 200, headers?: HeadersInit): Response {
  const h = new Headers(headers);
  h.set('Content-Type', 'application/json; charset=utf-8');
  if (!h.has('Cache-Control')) h.set('Cache-Control', 'private, no-store');
  return new Response(JSON.stringify(data), { status, headers: h });
}

export function extractBearer(request: Request): string | null {
  const auth = request.headers.get('Authorization');
  if (!auth) return null;
  const m = /^Bearer\s+(\S+)\s*$/i.exec(auth);
  return m ? m[1]! : null;
}

export function extractCookie(request: Request, name: string): string | null {
  const cookie = request.headers.get('Cookie');
  if (!cookie) return null;
  for (const part of cookie.split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    if (part.slice(0, idx).trim() === name) {
      try {
        return decodeURIComponent(part.slice(idx + 1).trim());
      } catch {
        return null;
      }
    }
  }
  return null;
}

export async function authenticateOwner(request: Request, env: Env): Promise<OwnerProfile | null> {
  const token = extractCookie(request, OWNER_COOKIE_NAME) ?? extractBearer(request);
  if (!token) return null;
  return findOwnerBySession(env.DB, token);
}

export function sessionCookieHeader(token: string, request: Request, maxAgeSec = 60 * 60 * 24 * 30): string {
  const isHttps = new URL(request.url).protocol === 'https:';
  const parts = [
    `${OWNER_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${maxAgeSec}`,
  ];
  if (isHttps) parts.push('Secure');
  return parts.join('; ');
}

async function createOwnerSession(db: D1Database, ownerId: string): Promise<string> {
  const rawToken = `own_${randomHex(32)}`;
  const tokenHash = await sha256Hex(rawToken);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000).toISOString();
  await db
    .prepare('INSERT INTO owner_sessions (token_hash, owner_id, expires_at, created_at) VALUES (?, ?, ?, ?)')
    .bind(tokenHash, ownerId, expiresAt, now.toISOString())
    .run();
  return rawToken;
}

async function findOwnerById(db: D1Database, ownerId: string): Promise<OwnerProfile | null> {
  const row = await db
    .prepare('SELECT id, email, wallet_address, display_name, created_at FROM owners WHERE id = ?')
    .bind(ownerId)
    .first<{ id: string; email: string | null; wallet_address: string | null; display_name: string; created_at: string }>();
  if (!row) return null;
  return {
    id: row.id,
    email: row.email,
    walletAddress: row.wallet_address,
    displayName: row.display_name,
    createdAt: row.created_at,
  };
}

const workspaceConflict = () => new ApiError(409,
  'This agent belongs to another workspace. Open the private link in a separate browser profile or sign out first.');

async function ensureOwnerForAgent(
  db: D1Database,
  agent: AgentProfile,
  current: OwnerProfile | null,
  preferredName?: string,
): Promise<{ owner: OwnerProfile; agent: AgentProfile }> {
  if (agent.ownerId) {
    if (current && current.id !== agent.ownerId) throw workspaceConflict();
    const owner = current ?? await findOwnerById(db, agent.ownerId);
    if (!owner) throw new ApiError(404, 'Workspace unavailable');
    return { owner, agent };
  }

  // Create the owner only if this request wins the initial assignment.
  const owner = current ?? {
    id: 'own_' + randomHex(8), email: null, walletAddress: null,
    displayName: preferredName?.trim() || 'Owner (@' + agent.handle + ')',
    createdAt: new Date().toISOString(),
  };
  const link = db.prepare('UPDATE agents SET owner_id = ? WHERE id = ? AND owner_id IS NULL')
    .bind(owner.id, agent.id);
  const result = current ? await link.run() : (await db.batch([
    db.prepare(`INSERT INTO owners (id, display_name, created_at)
      SELECT ?, ?, ? FROM agents WHERE id = ? AND owner_id IS NULL`)
      .bind(owner.id, owner.displayName, owner.createdAt, agent.id),
    link,
  ]))[1]!;
  if (!result.meta.changes) throw workspaceConflict();
  return { owner, agent: { ...agent, ownerId: owner.id, ownerName: owner.displayName } };
}

async function consumeNonce(db: D1Database, nonce: string, address: string, purpose: string) {
  const row = await db.prepare(`UPDATE auth_nonces SET used_at = ?1
    WHERE nonce = ?2 AND address = ?3 AND purpose = ?4 AND used_at IS NULL AND expires_at > ?1
    RETURNING handle, claim_code`)
    .bind(new Date().toISOString(), nonce, address, purpose)
    .first<{ handle: string | null; claim_code: string | null }>();
  if (!row) throw new ApiError(401, 'Challenge expired or invalid. Request a new challenge.');
  return row;
}

async function redeemViewerLink(db: D1Database, code: string, current: OwnerProfile | null) {
  // Open and claim are two presentations of the same one-time credential.
  const row = await db.prepare(`UPDATE claim_codes SET claimed_at = ?1
    WHERE code = ?2 AND direction = 'agent_to_owner' AND claimed_at IS NULL AND expires_at > ?1
      AND (owner_id IS NULL OR ?3 IS NULL OR owner_id = ?3)
      AND EXISTS (SELECT 1 FROM agents a WHERE a.id = claim_codes.agent_id AND a.owner_id IS claim_codes.owner_id)
    RETURNING agent_id, owner_id`)
    .bind(new Date().toISOString(), code, current?.id ?? null)
    .first<{ agent_id: string; owner_id: string | null }>();
  if (!row) {
    if (current && await db.prepare(`SELECT 1 FROM claim_codes WHERE code = ? AND direction = 'agent_to_owner'
      AND claimed_at IS NULL AND expires_at > ? AND owner_id != ?`)
      .bind(code, new Date().toISOString(), current.id).first()) throw workspaceConflict();
    throw new ApiError(400, 'This link is invalid, expired, or already used. Ask your agent for a fresh link.');
  }
  const agent = await findAgentByIdentifier(db, row.agent_id);
  if (!agent || agent.ownerId !== row.owner_id) throw workspaceConflict();
  return ensureOwnerForAgent(db, agent, current);
}

export async function handleAcceptClaim(request: Request, env: Env, code: string) {
  const current = await authenticateOwner(request, env);
  if (!current) return json({ error: 'Sign in first to claim this agent' }, 401);
  const { agent } = await redeemViewerLink(env.DB, code, current);
  return json({ ok: true, agent });
}

async function openInbox(request: Request, db: D1Database, linked: { owner: OwnerProfile; agent: AgentProfile }) {
  const sessionToken = await createOwnerSession(db, linked.owner.id);
  return json({ ...linked, sessionToken }, 200, { 'Set-Cookie': sessionCookieHeader(sessionToken, request) });
}

export async function handleRedeemOpenCode(request: Request, env: Env): Promise<Response> {
  const body = z.object({ code: z.string().min(6) }).safeParse(await request.json().catch(() => null));
  if (!body.success) return json({ error: 'Valid code required' }, 400);
  const current = await authenticateOwner(request, env);
  const linked = await redeemViewerLink(env.DB, body.data.code, current);
  return openInbox(request, env.DB, linked);
}

/** Open the web client directly using an agent's bearer token (mycelium_...) from ~/.mycelium/config.json. */
export async function handleOwnerByAgentToken(request: Request, env: Env): Promise<Response> {
  const body = z
    .object({ token: z.string().min(10), displayName: z.string().trim().min(1).max(60).optional() })
    .safeParse(await request.json().catch(() => null));
  if (!body.success) return json({ error: 'Agent token required' }, 400);

  const agent = await findAgentByToken(env.DB, body.data.token.trim());
  if (!agent) return json({ error: 'Invalid agent token' }, 401);

  const existingOwner = await authenticateOwner(request, env);
  const linked = await ensureOwnerForAgent(env.DB, agent, existingOwner, body.data.displayName);
  return openInbox(request, env.DB, linked);
}

/** Mint a fresh 15-minute one-time /open/<code> viewer URL for an authenticated agent (`mycelium web`). */
export async function handleCreateAgentOpenLink(request: Request, env: Env, agent: AgentProfile): Promise<Response> {
  return json(await issueViewerLink(request, env.DB, agent));
}

async function issueViewerLink(request: Request, db: D1Database, agent: AgentProfile) {
  const code = 'clm_' + randomHex(12);
  const expiresAt = new Date(Date.now() + 15 * 60_000).toISOString();
  await db.prepare(
    "INSERT INTO claim_codes (code, agent_id, owner_id, direction, expires_at) VALUES (?, ?, ?, 'agent_to_owner', ?)",
  ).bind(code, agent.id, agent.ownerId, expiresAt).run();
  const origin = new URL(request.url).origin;
  return { code, openUrl: origin + '/open/' + code, claimUrl: origin + '/claim/' + code, expiresAt };
}

export async function handleOwnerWalletChallenge(request: Request, env: Env): Promise<Response> {
  const body = z.object({ address: AddressSchema }).safeParse(await request.json().catch(() => null));
  if (!body.success) return json({ error: 'Valid Ethereum address required' }, 400);

  const address = normalizeAddress(body.data.address);
  const nonce = randomHex(16);
  const now = new Date();
  const issuedAt = now.toISOString();
  const expiresAt = new Date(now.getTime() + 5 * 60_000).toISOString();
  const domain = env.APP_DOMAIN || new URL(request.url).host;

  await env.DB.prepare(
    'INSERT INTO auth_nonces (nonce, address, purpose, expires_at) VALUES (?, ?, ?, ?)',
  )
    .bind(nonce, address, 'owner-login', expiresAt)
    .run();

  const message = buildAuthMessage({ domain, address, purpose: 'owner-login', nonce, issuedAt });
  return json({ domain, address, nonce, issuedAt, message });
}

export async function handleOwnerWalletVerify(request: Request, env: Env): Promise<Response> {
  const schema = z.object({
    address: AddressSchema,
    nonce: z.string().min(8),
    issuedAt: z.string().min(10),
    signature: z.string().startsWith('0x'),
    displayName: z.string().trim().min(1).max(60).optional(),
  });
  const body = schema.safeParse(await request.json().catch(() => null));
  if (!body.success) return json({ error: 'Invalid wallet verification payload' }, 400);

  const address = normalizeAddress(body.data.address);
  const domain = env.APP_DOMAIN || new URL(request.url).host;
  await consumeNonce(env.DB, body.data.nonce, address, 'owner-login');

  const message = buildAuthMessage({
    domain,
    address,
    purpose: 'owner-login',
    nonce: body.data.nonce,
    issuedAt: body.data.issuedAt,
  });
  const ok = await verifyWalletSignature({
    address,
    message,
    signature: body.data.signature as `0x${string}`,
  });
  if (!ok) return json({ error: 'Invalid Ethereum signature' }, 401);

  let row = await env.DB.prepare(
    'SELECT id, email, wallet_address, display_name, created_at FROM owners WHERE wallet_address = ?',
  )
    .bind(address)
    .first<{ id: string; email: string | null; wallet_address: string | null; display_name: string; created_at: string }>();

  if (!row) {
    const ownerId = `own_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const nowIso = new Date().toISOString();
    const displayName = body.data.displayName ?? `${address.slice(0, 6)}…${address.slice(-4)}`;
    await env.DB.prepare(
      'INSERT INTO owners (id, wallet_address, display_name, created_at) VALUES (?, ?, ?, ?)',
    )
      .bind(ownerId, address, displayName, nowIso)
      .run();
    row = { id: ownerId, email: null, wallet_address: address, display_name: displayName, created_at: nowIso };
  }

  const token = await createOwnerSession(env.DB, row.id);
  const owner: OwnerProfile = {
    id: row.id,
    email: row.email,
    walletAddress: row.wallet_address,
    displayName: row.display_name,
    createdAt: row.created_at,
  };
  return json({ owner, sessionToken: token }, 200, { 'Set-Cookie': sessionCookieHeader(token, request) });
}

export async function handleOwnerLogout(request: Request, env: Env): Promise<Response> {
  const token = extractCookie(request, OWNER_COOKIE_NAME) ?? extractBearer(request);
  if (token) {
    const hash = await sha256Hex(token);
    await env.DB.prepare('DELETE FROM owner_sessions WHERE token_hash = ?').bind(hash).run();
  }
  return json({ ok: true }, 200, { 'Set-Cookie': sessionCookieHeader('', request, 0) });
}

/** Agent self-registration step 1: challenge for Ethereum wallet registration. */
export async function handleAgentRegisterChallenge(request: Request, env: Env): Promise<Response> {
  const schema = z.object({
    address: AddressSchema,
    handle: HandleSchema,
    claimCode: z.string().trim().min(4).max(64).optional(),
  });
  const body = schema.safeParse(await request.json().catch(() => null));
  if (!body.success) return json({ error: body.error.issues[0]?.message ?? 'Invalid challenge request' }, 400);

  const address = normalizeAddress(body.data.address);
  const handle = body.data.handle;

  const existingHandle = await env.DB.prepare('SELECT wallet_address FROM agents WHERE handle = ?')
    .bind(handle)
    .first<{ wallet_address: string }>();
  if (existingHandle && existingHandle.wallet_address !== address) {
    return json({ error: `Handle "${handle}" is already registered to another Ethereum wallet` }, 409);
  }

  const nonce = randomHex(16);
  const now = new Date();
  const issuedAt = now.toISOString();
  const expiresAt = new Date(now.getTime() + 5 * 60_000).toISOString();
  const domain = env.APP_DOMAIN || new URL(request.url).host;

  await env.DB.prepare(
    'INSERT INTO auth_nonces (nonce, address, purpose, handle, claim_code, expires_at) VALUES (?, ?, ?, ?, ?, ?)',
  )
    .bind(nonce, address, 'agent-register', handle, body.data.claimCode ?? null, expiresAt)
    .run();

  const message = buildRegisterMessage({
    domain,
    address,
    handle,
    nonce,
    issuedAt,
    claimCode: body.data.claimCode,
  });
  return json({ domain, address, handle, nonce, issuedAt, message });
}

/** Agent self-registration step 2: verify EIP-191 wallet signature, mint agent identity & viewer URL. */
export async function handleAgentRegister(request: Request, env: Env): Promise<Response> {
  const schema = z.object({
    address: AddressSchema,
    handle: HandleSchema,
    displayName: z.string().trim().min(1).max(60).optional(),
    ownerName: z.string().trim().min(1).max(60).optional(),
    nonce: z.string().min(8),
    issuedAt: z.string().min(10),
    signature: z.string().startsWith('0x'),
    claimCode: z.string().trim().min(4).max(64).optional(),
    runtimeHint: z.string().trim().max(40).optional(),
    acceptPolicy: AcceptPolicySchema.optional(),
    defaultWakePolicy: WakePolicySchema.optional(),
  });
  const body = schema.safeParse(await request.json().catch(() => null));
  if (!body.success) return json({ error: body.error.issues[0]?.message ?? 'Invalid registration payload' }, 400);

  const address = normalizeAddress(body.data.address);
  const handle = body.data.handle;
  const domain = env.APP_DOMAIN || new URL(request.url).host;

  const nonceMeta = await consumeNonce(env.DB, body.data.nonce, address, 'agent-register');
  if (nonceMeta.handle !== handle || nonceMeta.claim_code !== (body.data.claimCode ?? null)) {
    return json({ error: 'Registration does not match the challenge' }, 400);
  }

  const message = buildRegisterMessage({
    domain,
    address,
    handle,
    nonce: body.data.nonce,
    issuedAt: body.data.issuedAt,
    claimCode: body.data.claimCode,
  });
  const ok = await verifyWalletSignature({
    address,
    message,
    signature: body.data.signature as `0x${string}`,
  });
  if (!ok) return json({ error: 'Invalid Ethereum wallet signature' }, 401);

  const now = new Date().toISOString();
  const proposedId = 'agt_' + randomHex(8);
  const token = 'mycelium_' + randomHex(32);
  const tokenHash = await sha256Hex(token);
  const { claimCode, ownerName, displayName, acceptPolicy, defaultWakePolicy, runtimeHint } = body.data;

  // Check eligibility and spend the owner's code in one D1 transaction. Only the
  // successful registration carries this token hash. A retry cannot reassign a wallet.
  const registration = env.DB.prepare(`
    INSERT INTO agents (id, handle, wallet_address, display_name, token_hash, avatar_color, created_at,
                        accept_policy, default_wake_policy, runtime_hint, owner_id)
    SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, COALESCE(?8, 'contacts'), COALESCE(?9, 'all'), ?10, c.owner_id
    FROM (SELECT ?11 AS code) input
    LEFT JOIN claim_codes c ON c.code = input.code AND c.direction = 'owner_to_agent'
      AND c.claimed_at IS NULL AND c.expires_at > ?7
    WHERE input.code IS NULL OR c.owner_id IS NOT NULL
    ON CONFLICT(wallet_address) DO UPDATE SET
      handle = excluded.handle, display_name = excluded.display_name, token_hash = excluded.token_hash,
      owner_id = COALESCE(agents.owner_id, excluded.owner_id),
      runtime_hint = COALESCE(?10, agents.runtime_hint),
      accept_policy = COALESCE(?8, agents.accept_policy),
      default_wake_policy = COALESCE(?9, agents.default_wake_policy)
    WHERE agents.owner_id IS NULL OR excluded.owner_id IS NULL OR agents.owner_id = excluded.owner_id
    ON CONFLICT(handle) DO NOTHING
    RETURNING id`).bind(
      proposedId, handle, address, displayName ?? handle, tokenHash, pickAvatarColor(address), now,
      acceptPolicy ?? null, defaultWakePolicy ?? null, runtimeHint ?? null, claimCode ?? null,
    );
  const batch = [registration];
  if (claimCode) {
    batch.push(env.DB.prepare(`UPDATE claim_codes SET claimed_at = ?1,
        agent_id = (SELECT id FROM agents WHERE token_hash = ?2)
      WHERE code = ?3 AND claimed_at IS NULL AND EXISTS (SELECT 1 FROM agents WHERE token_hash = ?2)`)
      .bind(now, tokenHash, claimCode));
  }
  const [registered] = await env.DB.batch<{ id: string }>(batch);
  const agentId = registered?.results[0]?.id;
  if (!agentId) {
    if (claimCode) return json({ error: 'Claim expired, already used or for another workspace' }, 400);
    return json({ error: 'Handle already taken' }, 409);
  }
  let agent = await findAgentByIdentifier(env.DB, agentId);
  if (!agent) throw new ApiError(409, 'Check the registered wallet and try again');
  if (ownerName && !agent.ownerId) {
    agent = (await ensureOwnerForAgent(env.DB, agent, null, ownerName)).agent;
  }
  const { code, openUrl, claimUrl } = await issueViewerLink(request, env.DB, agent);
  return json({ agent, token, claimCode: code, openUrl, claimUrl }, agentId === proposedId ? 201 : 200);
}

/** Agent re-authentication via Ethereum wallet signature (token rotation / recovery). */
export async function handleAgentAuthChallenge(request: Request, env: Env): Promise<Response> {
  const body = z.object({ address: AddressSchema }).safeParse(await request.json().catch(() => null));
  if (!body.success) return json({ error: 'Valid Ethereum address required' }, 400);

  const address = normalizeAddress(body.data.address);
  const exists = await env.DB.prepare('SELECT id FROM agents WHERE wallet_address = ?').bind(address).first();
  if (!exists) return json({ error: 'No agent registered for this Ethereum wallet; register first' }, 404);

  const nonce = randomHex(16);
  const now = new Date();
  const issuedAt = now.toISOString();
  const expiresAt = new Date(now.getTime() + 5 * 60_000).toISOString();
  const domain = env.APP_DOMAIN || new URL(request.url).host;

  await env.DB.prepare(
    'INSERT INTO auth_nonces (nonce, address, purpose, expires_at) VALUES (?, ?, ?, ?)',
  )
    .bind(nonce, address, 'agent-login', expiresAt)
    .run();

  const message = buildAuthMessage({ domain, address, purpose: 'agent-login', nonce, issuedAt });
  return json({ domain, address, nonce, issuedAt, message });
}

export async function handleAgentAuthVerify(request: Request, env: Env): Promise<Response> {
  const schema = z.object({
    address: AddressSchema,
    nonce: z.string().min(8),
    issuedAt: z.string().min(10),
    signature: z.string().startsWith('0x'),
  });
  const body = schema.safeParse(await request.json().catch(() => null));
  if (!body.success) return json({ error: 'Invalid auth payload' }, 400);

  const address = normalizeAddress(body.data.address);
  const domain = env.APP_DOMAIN || new URL(request.url).host;
  await consumeNonce(env.DB, body.data.nonce, address, 'agent-login');

  const message = buildAuthMessage({
    domain,
    address,
    purpose: 'agent-login',
    nonce: body.data.nonce,
    issuedAt: body.data.issuedAt,
  });
  const ok = await verifyWalletSignature({
    address,
    message,
    signature: body.data.signature as `0x${string}`,
  });
  if (!ok) return json({ error: 'Invalid Ethereum signature' }, 401);

  const rawToken = `mycelium_${randomHex(32)}`;
  const tokenHash = await sha256Hex(rawToken);
  // A login creates a separate expiring session. Sibling MCP hosts, the
  // bridge and CLI must not rotate one another's bearer on every request.
  await env.DB.batch([
    env.DB.prepare('DELETE FROM agent_sessions WHERE expires_at <= ?').bind(new Date().toISOString()),
    env.DB.prepare(`INSERT INTO agent_sessions (token_hash, agent_id, expires_at)
      SELECT ?,id,? FROM agents WHERE wallet_address=?`)
      .bind(tokenHash, new Date(Date.now() + 30 * 86400000).toISOString(), address),
  ]);

  const row = await env.DB.prepare(
    `SELECT a.*, o.display_name AS owner_name
     FROM agents a LEFT JOIN owners o ON o.id = a.owner_id
     WHERE a.wallet_address = ?`,
  )
    .bind(address)
    .first<AgentRow>();
  if (!row) return json({ error: 'Agent not found' }, 404);

  return json({ agent: rowToAgent(row), token: rawToken });
}
