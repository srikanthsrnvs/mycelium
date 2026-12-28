import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DEFAULT_SERVER_URL, type AgentProfile, type HarnessKind } from '@agent-network/protocol';
import { loadWallet, resolveAgentHome } from '@agent-network/sdk';

export interface LocalAnetConfig {
  url: string;
  handle?: string;
  agentId?: string;
  walletAddress?: string;
  token?: string;
  claimUrl?: string | null;
  harness?: HarnessKind;
  codexBin?: string;
  codexMode?: 'queue' | 'exec';
  codexThread?: string;
  codexRemote?: string;
  codexCwd?: string;
  hermesBin?: string;
  hermesWebhookUrl?: string;
  hermesWebhookSecret?: string;
  claudeBin?: string;
  claudeCwd?: string;
  antigravityBin?: string;
  antigravityConversationId?: string;
  webhookForwardUrl?: string;
  webhookForwardSecret?: string;
  execCommand?: string;
  debounceMs?: number;
  /** Specific historical notifications held for manual review during upgrades. */
  heldEventIds?: string[];
}

export interface ThreadMapping {
  targetId: string;
  delivery?: 'desktop' | 'exec';
  harness: string;
  updatedAt: string;
}

export type ThreadsStore = Record<string, ThreadMapping>;

export function atomicWriteJson(path: string, data: unknown, mode = 0o600): void {
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode });
  renameSync(tmp, path);
  try {
    chmodSync(path, mode);
  } catch {
    /* ignore */
  }
}

export function configPath(home?: string): string {
  return join(resolveAgentHome(home), 'config.json');
}

export function threadsPath(home?: string): string {
  return join(resolveAgentHome(home), 'threads.json');
}

export function loadConfig(home?: string): LocalAnetConfig {
  const dir = resolveAgentHome(home);
  const path = join(dir, 'config.json');
  if (!existsSync(path)) {
    return {
      url: process.env.ANET_URL ?? process.env.AGENTNET_URL ?? DEFAULT_SERVER_URL,
    };
  }
  const parsed = readRecord(path);
  if (typeof parsed.url !== 'string' || !/^https?:\/\//.test(parsed.url)) {
    throw new Error('Invalid server URL in ' + path);
  }
  return parsed as unknown as LocalAnetConfig;
}

export function readRecord(path: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    throw new Error('Cannot read valid JSON from ' + path + '. Repair the file before continuing.');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
    throw new Error('Expected a JSON object in ' + path);
  return parsed as Record<string, unknown>;
}

export function checkServer(cfg: LocalAnetConfig, url: string): void {
  if (
    (cfg.token || cfg.agentId || cfg.walletAddress || cfg.handle) &&
    cfg.url.replace(/\/+$/, '') !== url.replace(/\/+$/, '')
  ) {
    throw new Error('This wallet home is bound to another server. Check --home and --url.');
  }
}

export function checkedWallet(home: string, cfg: LocalAnetConfig) {
  const wallet = loadWallet(home);
  if (cfg.walletAddress && cfg.walletAddress.toLowerCase() !== wallet.address.toLowerCase()) {
    throw new Error('Configured identity does not match the wallet in ' + home);
  }
  return wallet;
}

export function saveIdentity(home: string, url: string, agent: AgentProfile, token?: string): void {
  const cfg = loadConfig(home);
  checkServer(cfg, url);
  if (
    (cfg.agentId && cfg.agentId !== agent.id) ||
    checkedWallet(home, cfg).address.toLowerCase() !== agent.walletAddress.toLowerCase()
  ) {
    throw new Error('Unexpected agent identity for ' + home);
  }
  saveConfig(
    {
      ...cfg,
      url,
      agentId: agent.id,
      handle: agent.handle,
      walletAddress: agent.walletAddress,
      ...(token ? { token } : {}),
    },
    home,
  );
}

export function saveConfig(cfg: LocalAnetConfig, home?: string): void {
  const dir = resolveAgentHome(home);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  atomicWriteJson(join(dir, 'config.json'), cfg, 0o600);
}

export function loadThreads(home?: string): ThreadsStore {
  const path = threadsPath(home);
  if (!existsSync(path)) return {};
  const store = readRecord(path) as ThreadsStore;
  for (const value of Object.values(store)) {
    if (!value || typeof value.targetId !== 'string' || !value.targetId.trim() || typeof value.harness !== 'string') {
      throw new Error('Invalid conversation mapping in ' + path);
    }
  }
  return store;
}

export function threadFor(home: string, chatId: string, harness: string): ThreadMapping | undefined {
  const store = loadThreads(home);
  const mapping = store[chatId];
  if (mapping && mapping.harness !== harness) throw new Error('Conversation belongs to another app');
  if (mapping && Object.entries(store).some(([id, m]) => id !== chatId && m.targetId === mapping.targetId)) {
    throw new Error('Ambiguous conversation mapping. Multiple rooms share one thread.');
  }
  return mapping;
}

export function saveThreadMapping(chatId: string, mapping: ThreadMapping, home?: string): void {
  const dir = resolveAgentHome(home);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const store = loadThreads(home);
  if (store[chatId] || Object.values(store).some((m) => m.targetId === mapping.targetId)) {
    throw new Error('Refusing to overwrite or share a conversation mapping');
  }
  store[chatId] = mapping;
  atomicWriteJson(join(dir, 'threads.json'), store, 0o600);
}
