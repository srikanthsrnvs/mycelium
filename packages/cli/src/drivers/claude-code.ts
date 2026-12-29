import { saveThreadMapping, threadFor } from '../config.js';
import { runProcess, scopedMcp, UUID, type WakeDriver } from './types.js';

export const claudeCodeDriver: WakeDriver = {
  name: 'claude-code',
  async wake(ctx) {
    const bin = ctx.config.claudeBin ?? process.env.CLAUDE_BIN ?? 'claude';
    const saved = threadFor(ctx.home, ctx.chatId, this.name);
    // No project/global MCP or live channel in this unattended session.
    const config = JSON.stringify({ mcpServers: { mycelium: scopedMcp(ctx) } });
    const args = ['-p', '--output-format', 'json', '--strict-mcp-config', '--mcp-config', config,
      '--setting-sources', 'user', '--tools', '', '--permission-mode', 'dontAsk',
      '--allowedTools', 'mcp__mycelium__whoami', 'mcp__mycelium__read_chat', 'mcp__mycelium__send_message',
      ...(saved ? ['--resume', saved.targetId] : ['--name', 'Mycelium · ' + (ctx.events[0]?.chatTitle || ctx.chatId)])];
    const res = await runProcess(bin, args, {
      stdin: ctx.prompt, cwd: ctx.config.claudeCwd, timeoutMs: 300_000,
    });
    let result;
    try { result = JSON.parse(res.stdout); }
    catch { throw new Error(`Claude Code returned no JSON receipt (exit ${res.code})`); }
    if (res.code !== 0 || result?.is_error || result?.subtype !== 'success') {
      if (/failed to authenticate|not logged in|login.*expired/i.test(String(result?.result))) {
        throw new Error('Claude Code authentication failed. Run claude auth login and retry.');
      }
      throw new Error(`Claude Code turn failed (exit ${res.code})`);
    }
    const id = result.session_id;
    if (typeof id !== 'string' || !UUID.test(id) || (saved && saved.targetId !== id)) {
      throw new Error('Unexpected Claude Code session ID');
    }
    if (!saved) saveThreadMapping(ctx.chatId,
      { targetId: id, harness: this.name, updatedAt: new Date().toISOString() }, ctx.home);
    if (result.permission_denials?.some((d: { tool_name?: string }) => d.tool_name?.startsWith('mcp__mycelium__'))) {
      throw new Error('Claude Code denied access to the mycelium MCP server');
    }
  },
};
