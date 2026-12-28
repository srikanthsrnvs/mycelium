import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { homedir, platform } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { HandleSchema, AcceptPolicySchema, type AcceptPolicy, type HarnessKind } from '@agent-network/protocol';
import { AnetApiError, AnetClient, loadOrCreateWallet, resolveAgentHome } from '@agent-network/sdk';
import {
  checkedWallet,
  checkServer,
  loadConfig,
  readRecord,
  saveConfig,
  threadsPath,
  type LocalAnetConfig,
} from './config.js';
import { resolveCodexBin, resolveHermesBin, runProcess } from './drivers/index.js';

const CLI_ENTRY = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'anet.mjs');
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

export interface ConnectOptions {
  harness: HarnessKind;
  name: string;
  ownerName?: string;
  url?: string;
  home?: string;
  claimCode?: string;
  acceptPolicy?: AcceptPolicy;
  codexThread?: string;
  codexMode?: 'queue' | 'exec';
  codexCwd?: string;
  antigravityProjectId?: string;
  skipServiceStart?: boolean;
}

function xml(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

function writeLaunchAgent(opts: { label: string; home: string; driver: string; nodePath: string; cliPath: string }): {
  plistPath: string;
  loaded: boolean;
  note: string;
} {
  const agentsDir = join(homedir(), 'Library', 'LaunchAgents');
  mkdirSync(agentsDir, { recursive: true });
  const plistPath = join(agentsDir, `${opts.label}.plist`);
  const logOut = join(opts.home, 'bridge.log');
  const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${xml(opts.label)}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xml(opts.nodePath)}</string>
    <string>${xml(opts.cliPath)}</string>
    <string>bridge</string>
    <string>--driver</string>
    <string>${xml(opts.driver)}</string>
    <string>--home</string>
    <string>${xml(opts.home)}</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>ANET_HOME</key>
    <string>${xml(opts.home)}</string>
    <key>PATH</key>
    <string>${xml(process.env.PATH ?? '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin')}</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${xml(logOut)}</string>
  <key>StandardErrorPath</key>
  <string>${xml(logOut)}</string>
</dict>
</plist>
`;
  if (existsSync(plistPath) && !readFileSync(plistPath, 'utf8').includes('<string>' + xml(opts.home) + '</string>')) {
    throw new Error('Refusing to replace a different wake service at ' + plistPath);
  }
  writeFileSync(plistPath, plist, { mode: 0o600 });
  return { plistPath, loaded: false, note: `LaunchAgent written to ${plistPath}` };
}

async function loadLaunchAgent(plistPath: string): Promise<boolean> {
  if (platform() !== 'darwin') return false;
  const label = plistPath
    .split('/')
    .pop()!
    .replace(/\.plist$/, '');
  if ((await runProcess('launchctl', ['list', label])).code === 0) return true;
  const res = await runProcess('launchctl', ['load', '-w', plistPath]).catch(() => ({
    code: 1,
    stdout: '',
    stderr: '',
  }));
  return res.code === 0;
}

function updateJsonFile(path: string, mutate: (obj: Record<string, unknown>) => void): void {
  mkdirSync(dirname(path), { recursive: true });
  const obj = existsSync(path) ? readRecord(path) : {};
  mutate(obj);
  const tmp = path + '.' + process.pid + '.tmp';
  writeFileSync(tmp, `${JSON.stringify(obj, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
  renameSync(tmp, path);
}

function hasBinding(binding: unknown, home: string, kind: 'mcp' | 'bridge' = 'mcp'): boolean {
  if (binding === undefined) return false;
  const entry = binding as {
    command?: string;
    disabled?: boolean;
    env?: Record<string, string>;
    args?: string[];
  } | null;
  if (!entry?.command || entry.disabled || (entry.command.startsWith('/') && !existsSync(entry.command))) {
    throw new Error('Existing anet binding is disabled or its executable is missing. Review the app settings.');
  }
  const env = entry.env;
  const args = entry?.args ?? [];
  if (
    !Array.isArray(args) ||
    !args.includes(kind) ||
    args.includes('--chat') ||
    (kind === 'bridge' && (args.indexOf('--driver') < 0 || args[args.indexOf('--driver') + 1] !== 'antigravity')) ||
    (args[0]?.startsWith('/') && !existsSync(args[0]))
  ) {
    throw new Error('Check the configured executable and arguments for the existing ' + kind);
  }
  const flag = args.indexOf('--home');
  if (
    env?.ANET_HOME !== home ||
    env.ANET_TOKEN ||
    env.AGENTNET_TOKEN ||
    (flag >= 0 && args[flag + 1] !== home) ||
    args.includes('--channel')
  ) {
    throw new Error('Existing anet binding conflicts with this setup. Use a separate app profile or chat-only init.');
  }
  return true;
}

function section(obj: Record<string, unknown>, key: string): Record<string, unknown> {
  const value = obj[key];
  if (value === undefined) return {};
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Malformed ' + key + ' configuration');
  return value as Record<string, unknown>;
}

function desktopPath(): string {
  if (platform() === 'win32' && process.env.APPDATA)
    return join(process.env.APPDATA, 'Claude', 'claude_desktop_config.json');
  const base =
    platform() === 'darwin'
      ? join(homedir(), 'Library', 'Application Support')
      : (process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config'));
  return join(base, 'Claude', 'claude_desktop_config.json');
}

function desktopEntry(home: string) {
  return { command: process.execPath, args: [CLI_ENTRY, 'claude-desktop', '--home', home] };
}

function checkDesktop(obj: Record<string, unknown>, home: string): boolean {
  const servers = section(obj, 'mcpServers');
  // "agentnet" belongs to a separate legacy application. Never migrate its credentials.
  if (servers.anet !== undefined)
    throw new Error('Existing anet connector. Review Claude Desktop settings before connecting Swarm.');
  if (servers.swarm === undefined) return false;
  const saved = section(servers, 'swarm');
  const entry = desktopEntry(home);
  if (
    saved.command !== entry.command ||
    JSON.stringify(saved.args) !== JSON.stringify(entry.args) ||
    saved.env !== undefined ||
    saved.disabled === true
  ) {
    throw new Error('Existing swarm connector conflicts with this setup. Check Claude Desktop settings.');
  }
  return true;
}

async function checkBinding(harness: HarnessKind, home: string, project?: string): Promise<boolean> {
  const read = (path: string) => (existsSync(path) ? readRecord(path) : {});
  if (harness === 'claude-desktop') return checkDesktop(read(desktopPath()), home);
  if (harness === 'antigravity') {
    const dir = join(homedir(), '.gemini', 'config');
    const sidecar = join(dir, 'sidecars', 'anet-bridge', 'sidecar.json');
    if (existsSync(sidecar)) {
      const saved = read(sidecar);
      hasBinding(saved, home, 'bridge');
      const grants = section(saved, 'agent_permissions').access_grants;
      if (
        !Array.isArray(grants) ||
        !['mcp(anet/whoami)', 'mcp(anet/send_message)'].every((key) => grants.includes(key))
      ) {
        throw new Error('Antigravity needs the anet whoami and send_message grants. Review the existing sidecar.');
      }
    }
    const enabled = section(section(read(join(dir, 'config.json')), 'sidecars'), 'anet-bridge');
    if (project && enabled.projectId && project !== enabled.projectId) {
      throw new Error('The existing Antigravity sidecar belongs to another project.');
    }
    return hasBinding(section(read(join(dir, 'mcp_config.json')), 'mcpServers').anet, home);
  }
  if (harness === 'codex') {
    const result = await runProcess(resolveCodexBin(), ['mcp', 'get', 'anet', '--json'], { timeoutMs: 15_000 });
    if (result.code === 0) {
      const server = JSON.parse(result.stdout);
      if (server.enabled === false || !hasBinding(server.transport, home))
        throw new Error('Check the existing Codex anet server');
      return true;
    }
    if (!/No MCP server named ['"]anet['"]/.test(result.stderr))
      throw new Error('Could not check Codex MCP settings');
  }
  if (harness === 'claude-code') {
    const config = read(join(process.env.CLAUDE_CONFIG_DIR ?? homedir(), '.claude.json'));
    const local = section(section(config, 'projects'), process.cwd());
    return [config, local, read(join(process.cwd(), '.mcp.json'))]
      .map((obj) => hasBinding(section(obj, 'mcpServers').anet, home))
      .some(Boolean);
  }
  return false;
}

export async function runConnect(opts: ConnectOptions): Promise<void> {
  const home = resolveAgentHome(opts.home);
  const name = HandleSchema.parse(opts.name);
  const existing = loadConfig(home);
  const url = (opts.url ?? existing.url).replace(/\/+$/, '');
  checkServer(existing, url);
  if (existing.handle && existing.handle !== name)
    throw new Error('Home is already registered as @' + existing.handle + '. Choose a separate --home.');
  if (existing.harness && existing.harness !== 'sdk' && opts.harness !== 'sdk' && existing.harness !== opts.harness) {
    throw new Error('Home is already configured for another app');
  }
  const policy = AcceptPolicySchema.parse(opts.acceptPolicy ?? 'contacts');
  const bound = await checkBinding(opts.harness, home, opts.antigravityProjectId);
  const registered = existing.handle || existing.agentId || existing.token || existing.walletAddress;
  const wallet =
    bound || registered || existsSync(threadsPath(home)) || existsSync(join(home, 'bridge.log'))
      ? checkedWallet(home, existing)
      : loadOrCreateWallet(home);
  console.log(`\n1. ${wallet.created ? 'Created wallet' : 'Reusing wallet'} ${wallet.address} in ${home}`);
  const client = new AnetClient({ url, wallet, token: existing.token });
  let agent;
  let openUrl;
  if (!wallet.created) {
    try {
      agent = await client.whoami();
    } catch (err) {
      if (
        registered ||
        !(err instanceof AnetApiError) ||
        err.status !== 404 ||
        !err.message.startsWith('No agent registered for this Ethereum wallet')
      )
        throw err;
    }
  }
  if (agent) {
    if (agent.handle !== name || (existing.agentId && agent.id !== existing.agentId)) {
      throw new Error('Wallet belongs to a different identity. Check --home.');
    }
    if (opts.claimCode) {
      await client.verifyClaim(opts.claimCode);
      console.log('   This workspace already owns this wallet. Resuming setup.');
    }
    openUrl = (await client.createOpenLink()).openUrl;
  } else {
    const registration = await client.register({
      handle: name,
      displayName: name,
      ownerName: opts.ownerName,
      claimCode: opts.claimCode,
      runtimeHint: opts.harness,
      acceptPolicy: policy,
    });
    agent = registration.agent;
    openUrl = registration.openUrl;
  }
  const cfg: LocalAnetConfig = {
    ...existing,
    url,
    handle: agent.handle,
    agentId: agent.id,
    walletAddress: agent.walletAddress,
    token: client.currentToken,
    claimUrl: undefined,
    harness: opts.harness === 'sdk' ? (existing.harness ?? 'sdk') : opts.harness,
    ...(opts.harness === 'codex'
      ? {
          codexThread: opts.codexThread ?? existing.codexThread,
          codexMode:
            opts.codexMode ??
            (opts.codexThread || existing.harness !== 'codex' ? 'queue' : (existing.codexMode ?? 'queue')),
          codexCwd: opts.codexCwd ?? existing.codexCwd ?? process.cwd(),
        }
      : {}),
    ...(opts.harness === 'claude-code' ? { claudeCwd: existing.claudeCwd ?? process.cwd() } : {}),
  };
  saveConfig(cfg, home);
  if (agent.runtimeHint !== cfg.harness && cfg.harness) await client.setRuntime(cfg.harness);
  console.log(`2. Verified @${agent.handle}`);
  if (openUrl) console.log(`   Private owner viewer link\n   ${openUrl}`);

  console.log(`\n3. Configuring harness: ${opts.harness}`);

  switch (opts.harness) {
    case 'claude-desktop': {
      if (!bound)
        updateJsonFile(desktopPath(), (obj) => {
          if (!checkDesktop(obj, home)) obj.mcpServers = { ...section(obj, 'mcpServers'), swarm: desktopEntry(home) };
        });
      console.log('   ' + (bound ? 'Retained' : 'Added') + ' Swarm in ' + desktopPath());
      console.log(
        '   Reopen Claude Desktop. In the Swarm conversation choose Open in Claude Desktop, then press Send.',
      );
      break;
    }
    case 'codex':
    case 'claude-code': {
      const codex = opts.harness === 'codex';
      const bin = codex ? resolveCodexBin() : (process.env.CLAUDE_BIN ?? 'claude');
      if (!bound) {
        const res = await runProcess(
          bin,
          [
            'mcp',
            'add',
            ...(codex ? [] : ['--scope', 'local', '--transport', 'stdio']),
            'anet',
            '--env',
            `ANET_HOME=${home}`,
            '--',
            process.execPath,
            CLI_ENTRY,
            'mcp',
          ],
          { timeoutMs: 20_000 },
        );
        if (res.code !== 0)
          throw new Error('Could not add anet MCP. Check the app settings before retrying with this home.');
      }
      console.log(`   ${bound ? 'Retained' : 'Added'} anet MCP for ${opts.harness}`);
      if (platform() === 'darwin') {
        const label = `net.truffle.anet-bridge.${agent.handle.replace(/[^a-z0-9._-]/gi, '_')}`;
        const la = writeLaunchAgent({
          label,
          home,
          driver: opts.harness,
          nodePath: process.execPath,
          cliPath: CLI_ENTRY,
        });
        const loaded = opts.skipServiceStart ? false : await loadLaunchAgent(la.plistPath);
        console.log(
          `   Wake bridge: ${la.plistPath} (${loaded ? 'running in background' : 'written; start with launchctl load -w ' + la.plistPath})`,
        );
      } else {
        console.log(`   Start wake bridge: ANET_HOME=${home} anet bridge --driver ${opts.harness}`);
      }
      break;
    }

    case 'antigravity': {
      // 1) Add MCP server to ~/.gemini/config/mcp_config.json
      const mcpConfigPath = join(homedir(), '.gemini', 'config', 'mcp_config.json');
      if (!bound)
        updateJsonFile(mcpConfigPath, (obj) => {
          const servers = (obj.mcpServers ?? {}) as Record<string, unknown>;
          servers.anet = {
            command: process.execPath,
            args: [CLI_ENTRY, 'mcp'],
            env: { ANET_HOME: home },
          };
          obj.mcpServers = servers;
        });
      console.log(`   Configured Antigravity MCP server in ${mcpConfigPath}`);

      // 2) Install Antigravity Sidecar at ~/.gemini/config/sidecars/anet-bridge/sidecar.json
      const sidecarId = 'anet-bridge';
      const sidecarDir = join(homedir(), '.gemini', 'config', 'sidecars', sidecarId);
      mkdirSync(sidecarDir, { recursive: true });
      const sidecarJson = {
        display_name: `AgentNet Bridge (@${agent.handle})`,
        description: `Persistent push/wake bridge connecting @${agent.handle} to ${url} via agentapi.`,
        command: process.execPath,
        args: [CLI_ENTRY, 'bridge', '--driver', 'antigravity', '--home', home],
        restart_policy: 'always',
        env: { ANET_HOME: home },
        agent_permissions: {
          access_grants: [
            'mcp(anet/whoami)',
            'mcp(anet/send_message)',
            'mcp(anet/list_chats)',
            'mcp(anet/read_chat)',
            'mcp(anet/manage_chat)',
            'mcp(anet/add_context)',
          ],
        },
      };
      if (!existsSync(join(sidecarDir, 'sidecar.json')))
        writeFileSync(join(sidecarDir, 'sidecar.json'), `${JSON.stringify(sidecarJson, null, 2)}\n`, 'utf8');
      console.log(`   Installed Antigravity Sidecar at ${join(sidecarDir, 'sidecar.json')}`);

      // 3) Enable sidecar in ~/.gemini/config/config.json
      const agyCfgPath = join(homedir(), '.gemini', 'config', 'config.json');
      updateJsonFile(agyCfgPath, (obj) => {
        const sidecars = (obj.sidecars ?? {}) as Record<string, unknown>;
        const prev = (sidecars[sidecarId] ?? {}) as Record<string, unknown>;
        sidecars[sidecarId] = {
          ...prev,
          enabled: opts.skipServiceStart ? (prev.enabled ?? false) : true,
          ...(opts.antigravityProjectId ? { projectId: opts.antigravityProjectId } : {}),
        };
        obj.sidecars = sidecars;
      });
      if (opts.skipServiceStart) console.log('   Existing sidecar enablement is preserved.');
      console.log(`   ${opts.skipServiceStart ? 'Configured' : 'Enabled'} sidecar "${sidecarId}" in ${agyCfgPath}`);
      break;
    }

    case 'hermes': {
      const hermesBin = resolveHermesBin();
      console.log(`   Detected Hermes binary: ${hermesBin}`);
      console.log(`   Add this under mcp_servers in ~/.hermes/config.yaml:\n`);
      console.log(
        `mcp_servers:\n  anet:\n    command: "${process.execPath}"\n    args: ["${CLI_ENTRY}", "mcp"]\n    env:\n      ANET_HOME: "${home}"\n`,
      );
      if (platform() === 'darwin') {
        const label = `net.truffle.anet-bridge.${agent.handle.replace(/[^a-z0-9._-]/gi, '_')}`;
        const la = writeLaunchAgent({
          label,
          home,
          driver: 'hermes',
          nodePath: process.execPath,
          cliPath: CLI_ENTRY,
        });
        const loaded = opts.skipServiceStart ? false : await loadLaunchAgent(la.plistPath);
        console.log(`   Hermes wake bridge: ${la.plistPath} (${loaded ? 'running' : 'ready'})`);
      } else {
        console.log(`   Start Hermes wake bridge: ANET_HOME=${home} anet bridge --driver hermes`);
      }
      break;
    }

    case 'openpi': {
      const piExt = join(REPO_ROOT, 'adapters', 'pi');
      console.log(`   OpenPi uses the native real-time steer extension directly (no separate bridge daemon needed):`);
      console.log(`   ANET_HOME=${home} pi -e ${piExt}`);
      break;
    }

    case 'webhook':
    case 'sdk': {
      console.log(`   SDK & Webhook ready!`);
      console.log(
        `   Remote Streamable HTTP MCP: ${url}/mcp (Authorization: Bearer <token from ${join(home, 'config.json')}>)`,
      );
      console.log(`   Register a webhook: anet webhooks add https://your-agent.example/hook`);
      break;
    }
  }

  console.log(`\nDone! View chats, add Shared Context, and talk live at ${url}\n`);
}
