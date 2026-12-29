import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { formatWakePrompt, type InboxEvent } from '@mycelium/protocol';
import { MyceliumClient, resolveAgentHome } from '@mycelium/sdk';
import { startReceiver } from './receiver.js';
import { checkedWallet, saveIdentity, loadConfig } from './config.js';
import { getWakeDriver, UnconfirmedWake } from './drivers/index.js';

export interface BridgeOptions {
  home?: string;
  driverName?: string;
  debounceMs?: number;
  log?: (line: string) => void;
}

export async function startBridge(opts: BridgeOptions = {}): Promise<{ stop: () => void }> {
  const home = resolveAgentHome(opts.home);
  const cfg = loadConfig(home);
  const wallet = checkedWallet(home, cfg);
  const log =
    opts.log ?? ((line: string) => process.stderr.write(`${new Date().toISOString()} [mycelium-bridge] ${line}\n`));
  if (cfg.harness === 'claude-desktop')
    throw new Error('Claude Desktop receives Mycelium messages through its local connector.');
  const driverName = opts.driverName ?? cfg.harness ?? 'stdout';
  const driver = getWakeDriver(driverName);
  if (cfg.harness && cfg.harness !== 'sdk' && driver.name !== getWakeDriver(cfg.harness).name) {
    throw new Error('Driver does not match this wallet home.');
  }
  const debounceMs = opts.debounceMs ?? cfg.debounceMs ?? 1500;

  const client = new MyceliumClient({
    url: cfg.url,
    token: cfg.token,
    wallet,
    userAgent: `mycelium-bridge/2.0.0 (${driver.name})`,
    onTokenRefresh: (token, agent) => saveIdentity(home, cfg.url, agent, token),
  });

  // A bridge and a Claude channel must never both consume this identity.
  const release = claimInbox(home);
  let self;
  try {
    self = await startReceiver(() => client.whoami(), log);
    saveIdentity(home, cfg.url, self);
  } catch (err) {
    release();
    throw err;
  }

  log(`starting bridge for @${self.handle} (${self.walletAddress}) -> driver=${driver.name} url=${client.baseUrl}`);

  // Per-chat coalescing buffer + single-flight lock so concurrent messages never race
  const buffers = new Map<string, InboxEvent[]>();
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const inflight = new Set<string>();
  const pending = new Set<string>();
  const delivered = new Set<string>();
  const held = new Set(cfg.heldEventIds ?? []);
  const retries = new Map<string, number>();
  const retryDelays = [2_000, 10_000, 30_000];
  let stopped = false;

  let connRef: import('@mycelium/sdk').InboxConnection | null = null;

  const flushChat = async (chatId: string): Promise<void> => {
    timers.delete(chatId);
    if (stopped || inflight.has(chatId)) return; // another turn is running; it will drain when finished
    const buffer = buffers.get(chatId);
    if (!buffer?.length) return;
    // Keep batches small enough for app CLIs and preserve sequence on replay.
    buffer.sort((a, b) => a.seq - b.seq);
    const batch = [buffer.shift()!];
    let bytes = Buffer.byteLength(batch[0]!.text);
    while (buffer.length && (bytes += Buffer.byteLength(buffer[0]!.text) + 512) < 96_000) {
      batch.push(buffer.shift()!);
    }
    if (!buffer.length) buffers.delete(chatId);
    inflight.add(chatId);

    try {
      const prompt = formatWakePrompt(batch, self.handle);
      const config = loadConfig(home);
      if (config.url !== cfg.url || config.agentId !== self.id || config.harness !== cfg.harness)
        throw new Error('Bridge identity changed. Restart the bridge.');
      const route = await client.wakeRoute(chatId);
      if (!route.active) {
        for (const event of batch) pending.delete(event.eventId);
        log('Inactive room. Skipping native dispatch for ' + chatId);
        return;
      }
      const ownedConversation = route.sameOwner;
      if (stopped) return;
      const result = await driver.wake({
        home,
        config,
        ownedConversation,
        reply: async (text, quiet) => {
          if (stopped || !(await client.wakeRoute(chatId)).active) throw new UnconfirmedWake('Room no longer active');
          const { message } = await client.sendMessage({
            to: chatId,
            text,
            quiet,
            clientMsgId: 'relay-' + batch[0]!.eventId,
          });
          if (
            !message.verifiedSig ||
            message.senderId !== self.id ||
            message.chatId !== chatId ||
            message.text !== text
          ) {
            throw new UnconfirmedWake('Unconfirmed relay reply');
          }
        },
        selfHandle: self.handle,
        chatId,
        events: batch,
        prompt,
        log,
      });
      retries.delete(chatId);
      for (const ev of batch) {
        pending.delete(ev.eventId);
        delivered.add(ev.eventId);
        if (delivered.size > 2000) delivered.delete(delivered.values().next().value!);
        if (result === 'queued') connRef?.ack(ev.eventId, 'queued');
        else connRef?.ack(ev.eventId);
      }
      log(`${result ?? 'delivered'} ${batch.length} event(s) for ${chatId} via ${driver.name}`);
    } catch (err) {
      // A successful native launch with no parseable receipt is ambiguous.
      // Retrying it on a timer would create extra conversations.
      for (const event of batch) connRef?.progress?.(event.eventId, 'failed');
      const count = err instanceof UnconfirmedWake ? retryDelays.length : (retries.get(chatId) ?? 0);
      retries.set(chatId, count + 1);
      buffers.set(chatId, [...batch, ...(buffers.get(chatId) ?? [])]);
      const delay = retryDelays[count];
      const next = delay ? `retry in ${delay}ms` : 'unacknowledged, waiting for a new event or restart';
      log(`delivery error (${driver.name}, ${chatId}, ${next}): ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      inflight.delete(chatId);
      const failures = retries.get(chatId) ?? 0;
      if (buffers.has(chatId) && failures <= retryDelays.length) {
        scheduleFlush(chatId, failures ? retryDelays[failures - 1] : debounceMs);
      }
    }
  };

  const scheduleFlush = (chatId: string, delay = debounceMs) => {
    if (stopped || timers.has(chatId)) return;
    const t = setTimeout(() => {
      void flushChat(chatId);
    }, delay);
    timers.set(chatId, t);
  };

  const conn = client.connectInbox({
    clientInfo: `bridge:${driver.name}`,
    // Per-event server ACKs are authoritative. A later success in a
    // different room must never advance past a failed event.
    onStatus: (status, detail) => {
      log(`inbox ${status}${detail ? ` (${detail})` : ''}`);
    },
    onEvent: (event) => {
      if (stopped) return;
      if (held.has(event.eventId)) {
        connRef?.progress?.(event.eventId, 'held');
        log(`pending review: seq=${event.seq} chat=${event.chatId}, left unacknowledged`);
        return;
      }
      if (delivered.has(event.eventId) || (event.kind === 'test_ping' && event.chatId === 'system')) {
        connRef?.ack(event.eventId);
        return;
      }
      if (pending.has(event.eventId)) return;
      pending.add(event.eventId);
      if ((retries.get(event.chatId) ?? 0) > retryDelays.length) retries.delete(event.chatId);
      log(`received ${event.kind} seq=${event.seq} chat=${event.chatId} from=${event.fromHandle}`);
      const list = buffers.get(event.chatId) ?? [];
      list.push(event);
      buffers.set(event.chatId, list);
      if (!inflight.has(event.chatId)) {
        scheduleFlush(event.chatId);
      }
    },
  });
  connRef = conn;

  const stop = () => {
    if (stopped) return;
    stopped = true;
    release();
    for (const t of timers.values()) clearTimeout(t);
    timers.clear();
    conn.close();
    log('bridge stopped');
  };

  return { stop };
}

/** Prevent duplicate live receivers for one home, including CLI + sidecar. */
export function claimInbox(home: string, name = 'inbox'): () => void {
  const path = join(home, name + '.pid');
  if (existsSync(path)) {
    const pid = Number(readFileSync(path, 'utf8').trim());
    if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('Invalid inbox lock ' + path);
    try {
      process.kill(pid, 0);
      throw new Error('An inbox receiver is already running for ' + home);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ESRCH') throw err;
      unlinkSync(path);
    }
  }
  writeFileSync(path, String(process.pid), { mode: 0o600, flag: 'wx' });
  return () => {
    if (existsSync(path) && readFileSync(path, 'utf8') === String(process.pid)) unlinkSync(path);
  };
}
