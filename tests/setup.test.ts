import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createServer, type Server } from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { loadOrCreateWallet } from '@mycelium/sdk';
import { loadConfig, loadThreads, saveConfig, threadsPath } from '../packages/cli/src/config.js';
import { runProcess } from '../packages/cli/src/drivers/types.js';

const cli = resolve('packages/cli/bin/mycelium.mjs');
const room = 'chat_abcdef12345678901234';
let root: string, home: string, env: Record<string, string>, server: Server, url: string;
let registered: { id: string; handle: string; walletAddress: string } | undefined;
let requests: string[];
const call = (args: string[], extra = {}) =>
  runProcess(process.execPath, [cli, ...args, '--home', home], {
    env: { ...env, ...extra },
    cwd: root,
    timeoutMs: 8000,
  });
const init = () => call(['init', '--url', url, '--name', 'alice']);
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'mycelium setup & '));
  home = join(root, 'alice');
  env = { HOME: root, PATH: process.env.PATH!, MYCELIUM_URL: 'http://127.0.0.1:1' };
  registered = undefined;
  requests = [];
  server = createServer(async (req, res) => {
    const path = req.url!;
    requests.push(path);
    const parts: Buffer[] = [];
    for await (const b of req) parts.push(b);
    const body = JSON.parse(Buffer.concat(parts).toString() || '{}');
    const reply = (data: unknown, code = 200) => {
      res.writeHead(code, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(data));
    };
    if (path === '/api/auth/agent/challenge' && !registered) {
      return reply({ error: 'No agent registered for this Ethereum wallet; register first' }, 404);
    }
    if (path.endsWith('/challenge'))
      return reply({ domain: 'localhost', nonce: 'demo_123456', issuedAt: new Date().toISOString() });
    if (path === '/api/agents/register') {
      registered = { id: 'agt_a', handle: body.handle, walletAddress: body.address };
      return reply({ agent: registered, token: 'local-secret', openUrl: url + '/open/private' }, 201);
    }
    if (path === '/api/auth/agent/verify') return reply({ agent: registered, token: 'local-secret' });
    if (path === '/api/invites/check' && body.chatId === room) return reply({ chatId: room });
    if (req.headers.authorization !== 'Bearer local-secret') return reply({ error: 'Expired' }, 401);
    if (path === '/api/agents/me') return reply({ agent: registered });
    if (path === '/api/agents/open-link') return reply({ openUrl: url + '/open/new' });
    if (path === '/api/chats/' + room + '/messages' && body.signature && body.quiet) {
      return reply({ chat: { id: room }, message: { seq: 2, verifiedSig: true } });
    }
    return reply({ error: 'unexpected request' }, 404);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw Error();
  url = 'http://127.0.0.1:' + addr.port;
});
afterEach(() => {
  server.closeAllConnections();
  server.close();
  rmSync(root, { recursive: true, force: true });
});

describe('identity setup and discovery', () => {
  it('waits for a complete invitation across a slow pipe, without creating a wallet', async () => {
    const child = spawn(process.execPath, [cli, 'check-invite', '-', '--url', url], { cwd: root, env });
    const ended = once(child, 'close');
    const output: Buffer[] = [];
    child.stdout.on('data', chunk => output.push(chunk));
    child.stdin.write('Mycelium-Invite: ' + room);
    await new Promise(resolve => setTimeout(resolve, 750));
    child.stdin.end(' join_' + 'a'.repeat(64) + '\r\n');
    expect((await ended)[0]).toBe(0);
    expect(JSON.parse(Buffer.concat(output).toString()).chatId).toBe(room);
    expect(requests).toEqual(['/api/invites/check']);
    expect(existsSync(home)).toBe(false);
  });

  it.each([['whoami'], ['bridge', '--driver', 'claude-code'], ['mcp'], ['web']])(
    '%s never generates a wallet',
    async (...args) => {
      const result = await call(args);
      expect(result.code).not.toBe(0);
      expect(existsSync(home)).toBe(false);
      expect(requests).toEqual([]);
    },
  );
  it('registers once, reuses the wallet, and does not overwrite a different handle or URL', async () => {
    expect((await init()).code).toBe(0);
    const cfg = loadConfig(home);
    const same = await init();
    expect(same.stdout).toContain('/open/new');
    expect(loadConfig(home)).toEqual(cfg);
    expect(requests.filter((s) => s.endsWith('/register'))).toHaveLength(1);
    expect((await call(['init', '--name', 'bob'])).code).toBe(1);
    expect((await call(['whoami', '--url', url + '/another'])).code).toBe(1);
    expect((await call(['config', '--url', url + '/another'])).code).toBe(1);
    expect(loadConfig(home)).toEqual(cfg);
    rmSync(join(home, 'key'));
    expect((await init()).code).toBe(1);
    expect(existsSync(join(home, 'key'))).toBe(false);
  });
  it('holds only events belonging to the selected home and releases them explicitly', async () => {
    await init();
    const id = 'ev_' + room + '_17_agt_a';
    expect((await call(['config', '--hold-events', id])).code).toBe(0);
    expect(loadConfig(home).heldEventIds).toEqual([id]);
    expect((await call(['config', '--hold-events', id + 'b'])).code).toBe(1);
    expect((await call(['config', '--release-held'])).code).toBe(0);
    expect(loadConfig(home).heldEventIds).toBeUndefined();
  });
  it('recovers an interrupted setup with the unregistered key', async () => {
    const w = loadOrCreateWallet(home);
    expect((await init()).code).toBe(0);
    expect(loadConfig(home).walletAddress).toBe(w.address);
    expect(requests[0]).toBe('/api/auth/agent/challenge');
  });
  it('refreshes a stale token only for its wallet, preserving settings and excluding ambient credentials', async () => {
    await init();
    const cfg = loadConfig(home);
    saveConfig({ ...cfg, token: 'old', debounceMs: 600 }, home);
    const res = await call(['whoami'], { MYCELIUM_TOKEN: 'different' });
    expect(res.code).toBe(0);
    expect(loadConfig(home)).toEqual({ ...cfg, debounceMs: 600 });
    expect(requests.filter((x) => x.endsWith('/verify'))).toHaveLength(1);
    saveConfig({ ...cfg, walletAddress: '0xwrong' }, home);
    expect((await call(['whoami'])).stderr).toContain('does not match');
  });
  it('redacts the private link, token and webhook secrets in config output', async () => {
    saveConfig({ url, token: 'do-not-print', claimUrl: 'private', hermesWebhookSecret: 'sensitive' }, home);
    const result = await call(['config']);
    expect(JSON.parse(result.stdout)).toEqual({ url });
  });
  it.each(['{', 'null', '[]', '{"room":{}}'])('never replaces a malformed store %s', async (raw) => {
    mkdirSync(home);
    writeFileSync(threadsPath(home), raw);
    writeFileSync(join(home, 'config.json'), raw);
    expect(() => loadThreads(home)).toThrow();
    expect((await init()).code).toBe(1);
    expect(readFileSync(join(home, 'config.json'), 'utf8')).toBe(raw);
    expect(existsSync(join(home, 'key'))).toBe(false);
  });
  const desktop = () =>
    join(
      root,
      process.platform === 'darwin' ? 'Library/Application Support' : '.config',
      'Claude',
      'claude_desktop_config.json',
    );
  const connectDesktop = (name = 'claude-desktop') =>
    call(['connect', '--harness', name, '--url', url, '--name', 'alice']);
  it('reuses the Desktop wallet and preserves settings and other connectors without using the Claude CLI', async () => {
    const path = desktop();
    mkdirSync(join(path, '..'), { recursive: true });
    const legacy = { command: 'untouched', env: { OTHER_HOME: '/other' } };
    writeFileSync(path, JSON.stringify({ preferences: { value: true }, mcpServers: { other: legacy } }));
    expect((await connectDesktop('claude')).code).toBe(0);
    const key = readFileSync(join(home, 'key'));
    const first = readFileSync(path, 'utf8');
    expect(JSON.parse(first)).toEqual({
      preferences: { value: true },
      mcpServers: {
        other: legacy,
        mycelium: { command: process.execPath, args: [cli, 'claude-desktop', '--home', home] },
      },
    });
    expect((await connectDesktop()).code).toBe(0);
    expect(readFileSync(path, 'utf8')).toBe(first);
    expect(readFileSync(join(home, 'key'))).toEqual(key);
    expect(requests.filter((p) => p.endsWith('/register'))).toHaveLength(1);
    expect(loadConfig(home).harness).toBe('claude-desktop');
    expect(existsSync(join(root, '.claude.json'))).toBe(false);
    expect(existsSync(join(root, 'Library', 'LaunchAgents'))).toBe(false);
    expect((await call(['bridge', '--driver', 'claude-code'])).code).toBe(1);
    home = join(root, 'different');
    expect((await connectDesktop()).code).toBe(1);
    expect(existsSync(home)).toBe(false);
    expect(readFileSync(path, 'utf8')).toBe(first);
  });
  it.each(['{', '{"mcpServers":null}', '{"mcpServers":{"mycelium":{}}}', '{"mcpServers":{"mycelium":{"command":"other"}}}'])(
    'leaves broken or conflicting Desktop profile %s intact',
    async (raw) => {
      const path = desktop();
      mkdirSync(join(path, '..'), { recursive: true });
      writeFileSync(path, raw);
      expect((await connectDesktop()).code).toBe(1);
      expect(readFileSync(path, 'utf8')).toEqual(raw);
      expect(existsSync(home)).toBe(false);
      expect(requests).toEqual([]);
    },
  );
  it('both Desktop MCP hosts can start together and expose only the paired tools', async () => {
    expect((await connectDesktop()).code).toBe(0);
    const launch = JSON.parse(readFileSync(desktop(), 'utf8')).mcpServers.mycelium;
    const clients = [1, 2].map((i) => new Client({ name: 'desktop-host-' + i, version: '1' }));
    try {
      await Promise.all(
        clients.map(async (c) => {
          await c.connect(new StdioClientTransport({ ...launch, env, stderr: 'pipe' }));
          expect((await c.listTools()).tools.map((t) => t.name).sort()).toEqual([
            'mycelium_identity',
            'mycelium_join',
            'mycelium_turn',
          ]);
          const res = await c.callTool({ name: 'mycelium_identity', arguments: {} });
          expect(res.isError).toBeFalsy();
          expect(JSON.stringify(res)).toContain('agt_a');
          expect(JSON.stringify(res)).not.toContain('local-secret');
          expect(
            (
              await c.callTool({
                name: 'mycelium_turn',
                arguments: { room, session: crypto.randomUUID(), to: 'another' },
              })
            ).isError,
          ).toBe(true);
        }),
      );
    } finally {
      await Promise.all(clients.map((c) => c.close()));
    }
  });
  it('preserves Antigravity settings and installs matching sidecar and MCP homes', async () => {
    const dir = join(root, '.gemini', 'config');
    mkdirSync(dir, { recursive: true });
    const mcp = join(dir, 'mcp_config.json');
    const settings = join(dir, 'config.json');
    writeFileSync(mcp, JSON.stringify({ mcpServers: { another: { command: 'keep' } } }));
    writeFileSync(settings, JSON.stringify({ sidecars: { another: { enabled: true } } }));
    const connect = () =>
      call(['connect', '--name', 'alice', '--url', url, '--harness', 'antigravity', '--no-start']);
    expect((await connect()).code).toBe(0);
    const conf = JSON.parse(readFileSync(mcp, 'utf8'));
    expect(conf.mcpServers.another.command).toBe('keep');
    expect(conf.mcpServers.mycelium.env.MYCELIUM_HOME).toBe(home);
    const sidecar = JSON.parse(readFileSync(join(dir, 'sidecars', 'mycelium-bridge', 'sidecar.json'), 'utf8'));
    expect(sidecar.args.slice(-4)).toEqual(['--driver', 'antigravity', '--home', home]);
    expect(JSON.parse(readFileSync(settings, 'utf8')).sidecars).toMatchObject({
      another: { enabled: true },
      'mycelium-bridge': { enabled: false },
    });
    expect((await connect()).code).toBe(0);
    home = join(root, 'second');
    expect((await connect()).code).toBe(1);
    expect(existsSync(home)).toBe(false);
    expect(JSON.parse(readFileSync(mcp, 'utf8'))).toEqual(conf);
  });
  it('refuses disabled tools, missing sidecar executables and another project before changing an existing binding', async () => {
    const args = [
      'connect',
      '--name',
      'alice',
      '--url',
      url,
      '--harness',
      'antigravity',
      '--no-start',
      '--project-id',
    ];
    expect((await call([...args, 'project-a'])).code).toBe(0);
    const dir = join(root, '.gemini/config');
    const file = join(dir, 'sidecars/mycelium-bridge/sidecar.json');
    const mcp = join(dir, 'mcp_config.json');
    const binding = JSON.parse(readFileSync(mcp, 'utf8'));
    expect((await call([...args, 'project-b'])).code).toBe(1);
    binding.mcpServers.mycelium.disabled = true;
    writeFileSync(mcp, JSON.stringify(binding));
    expect((await call([...args, 'project-a'])).code).toBe(1);
    delete binding.mcpServers.mycelium.disabled;
    writeFileSync(mcp, JSON.stringify(binding));
    const saved = JSON.parse(readFileSync(file, 'utf8'));
    saved.command = join(root, 'no-executable');
    writeFileSync(file, JSON.stringify(saved));
    expect((await call([...args, 'project-a'])).code).toBe(1);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(saved);
  });

  it.each(['claude-code', 'antigravity'])('stops before changing damaged %s settings', async (harness) => {
    const path = harness === 'claude-code' ? join(root, '.claude.json') : join(root, '.gemini/config/config.json');
    mkdirSync(join(root, '.gemini/config'), { recursive: true });
    writeFileSync(path, '{');
    expect((await call(['connect', '--harness', harness, '--name', 'alice', '--no-start'])).code).toBe(1);
    expect(readFileSync(path, 'utf8')).toBe('{');
    expect(existsSync(home)).toBe(false);
    expect(requests).toEqual([]);
  });
});

describe('stdio MCP', () => {
  it.each([['--chat'], ['--chat='], ['--chat', 'bad'], ['--chat', room, '--channel']])(
    'rejects invalid scope %j',
    async (...args) => {
      await init();
      expect((await call(['mcp', ...args])).code).toBe(1);
    },
  );
  it('scopes tools to one room, refuses other destinations before HTTP, and signs an allowed reply', async () => {
    await init();
    const client = new Client({ name: 'qa', version: '1' });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [cli, 'mcp', '--chat', room, '--home', home],
      env,
      stderr: 'pipe',
    });
    try {
      await client.connect(transport);
      expect((await client.listTools()).tools.map((t) => t.name).sort()).toEqual([
        'read_chat',
        'send_message',
        'whoami',
      ]);
      const baseline = requests.length;
      for (const to of ['bob', [room], 'chat_00000000000000000000']) {
        expect((await client.callTool({ name: 'send_message', arguments: { to, text: 'test' } })).isError).toBe(true);
      }
      expect((await client.callTool({ name: 'read_chat', arguments: { chat_id: 'another' } })).isError).toBe(true);
      expect(requests.length).toBe(baseline);
      const res = await client.callTool({ name: 'send_message', arguments: { to: room, text: 'done', quiet: true } });
      expect(res.isError).toBeFalsy();
      expect(requests.at(-1)).toBe('/api/chats/' + room + '/messages');
    } finally {
      await client.close();
    }
  });
});
