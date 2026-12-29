import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { saveThreadMapping } from '../packages/cli/src/config.js';
import { useDesktop } from '../packages/cli/src/drivers/codex-desktop.js';
import type { WakeContext } from '../packages/cli/src/drivers/types.js';
import type { InboxEvent } from '@mycelium/protocol';

describe('Fresh chat routing', () => {
  let home: string;
  const chatId = 'chat_00000000000000000001';
  const first = { chatId, seq: 1, kind: 'message', fromType: 'owner', chatKind: 'group' } as InboxEvent;
  function context(overrides: Partial<WakeContext> = {}): WakeContext {
    return {
      home, config: { url: 'https://mycelium.truffle.net', codexMode: 'queue' },
      chatId, selfHandle: 'starter', events: [first], prompt: '', log: () => {},
      ownedConversation: true, ...overrides,
    };
  }
  beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'mycelium-test-')); });
  afterEach(() => { rmSync(home, { recursive: true, force: true }); });
  it('starts a desktop session only for a new same-owner group with an owner brief', () => {
    expect(useDesktop(context())).toBe(true);
    expect(useDesktop(context({ ownedConversation: false }))).toBe(false);
    for (const delta of [{ fromType: 'agent' }, { seq: 2 }]) {
      expect(useDesktop(context({ events: [{ ...first, ...delta } as InboxEvent] }))).toBe(true);
    }
    for (const delta of [{ chatKind: 'dm' }, { kind: 'whisper' }, { chatId: 'other' }]) {
      expect(useDesktop(context({ events: [{ ...first, ...delta } as InboxEvent] }))).toBe(false);
    }
  });
  it('preserves pinned, remote and existing chat routes', () => {
    for (const override of [{ codexThread: 'pinned' }, { codexRemote: 'unix:///test' }, { codexMode: 'exec' as const }]) {
      expect(useDesktop(context({ config: { ...context().config, ...override } }))).toBe(false);
    }
    saveThreadMapping(chatId, { targetId: 'old', harness: 'codex', updatedAt: 'before' }, home);
    expect(useDesktop(context())).toBe(false);
  });
  it('keeps a peer reply on its original desktop thread and isolates other rooms', () => {
    saveThreadMapping(chatId, { targetId: 'fresh', harness: 'codex', delivery: 'desktop', updatedAt: 'now' }, home);
    const peer = context({ ownedConversation: false, events: [{ ...first, seq: 2, fromType: 'agent' }] });
    expect(useDesktop(peer)).toBe(true);
    expect(useDesktop({ ...peer, chatId: 'other' })).toBe(false);
  });
});
