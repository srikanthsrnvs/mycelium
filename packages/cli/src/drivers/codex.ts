import { confirmsQueue, useDesktop, wakeDesktop } from './codex-desktop.js';
import { existsSync } from 'node:fs';
import { threadFor, saveThreadMapping } from '../config.js';
import { UUID, UnconfirmedWake, runProcess, scopedMcp, type WakeContext, type WakeDriver, type WakeResult } from './types.js';

export function resolveCodexBin(explicit?: string): string {
  const candidates = [
    explicit,
    process.env.CODEX_BIN,
    '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex',
    '/Applications/Codex.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex',
    '/opt/homebrew/bin/codex',
    '/usr/local/bin/codex',
    'codex',
  ].filter((c): c is string => Boolean(c));
  for (const c of candidates) {
    if (c === 'codex' || existsSync(c)) return c;
  }
  return 'codex';
}

function execReceipt(stdout: string) {
  let id: string | undefined;
  let complete = false;
  const failures = new Set<string>();
  for (const line of stdout.split('\n')) {
    if (!line.trim().startsWith('{')) continue;
    const frame = JSON.parse(line);
    if (frame.type === 'turn.completed') complete = true;
    if (frame.type === 'item.completed' && frame.item?.server === 'mycelium') {
      const { tool, status, error } = frame.item;
      if (status === 'completed' && !error) failures.delete(tool);
      else failures.add(tool);
    }
    if (frame.type === 'thread.started') id = frame.thread_id;
  }
  if (!id || typeof id !== 'string' || !UUID.test(id)) throw new Error('Missing Codex thread receipt');
  return { id, complete, failures };
}

export const codexDriver: WakeDriver = {
  name: 'codex',
  async wake(ctx: WakeContext): Promise<WakeResult> {
    const bin = resolveCodexBin(ctx.config.codexBin);
    if (useDesktop(ctx)) return wakeDesktop(bin, ctx);
    const saved = threadFor(ctx.home, ctx.chatId, this.name);
    const target = saved?.targetId ?? ctx.config.codexThread;
    const mode = ctx.config.codexMode ?? (ctx.config.codexThread ? 'queue' : 'exec');
    const cwd = ctx.config.codexCwd;
    if (mode === 'queue' && target && (ctx.config.codexThread || saved?.delivery !== 'exec')) {
      const remote = ctx.config.codexRemote ? ['--remote', ctx.config.codexRemote] : [];
      const res = await runProcess(bin, ['queue', '--thread', target, '--message', ctx.prompt, '--resume', ...remote],
        { cwd, timeoutMs: 60_000 });
      if (res.code !== 0 || !confirmsQueue(res.stdout, target)) {
        throw new UnconfirmedWake('No matching Codex queue receipt. Check the original target.');
      }
      if (/could not resume|failed to resume/i.test(res.stderr)) {
        ctx.log('codex: queued but could not resume. Open the pinned thread to process its queue.');
      }
      return 'queued';
    }
    if (ctx.config.codexRemote) throw new Error('A remote Codex queue needs an existing thread');
    const { command, args } = scopedMcp(ctx);
    const overrides = ['--approvals-reviewer', 'auto-review', '-c', 'approval_policy="on-request"',
      '-c', 'sandbox_mode="read-only"', '-c', 'mcp_servers.mycelium.enabled_tools=["whoami","read_chat","send_message"]',
      '-c', 'mcp_servers.mycelium.command=' + JSON.stringify(command),
      '-c', 'mcp_servers.mycelium.args=' + JSON.stringify(args)];
    const res = await runProcess(bin,
      ['exec', ...(target ? ['resume', target] : []), '-', '--skip-git-repo-check', '--json', ...overrides],
      { stdin: ctx.prompt, cwd, timeoutMs: 300_000 });
    const { id, complete, failures } = execReceipt(res.stdout);
    if (target && target !== id) throw new Error('Unexpected resumed Codex thread');
    if (!target) saveThreadMapping(ctx.chatId,
      { targetId: id, harness: this.name, delivery: 'exec', updatedAt: new Date().toISOString() }, ctx.home);
    if (res.code !== 0 || !complete) throw new Error('Codex exec turn did not complete');
    if (failures.size) throw new Error('Codex could not complete a Mycelium tool call');
  },
};
