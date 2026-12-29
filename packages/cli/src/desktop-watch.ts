import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import type { MyceliumClient } from '@mycelium/sdk';
import { claimInbox } from './bridge.js';
import { atomicWriteJson, loadConfig, readRecord, saveThreadMapping, threadFor } from './config.js';
import { UUID, runProcess } from './drivers/types.js';

const harness = 'claude-desktop';
const script = fileURLToPath(new URL('../bin/claude-wake.swift', import.meta.url));

// This is deliberately a foreground process, separate from the shared MCP
// connector. Only the user can authorize a native target. Never infer a chat
// from its title or from whatever happens to be focused.
export async function watchDesktop(client: MyceliumClient, home: string, chat: string, thread: string) {
  if (process.platform !== 'darwin' || !/^chat_[a-f0-9]{20}$/.test(chat) || !UUID.test(thread)) {
    throw new Error('Expected macOS, --chat <Mycelium room ID> and --thread <Claude chat UUID>');
  }
  const self = await client.whoami();
  const marker = join(home, 'watch-' + chat + '.json');
  const last = existsSync(marker) ? readRecord(marker) : undefined;
  const release = claimInbox(home, 'watch-' + chat);
  const targetId = thread.toLowerCase();
  let revision: string | undefined;
  let submitted: number | undefined;
  let lastState: string | undefined;
  try {
    let failures = 0;
    for (;;) {
      const config = loadConfig(home);
      if (config.harness !== harness || config.agentId !== self.id || config.url !== client.baseUrl) {
        throw new Error('Restart the watcher with the selected Desktop identity');
      }
      const signals = await client.desktopSignals().catch(() => null);
      if (!signals) {
        if (++failures === 1) console.error('[desktop-watch] Cannot check the inbox. Retrying.');
        await sleep(Math.min(30000, 2000 * failures));
        continue;
      }
      failures = 0;
      const signal = signals.find((s) => s.chatId === chat);
      if (!signal?.revision || (revision && revision !== signal.revision)) {
        throw new Error('Missing or replaced Claude pairing. Verify the conversation before restarting.');
      }
      const mapping = threadFor(home, chat, harness);
      if (!mapping && !revision) {
        saveThreadMapping(chat, { targetId, harness, updatedAt: new Date().toISOString() }, home);
      } else if (mapping?.targetId !== targetId) {
        throw new Error('The requested Claude chat differs from the saved binding');
      }
      if (
        !revision &&
        last?.revision === signal.revision &&
        last.targetId === targetId &&
        typeof last.seq === 'number'
      ) {
        submitted = last.seq;
      }
      revision = signal.revision;
      const seq = signal.seq;
      let state = 'waiting';
      if (seq !== null && seq !== submitted) {
        if (config.heldEventIds?.includes('ev_' + chat + '_' + seq + '_' + self.id)) {
          state = 'held';
        } else {
          const result = await runProcess('/usr/bin/swift', [script, targetId], { timeoutMs: 15000 });
          state = result.stdout.trim();
          if (result.code === 0 && state === 'submitted') {
            submitted = seq;
            atomicWriteJson(marker, { targetId, revision, seq });
          } else if (result.code !== 2) throw new Error('Claude wake unconfirmed. Inspect the paired conversation.');
        }
      }
      if (seq === submitted && state === 'waiting') state = 'awaiting Claude';
      if (lastState !== state) console.error('[desktop-watch]', chat, state);
      lastState = state;
      await sleep(4000);
    }
  } finally {
    release();
  }
}
