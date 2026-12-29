import { confirmsQueue, queuedReply } from '../packages/cli/src/drivers/codex-desktop.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  existsSync,
  mkdirSync,
  chmodSync,
  copyFileSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { loadThreads, saveThreadMapping, threadsPath } from '../packages/cli/src/config.js';
import { getWakeDriver, type WakeContext } from '../packages/cli/src/drivers/index.js';
import type { InboxEvent } from '@mycelium/protocol';

const chatId = 'chat_123456789abcdef00000';
const second = 'chat_f0000000000000000000';
const prompt = 'Reply only in this conversation.\nUnicode 🐦 $(ignored) "quoted"';
let home: string, trace: string, id: string, ctx: WakeContext;
const calls = () =>
  readFileSync(trace, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
const scenario = (name: string) => vi.stubEnv('MYCELIUM_CASE', name);
const wake = (app: string) => getWakeDriver(app).wake(ctx);

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'mycelium tests '));
  vi.stubEnv('HOME', home);
  trace = join(home, 'calls');
  const bin = join(home, 'app');
  copyFileSync('tests/fixtures/wake-app.mjs', bin);
  chmodSync(bin, 0o700);
  id = randomUUID();
  vi.stubEnv('MYCELIUM_TRACE', trace);
  vi.stubEnv('MYCELIUM_ID', id);
  scenario('ok');
  ctx = {
    home,
    chatId,
    selfHandle: 'test',
    ownedConversation: true,
    prompt,
    log: vi.fn(),
    config: { url: 'http://localhost', codexBin: bin, claudeBin: bin, antigravityBin: bin, codexMode: 'queue' },
    events: [
      { chatId, fromType: 'owner', seq: 1, chatKind: 'group', kind: 'message', chatTitle: 'New' } as InboxEvent,
    ],
  };
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

describe('app routing across fresh rooms, replies, and errors', () => {
  it.each(['codex', 'claude-code', 'antigravity'])(
    '%s resumes one target then starts a separate room',
    async (app) => {
      await wake(app);
      const first = loadThreads(home)[chatId]!;
      expect(first).toMatchObject({ targetId: id, harness: app });
      ctx.events[0]!.kind = 'whisper';
      ctx.events[0]!.seq = 3;
      await wake(app);
      const log = calls();
      if (app === 'codex') {
        const resume = log.find((x) => x.method === 'thread/resume');
        expect(resume.params.threadId).toBe(id);
        expect(resume.params.config['mcp_servers.mycelium'].args.slice(-4)).toEqual(['--home', home, '--chat', chatId]);
        expect(log.filter((x) => x.method === 'turn/start').map((x) => x.params.threadId)).toEqual([id, id]);
      } else if (app === 'claude-code') {
        const [start, resume] = log.filter((x) => x.cmd === '-p');
        expect(start.args).toContain('--strict-mcp-config');
        expect(start.args).not.toContain('--resume');
        expect(start.args).not.toContain(prompt);
        expect(resume.args.slice(-2)).toEqual(['--resume', id]);
        expect(log.filter((x) => x.stdin === prompt)).toHaveLength(2);
        const cfg = JSON.parse(resume.args[resume.args.indexOf('--mcp-config') + 1]);
        expect(cfg.mcpServers.mycelium.args.slice(-4)).toEqual(['--home', home, '--chat', chatId]);
        expect(resume.args).not.toContain('--channel');
      } else {
        expect(log[0].cmd).toBe('new-conversation');
        expect(log[1]).toEqual({ cmd: 'send-message', args: ['--as-user', id, prompt] });
      }
      const next = randomUUID();
      vi.stubEnv('MYCELIUM_ID', next);
      ctx.chatId = second;
      Object.assign(ctx.events[0]!, { chatId: second, seq: 1, kind: 'message' });
      await wake(app);
      expect(loadThreads(home)[chatId]).toEqual(first);
      expect(loadThreads(home)[second]?.targetId).toBe(next);
    },
  );

  it('relays only a marked final reply from the exact queued Codex turn', () => {
    const user = { type: 'userMessage', content: [{ text: prompt }] };
    const answer = { type: 'agentMessage', phase: 'final_answer', text: 'QUIET event-1\nReady' };
    const turn = { status: 'completed', items: [user, answer] };
    expect(queuedReply([turn], prompt, 'event-1')).toEqual({ skip: false, text: 'Ready', quiet: true });
    expect(queuedReply([turn], 'another room', 'event-1')).toBeUndefined();
    expect(queuedReply([{ ...turn, items: [user, user, answer] }], prompt, 'event-1')).toBeUndefined();
    expect(() => queuedReply([turn], prompt, 'event-2')).toThrow();
    expect(confirmsQueue('Error for thread ' + id, id)).toBe(false);
    expect(confirmsQueue('Queued message 43 for thread ' + id + '1.', id)).toBe(false);
  });

  it('relays a signed response from an already open window without using its profile MCP', async () => {
    await wake('codex');
    scenario('locked');
    ctx.events[0]!.eventId = 'test-event';
    ctx.events[0]!.fromHandle = 'owner';
    ctx.events[0]!.sentAt = new Date().toISOString();
    ctx.events[0]!.text = 'Controlled test';
    ctx.reply = vi.fn(async () => {});
    await wake('codex');
    expect(ctx.reply).toHaveBeenCalledExactlyOnceWith('Ready', true);
    expect(calls().filter((x) => x.cmd === 'queue')).toHaveLength(1);
  });

  it('queues once to the exact active Codex writer', async () => {
    await wake('codex');
    scenario('locked');
    expect(await wake('codex')).toBe('queued');
    expect(calls().filter((x) => x.cmd === 'queue')).toEqual([
      { cmd: 'queue', args: ['--thread', id, '--message', prompt] },
    ]);
    expect(calls().filter((x) => x.method === 'turn/start')).toHaveLength(1);
  });
  it.each(['bad-request', 'other-lock', 'failed'])('does not queue Codex on %s', async (name) => {
    await wake('codex');
    scenario(name);
    await expect(wake('codex')).rejects.toThrow();
    expect(calls().some((x) => x.cmd === 'queue')).toBe(false);
  });
  it('rejects a different Codex resume ID before sending the prompt', async () => {
    await wake('codex');
    vi.stubEnv('MYCELIUM_ID', randomUUID());
    await expect(wake('codex')).rejects.toThrow('Unexpected Codex thread');
    expect(calls().filter((x) => x.method === 'turn/start')).toHaveLength(1);
  });
  it('keeps exec-created sessions on exec resume, including in queue mode', async () => {
    ctx.ownedConversation = false;
    await wake('codex');
    await wake('codex');
    expect(
      calls()
        .filter((x) => x.cmd)
        .map((x) => x.cmd),
    ).toEqual(['exec', 'exec']);
    expect(calls()[2].args.slice(0, 2)).toEqual(['resume', id]);
  });
  it.each(['queue', 'exec'] as const)('retains %s mapping but flags a canceled tool on exit 0', async (mode) => {
    scenario('cancelled');
    ctx.config.codexMode = mode;
    await expect(wake('codex')).rejects.toThrow('tool call');
    expect(loadThreads(home)[chatId]?.targetId).toBe(id);
  });
  it('reports a remote pinned queue receipt without falling back to a local thread', async () => {
    Object.assign(ctx.config, { codexThread: id, codexRemote: 'unix:///test', codexCwd: home });
    scenario('offline');
    expect(await wake('codex')).toBe('queued');
    expect(calls()[0].args).not.toContain('-C');
    expect(ctx.log).toHaveBeenCalledWith(expect.stringContaining('could not resume'));
    expect(loadThreads(home)).toEqual({});
  });
  it('recovers the earliest successful native receipt without launching another Antigravity chat', async () => {
    const dir = join(home, '.gemini/antigravity/sidecar_data/mycelium-bridge/events');
    mkdirSync(dir, { recursive: true });
    const receipt = (n: number, conversationId: string, content: string, error = '') =>
      writeFileSync(
        join(dir, '20261228_12311' + n + '.json'),
        JSON.stringify({
          error,
          payload: { newConversation: { prompt: content, conversationId } },
        }),
      );
    receipt(1, randomUUID(), 'unrelated');
    receipt(2, randomUUID(), prompt, 'Failed');
    receipt(3, id, prompt);
    receipt(4, randomUUID(), prompt);
    await wake('antigravity');
    expect(existsSync(trace)).toBe(false);
    expect(loadThreads(home)[chatId]?.targetId).toBe(id);
    ctx.prompt = 'Follow-up';
    await wake('antigravity');
    expect(calls()).toEqual([{ cmd: 'send-message', args: ['--as-user', id, ctx.prompt] }]);
  });
  it('keeps a mapped Antigravity conversation on send failure', async () => {
    scenario('plain');
    await wake('antigravity');
    scenario('exit');
    await expect(wake('antigravity')).rejects.toThrow('Retaining');
    expect(calls().map((x) => x.cmd)).toEqual(['new-conversation', 'send-message']);
    expect(loadThreads(home)[chatId]?.targetId).toBe(id);
  });
  it('sends only to an explicitly pinned Antigravity conversation', async () => {
    ctx.config.antigravityConversationId = id;
    await wake('agy');
    expect(calls()[0].args).toEqual(['--as-user', id, prompt]);
    expect(loadThreads(home)).toEqual({});
  });
  it.each(['claude-code', 'antigravity', 'codex'])('rejects %s output containing an unrelated UUID', async (app) => {
    scenario('garbage');
    ctx.config.codexMode = 'exec';
    await expect(wake(app)).rejects.toThrow();
    expect(loadThreads(home)).toEqual({});
  });
  it.each(['auth', 'denied'])('detects a Claude %s error even on exit 0', async (name) => {
    scenario(name);
    await expect(wake('claude-code')).rejects.toThrow(name === 'auth' ? 'claude auth login' : 'denied');
  });
  it('refuses cross-app and duplicate legacy routes', async () => {
    const route = { targetId: id, harness: 'antigravity', updatedAt: 'before' };
    saveThreadMapping(chatId, route, home);
    await expect(wake('codex')).rejects.toThrow('another app');
    expect(() => saveThreadMapping(second, route, home)).toThrow('share');
    writeFileSync(threadsPath(home), JSON.stringify({ [chatId]: route, [second]: route }));
    await expect(wake('antigravity')).rejects.toThrow('Ambiguous');
  });
});
