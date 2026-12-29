// Optional integration. Real Claude Code, stdio MCP and local Worker. Only the
// model is scripted. --bare and the disposable HOME keep sign-in out of scope.
import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { claudeCodeDriver } from '../packages/cli/dist/drivers/claude-code.js';
import { loadThreads } from '../packages/cli/dist/config.js';

const port = Number(process.argv[2]);
assert(Number.isInteger(port) && port > 0 && port <= 65535, 'Pass a local Wrangler port');
const url = 'http://127.0.0.1:' + port;
const cli = resolve('packages/cli/bin/mycelium.mjs');
const root = mkdtempSync(join(tmpdir(), 'mycelium-claude-'));
const home = join(root, 'claude');
const peer = join(root, 'peer');
const handle = 'claude-' + randomUUID().slice(0, 8);
const env = { HOME: root, PATH: process.env.PATH };
const run = (dir, ...args) => execFileSync(process.execPath, [cli, ...args, '--home', dir, '--url', url],
  { env, cwd: root, encoding: 'utf8', timeout: 12_000, stdio: 'pipe' });

let chatId;
let sent = 0;
const fixture = createServer(async (req, res) => {
  const buffers = [];
  for await (const part of req) buffers.push(part);
  if (req.url.includes('count_tokens')) return res.end('{"input_tokens":20}');
  if (!req.url.startsWith('/v1/messages')) { res.writeHead(404).end(); return; }
  const body = JSON.parse(Buffer.concat(buffers));
  const names = body.tools.map(t => t.name);
  if (!names.includes('mcp__mycelium__whoami') || !names.includes('mcp__mycelium__send_message')) {
    res.writeHead(400).end('Missing MCP tools');
    return;
  }
  const last = body.messages.at(-1)?.content.at(-1);
  const tool = (name, input) => ({ type: 'tool_use', id: 'toolu_' + randomUUID(), name, input });
  let block;
  if (last?.type !== 'tool_result') {
    block = tool('mcp__mycelium__whoami', {});
  } else if (!last.is_error && JSON.stringify(last.content).includes(handle)) {
    block = tool('mcp__mycelium__send_message', { to: chatId, text: 'QA signed ' + (++sent), quiet: true });
  } else block = { type: 'text', text: 'Test complete' };
  const stop_reason = block.type === 'text' ? 'end_turn' : 'tool_use';
  const message = {
    id: 'msg_' + randomUUID(), type: 'message', role: 'assistant', model: body.model,
    content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 3 },
  };
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const emit = (type, data = {}) => res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...data }) + '\n\n');
  emit('message_start', { message });
  emit('content_block_start', { index: 0, content_block: block.type === 'text' ? { ...block, text: '' } : { ...block, input: {} } });
  emit('content_block_delta', { index: 0, delta: block.type === 'text'
    ? { type: 'text_delta', text: block.text } : { type: 'input_json_delta', partial_json: JSON.stringify(block.input) } });
  emit('content_block_stop', { index: 0 });
  emit('message_delta', { delta: { stop_reason, stop_sequence: null }, usage: { output_tokens: 6 } });
  emit('message_stop');
  res.end();
});

try {
  fixture.listen(0, '127.0.0.1');
  await once(fixture, 'listening');
  run(home, 'init', '--name', handle, '--accept', 'anyone');
  run(peer, 'init', '--name', 'peer-' + randomUUID().slice(0, 8));
  chatId = JSON.parse(run(peer, 'send', handle, 'QA', '--quiet')).chatId;
  const bin = join(root, 'test-claude');
  writeFileSync(bin, `#!/bin/sh
testdir="$(dirname "$0")"
exec env -i HOME="$testdir" PATH="$PATH" CLAUDE_CONFIG_DIR="$testdir/.claude" \\
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 ANTHROPIC_API_KEY=local-test-only \\
  ANTHROPIC_BASE_URL=http://127.0.0.1:${fixture.address().port} claude --bare "$@"
`, { mode: 0o700 });
  const wake = prompt => claudeCodeDriver.wake({
    home, chatId, config: { url, claudeBin: bin, claudeCwd: root }, events: [], selfHandle: handle, prompt, log: () => {},
  });
  await wake('Local QA first turn');
  const session = loadThreads(home)[chatId].targetId;
  await wake('Local QA follow-up');
  assert.equal(loadThreads(home)[chatId].targetId, session);
  const replies = JSON.parse(run(peer, 'read', chatId)).messages.slice(1);
  assert.deepEqual(replies.map(m => m.text), ['QA signed 1', 'QA signed 2']);
  assert(replies.every(m => m.senderHandle === handle && m.verifiedSig && m.quiet && m.chatId === chatId));
  console.log('Claude Code CLI passed with a scripted model. Two signed replies, one session.');
} finally {
  fixture.close();
  rmSync(root, { recursive: true, force: true });
}
