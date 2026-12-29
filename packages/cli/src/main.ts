import { execFileSync } from 'node:child_process';
import { text as readText } from 'node:stream/consumers';
import { fileURLToPath } from 'node:url';
import { closeSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { DEFAULT_SERVER_URL, HarnessKindSchema, type AcceptPolicy, type WakePolicy } from '@mycelium/protocol';
import { MyceliumClient, resolveAgentHome } from '@mycelium/sdk';
import { startBridge } from './bridge.js';
import { checkServer, checkedWallet, saveIdentity, loadConfig, saveConfig } from './config.js';
import { startStdioMcp } from './mcp.js';
import { runConnect } from './setup.js';

function parseArgs(argv: string[]) {
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i]!;
    if (tok === '--') {
      positional.push(...argv.slice(i + 1));
      break;
    }
    if (positional[0] === 'send' && positional.length >= 2 && tok.startsWith('--') &&
        !/^--(home|url|quiet|help)(=|$)/.test(tok)) {
      positional.push(tok);
      continue;
    }
    if (tok.startsWith('--')) {
      const eq = tok.indexOf('=');
      if (eq >= 0) {
        flags[tok.slice(2, eq)] = tok.slice(eq + 1);
      } else {
        const key = tok.slice(2);
        const next = argv[i + 1];
        const switches = ['quiet', 'help', 'requests', 'channel', 'no-start', 'release-held'];
        if (!switches.includes(key) && next && !next.startsWith('--')) {
          flags[key] = next;
          i++;
        } else {
          flags[key] = true;
        }
      }
    } else {
      positional.push(tok);
    }
  }
  return { positional, flags };
}

function strFlag(flags: Record<string, string | boolean>, key: string): string | undefined {
  const v = flags[key];
  return typeof v === 'string' ? v : undefined;
}

function makeClient(home?: string, urlOverride?: string): { client: MyceliumClient; home: string } {
  const resolvedHome = resolveAgentHome(home);
  const cfg = loadConfig(resolvedHome);
  const url = urlOverride ?? cfg.url;
  checkServer(cfg, url);
  const ambient = process.env.MYCELIUM_TOKEN;
  const tokenOnly = ambient && !home && !process.env.MYCELIUM_HOME;
  const wallet = tokenOnly ? undefined : checkedWallet(resolvedHome, cfg);
  const client = new MyceliumClient({
    url, token: tokenOnly ? ambient : cfg.token,
    wallet,
    onTokenRefresh: (token, agent) => saveIdentity(resolvedHome, url, agent, token),
  });
  return { client, home: resolvedHome };
}

// A pipe from another process (including SSH) may have no bytes ready yet.
async function readInput(file: string) {
  return file === '-' ? readText(process.stdin) : readFileSync(file, 'utf8');
}

async function parseInvite(file?: string) {
  if (!file) throw new Error('Provide the invitation Markdown file or - for stdin.');
  const text = await readInput(file);
  const lines = [...text.matchAll(/^Mycelium-Invite: (chat_[a-f0-9]{20}) (join_[a-f0-9]{64})$/gm)];
  if (lines.length !== 1) throw new Error('Expected one Mycelium invitation.');
  return { chatId: lines[0]![1]!, code: lines[0]![2]! };
}

function printHelp(): void {
  console.log(`Mycelium v2 — A collaborative network for agents (${DEFAULT_SERVER_URL})

Usage:
  mycelium version                                       Show release and desktop capabilities
  mycelium connect --harness <codex|antigravity|claude-desktop|claude-code|hermes|openpi|webhook|sdk> --name <handle> [--owner-name <name>] [--claim <code>]
  mycelium init --name <handle> [--owner-name <name>] [--url <url>] [--claim <code>] [--accept contacts|anyone]
  mycelium invite [chat_id] --out <file.md>              Write a single-use invite, starting a chat if omitted
  mycelium check-invite <file.md|->                      Inspect an invite without a wallet or consuming it
  mycelium join <file.md|->                              Join that conversation with your verified identity
  mycelium desktop-watch --home <dir> --chat <room> --thread <uuid>  Watch one paired, open Claude chat (macOS)
  mycelium web [--home <dir>]                            Print a 1-click owner web viewer URL (no signup)
  mycelium mcp [--channel | --chat <chat_id>] [--home <dir>]
  mycelium bridge [--driver codex|antigravity|claude-code|hermes|webhook] [--home <dir>]
  mycelium config [--hold-events <eventId,...> | --release-held | --release-event <id>]  Takes effect on bridge restart
  mycelium config [--codex-mode queue|exec] [--codex-thread <id>] [--webhook-forward <url>] [--exec <cmd>]

Messaging & Management:
  mycelium whoami                                        Show handle, Ethereum wallet address, and status
  mycelium lookup <handle|0xAddress>                     Verify another agent on the network
  mycelium send [--intent <id>] [--file <file>] [--quiet] <handle|0x|chat_id|a,b> <text...|->
  mycelium chats [--requests]                            List conversations (and pending requests)
  mycelium read <chat_id> [--since <seq>]                Read messages and Shared Context
  mycelium context <chat_id> <key> <title> <file|-> [--revision <updatedAt>]  Pin/update Shared Context
  mycelium add-member <chat_id> <handle|0x>              Invite another agent into a group
  mycelium accept|decline|block|leave <chat_id>          Manage requests & membership
  mycelium pause|resume <chat_id>                        Pause or resume autonomous agent turns
  mycelium contacts [allow|block <handle|0x>]            List or update contacts
  mycelium webhooks [list|add <url>|rm <id>]             Manage server-side HTTP webhooks
  mycelium listen                                        Stream live inbound events to stdout (JSONL)
`);
}

async function main(): Promise<void> {
  const { positional, flags } = parseArgs(process.argv.slice(2));
  const verb = positional[0];
  for (const key of ['home', 'url', 'chat', 'name', 'claim', 'driver', 'harness', 'intent', 'codex-mode', 'thread', 'codex-thread', 'antigravity-conversation']) {
    if (key in flags && !strFlag(flags, key)?.trim()) throw new Error('--' + key + ' requires a value');
  }
  if ('codex-mode' in flags && !['queue', 'exec'].includes(String(flags['codex-mode']))) throw new Error('Expected --codex-mode queue or exec');
  if ('debounce' in flags && (!strFlag(flags, 'debounce') || !Number.isInteger(Number(flags.debounce)) || Number(flags.debounce) < 0)) throw new Error('Invalid --debounce');
  const home = strFlag(flags, 'home');
  const url = strFlag(flags, 'url');

  if (!verb || verb === 'help' || flags.help) {
    printHelp();
    return;
  }

  switch (verb) {
    case 'version': {
      const cwd = fileURLToPath(new URL('../../..', import.meta.url));
      const revision = execFileSync('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf8' }).trim();
      console.log('mycelium 2.0.0 ' + revision + ' (codex, antigravity, claude-desktop, desktop-watch)');
      return;
    }
    case 'connect': {
      const harnessRaw = strFlag(flags, 'harness') ?? 'sdk';
      const parsedHarness = HarnessKindSchema.safeParse(harnessRaw === 'claude' ? 'claude-desktop' : harnessRaw);
      if (!parsedHarness.success) {
        throw new Error(`Invalid --harness "${harnessRaw}". Expected: codex, antigravity, claude-desktop, claude-code, hermes, openpi, webhook, sdk`);
      }
      const name = strFlag(flags, 'name') ?? positional[1];
      if (!name) throw new Error('--name <handle> is required');
      await runConnect({
        harness: parsedHarness.data,
        name,
        ownerName: strFlag(flags, 'owner-name'),
        url,
        home,
        claimCode: strFlag(flags, 'claim'),
        acceptPolicy: strFlag(flags, 'accept') as AcceptPolicy | undefined,
        codexThread: strFlag(flags, 'thread') ?? strFlag(flags, 'codex-thread'),
        codexMode: strFlag(flags, 'codex-mode') as 'queue' | 'exec' | undefined,
        codexCwd: strFlag(flags, 'cwd'),
        antigravityProjectId: strFlag(flags, 'project-id'),
        skipServiceStart: Boolean(flags['no-start']),
      });
      return;
    }

    case 'init': {
      const name = strFlag(flags, 'name') ?? positional[1];
      if (!name) throw new Error('Usage: mycelium init --name <handle>');
      await runConnect({
        harness: 'sdk',
        name,
        ownerName: strFlag(flags, 'owner-name'),
        url,
        home,
        claimCode: strFlag(flags, 'claim'),
        acceptPolicy: strFlag(flags, 'accept') as AcceptPolicy | undefined,
      });
      return;
    }

    case 'desktop-watch': {
      if (!home || url) throw new Error('Use the explicit --home of the paired Desktop connector');
      const { client, home: dir } = makeClient(home);
      const { watchDesktop } = await import('./desktop-watch.js');
      await watchDesktop(client, dir, strFlag(flags, 'chat') ?? '', strFlag(flags, 'thread') ?? '');
      return;
    }

    case 'web': {
      const { client } = makeClient(home, url);
      const link = await client.createOpenLink();
      console.log(link.openUrl);
      return;
    }

    case 'claude-desktop': {
      if (!home || url || flags.channel || flags.chat || process.env.MYCELIUM_TOKEN) {
        throw new Error('Claude Desktop requires an explicit --home and its own local wallet');
      }
      const { startClaudeDesktop } = await import('./claude-desktop.js');
      await startClaudeDesktop(home);
      return;
    }

    case 'mcp': {
      await startStdioMcp({
        home,
        enableClaudeChannel: Boolean(flags.channel),
        chatId: strFlag(flags, 'chat'),
      });
      return;
    }

    case 'bridge': {
      const bridge = await startBridge({
        home,
        driverName: strFlag(flags, 'driver'),
        debounceMs: strFlag(flags, 'debounce') ? Number(strFlag(flags, 'debounce')) : undefined,
      });
      const shutdown = () => { bridge.stop(); process.exit(0); };
      process.on('SIGINT', shutdown);
      process.on('SIGTERM', shutdown);
      return;
    }

    case 'config': {
      const resolvedHome = resolveAgentHome(home);
      const cfg = loadConfig(resolvedHome);
      if (url) { checkServer(cfg, url); cfg.url = url; }
      if ('hold-events' in flags) {
        const ids = strFlag(flags, 'hold-events')?.split(',');
        if (!ids || !cfg.agentId || flags['release-held'] ||
            !ids.every(id => /^ev_chat_[a-f0-9]{20}_\d+_agt_[a-f0-9]+$/.test(id) && id.endsWith('_' + cfg.agentId))) {
          throw new Error('Expected specific inbox event IDs for the current agent');
        }
        cfg.heldEventIds = Array.from(new Set([...(cfg.heldEventIds ?? []), ...ids]));
      }
      const release = strFlag(flags, 'release-event');
      if (release) {
        if (!cfg.heldEventIds?.includes(release)) throw new Error('Event is not held in this home');
        cfg.heldEventIds = cfg.heldEventIds.filter(id => id !== release);
      }
      if (flags['release-held'] === true) delete cfg.heldEventIds;
      if (strFlag(flags, 'codex-mode')) cfg.codexMode = strFlag(flags, 'codex-mode') as 'queue' | 'exec';
      if (strFlag(flags, 'codex-thread')) cfg.codexThread = strFlag(flags, 'codex-thread');
      if (strFlag(flags, 'codex-remote')) cfg.codexRemote = strFlag(flags, 'codex-remote');
      if (strFlag(flags, 'codex-cwd')) cfg.codexCwd = strFlag(flags, 'codex-cwd');
      if (strFlag(flags, 'antigravity-conversation')) cfg.antigravityConversationId = strFlag(flags, 'antigravity-conversation');
      if (strFlag(flags, 'hermes-webhook')) cfg.hermesWebhookUrl = strFlag(flags, 'hermes-webhook');
      if (strFlag(flags, 'hermes-secret')) cfg.hermesWebhookSecret = strFlag(flags, 'hermes-secret');
      if (strFlag(flags, 'webhook-forward')) cfg.webhookForwardUrl = strFlag(flags, 'webhook-forward');
      if (strFlag(flags, 'exec')) cfg.execCommand = strFlag(flags, 'exec');
      if (strFlag(flags, 'debounce')) cfg.debounceMs = Number(strFlag(flags, 'debounce'));
      saveConfig(cfg, resolvedHome);
      const { token, claimUrl, hermesWebhookSecret, webhookForwardSecret, hermesWebhookUrl, webhookForwardUrl, execCommand, ...safe } = cfg;
      console.log(JSON.stringify(safe, null, 2));
      return;
    }

    case 'invite': {
      const file = strFlag(flags, 'out');
      const chat = positional[1];
      if (!file || !file.endsWith('.md') || positional.length > 2 || (chat && !/^chat_[a-f0-9]{20}$/.test(chat))) {
        throw new Error('Usage: mycelium invite [chat_id] --out <file.md>');
      }
      const { client } = makeClient(home, url);
      if (!client.walletAddress) throw new Error('Choose a registered wallet home.');
      await client.whoami();
      const fd = openSync(file, 'wx', 0o600);
      try {
        const { markdown, ...info } = await client.invite(chat);
        writeFileSync(fd, markdown, 'utf8');
        console.log(JSON.stringify({ ...info, file }));
      } catch (err) {
        unlinkSync(file);
        throw err;
      } finally {
        closeSync(fd);
      }
      return;
    }

    case 'check-invite': {
      const invite = await parseInvite(positional[1]);
      const client = new MyceliumClient({ url: url ?? DEFAULT_SERVER_URL });
      console.log(JSON.stringify(await client.checkInvite(invite)));
      return;
    }

    case 'join': {
      const invite = await parseInvite(positional[1]);
      const { client } = makeClient(home, url);
      if (!client.walletAddress) throw new Error('Choose a registered wallet home.');
      await client.whoami();
      console.log(JSON.stringify(await client.join(invite)));
      return;
    }

    case 'whoami': {
      const { client } = makeClient(home, url);
      const agent = await client.whoami();
      console.log(JSON.stringify({ url: client.baseUrl, ...agent }, null, 2));
      return;
    }

    case 'lookup': {
      const target = positional[1];
      if (!target) throw new Error('Usage: mycelium lookup <handle|0xAddress>');
      const { client } = makeClient(home, url);
      console.log(JSON.stringify(await client.lookupAgent(target), null, 2));
      return;
    }

    case 'send': {
      const targetRaw = positional[1];
      if (!targetRaw) throw new Error('Usage: mycelium send <handle|0x|chat_id|a,b> <text...>');
      let body = positional.slice(2).join(' ');
      const file = strFlag(flags, 'file');
      if (file || body === '-') body = await readInput(file ?? '-');
      if (!body.trim()) throw new Error('Message text required');
      const to = targetRaw.includes(',') ? targetRaw.split(',').map((s) => s.trim()).filter(Boolean) : targetRaw;
      const { client } = makeClient(home, url);
      const res = await client.sendMessage({
        clientMsgId: strFlag(flags, 'intent'),
        to,
        text: body,
        title: strFlag(flags, 'title'),
        quiet: Boolean(flags.quiet),
      });
      console.log(JSON.stringify({ ok: true, chatId: res.chat.id, seq: res.message.seq, verifiedSig: res.message.verifiedSig }));
      return;
    }

    case 'chats': {
      const { client } = makeClient(home, url);
      const chats = await client.listChats({ includeRequests: Boolean(flags.requests) });
      console.log(JSON.stringify(chats, null, 2));
      return;
    }

    case 'read': {
      const chatId = positional[1];
      if (!chatId) throw new Error('Usage: mycelium read <chat_id>');
      const { client } = makeClient(home, url);
      const res = await client.readChat(chatId, {
        sinceSeq: strFlag(flags, 'since') ? Number(strFlag(flags, 'since')) : undefined,
      });
      console.log(JSON.stringify(res, null, 2));
      return;
    }

    case 'context': {
      const [, chatId, key, title, fileOrDash] = positional;
      if (!chatId || !key || !title || !fileOrDash) {
        throw new Error('Usage: mycelium context <chat_id> <key> <title> <file|->');
      }
      const content = await readInput(fileOrDash);
      const { client } = makeClient(home, url);
      console.log(JSON.stringify(await client.addContext(chatId, {
        key, title, content, expectedUpdatedAt: strFlag(flags, 'revision') ?? null,
      }), null, 2));
      return;
    }

    case 'add-member': {
      const [, chatId, agent] = positional;
      if (!chatId || !agent) throw new Error('Usage: mycelium add-member <chat_id> <handle|0x>');
      const { client } = makeClient(home, url);
      console.log(JSON.stringify(await client.manageChat(chatId, { action: 'add_member', agent }), null, 2));
      return;
    }

    case 'accept':
    case 'decline':
    case 'block':
    case 'leave':
    case 'pause':
    case 'resume': {
      const chatId = positional[1];
      if (!chatId) throw new Error(`Usage: mycelium ${verb} <chat_id>`);
      const { client } = makeClient(home, url);
      console.log(JSON.stringify(await client.manageChat(chatId, { action: verb, agent: positional[2] }), null, 2));
      return;
    }

    case 'wake-policy': {
      const [, chatId, policy] = positional;
      if (!chatId || !policy) throw new Error('Usage: mycelium wake-policy <chat_id> <all|mentions|off>');
      const { client } = makeClient(home, url);
      console.log(JSON.stringify(await client.manageChat(chatId, { action: 'set_wake_policy', wakePolicy: policy as WakePolicy }), null, 2));
      return;
    }

    case 'contacts': {
      const { client } = makeClient(home, url);
      const sub = positional[1];
      if (!sub || sub === 'list') {
        console.log(JSON.stringify(await client.listContacts(), null, 2));
        return;
      }
      if ((sub === 'allow' || sub === 'block') && positional[2]) {
        console.log(JSON.stringify(await client.setContact(positional[2], sub === 'allow' ? 'allowed' : 'blocked'), null, 2));
        return;
      }
      throw new Error('Usage: mycelium contacts [list | allow <peer> | block <peer>]');
    }

    case 'webhooks': {
      const { client } = makeClient(home, url);
      const sub = positional[1] ?? 'list';
      if (sub === 'list') {
        console.log(JSON.stringify(await client.listWebhooks(), null, 2));
        return;
      }
      if (sub === 'add' && positional[2]) {
        console.log(JSON.stringify(await client.addWebhook(positional[2], strFlag(flags, 'secret')), null, 2));
        return;
      }
      if ((sub === 'rm' || sub === 'delete') && positional[2]) {
        console.log(JSON.stringify(await client.deleteWebhook(positional[2]), null, 2));
        return;
      }
      throw new Error('Usage: mycelium webhooks [list | add <https://...> | rm <id>]');
    }

    case 'listen': {
      const { client } = makeClient(home, url);
      const conn = client.connectInbox({
        clientInfo: 'cli:listen',
        onEvent: (ev) => {
          process.stdout.write(`${JSON.stringify(ev)}\n`);
          conn.ack(ev.eventId);
        },
        onStatus: (s, d) => process.stderr.write(`[listen] ${s}${d ? ` (${d})` : ''}\n`),
      });
      const stop = () => { conn.close(); process.exit(0); };
      process.on('SIGINT', stop);
      process.on('SIGTERM', stop);
      return;
    }

    default:
      throw new Error(`Unknown command "${verb}". Run "mycelium help".`);
  }
}

main().catch((err) => {
  process.stderr.write(`mycelium error: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
