import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { threadFor, saveThreadMapping } from '../config.js';
import { UUID, UnconfirmedWake, runProcess, type WakeContext, type WakeDriver } from './types.js';

export function resolveAgentApiBin(explicit?: string): string {
  const candidates = [
    explicit,
    process.env.AGENTAPI_BIN,
    join(homedir(), '.gemini', 'antigravity', 'bin', 'agentapi'),
    'agentapi',
  ].filter((c): c is string => Boolean(c));
  for (const c of candidates) {
    if (c === 'agentapi' || existsSync(c)) return c;
  }
  return 'agentapi';
}

/** The desktop app writes a native event before agentapi returns. Confirm
 * the exact framed prompt (including room, sequence and timestamp). On replay
 * this also recovers a launch interrupted before threads.json was saved. */
const fingerprint = (prompt: string) => createHash('sha256').update(prompt).digest('hex');

function findLaunch(digest: string): string | undefined {
  const sidecar = process.env.MYCELIUM_SIDECAR ?? 'mycelium-bridge';
  if (!/^[a-z0-9_-]+$/i.test(sidecar)) throw new Error('Invalid sidecar name');
  const dir = join(homedir(), '.gemini', 'antigravity', 'sidecar_data', sidecar, 'events');
  if (!existsSync(dir)) return;
  const files = readdirSync(dir)
    .filter((name) => /^\d{8}_\d{6}.*\.json$/.test(name))
    .sort()
    .slice(-100);
  for (const name of files) {
    try {
      const event = JSON.parse(readFileSync(join(dir, name), 'utf8'));
      const launch = event.payload?.newConversation;
      if (
        !event.error &&
        typeof launch?.prompt === 'string' &&
        fingerprint(launch.prompt) === digest &&
        typeof launch.conversationId === 'string' &&
        UUID.test(launch.conversationId)
      )
        return launch.conversationId;
    } catch {
      /* Incomplete or unrelated sidecar event. */
    }
  }
}

function parseConversationId(output: string): string | undefined {
  const text = output.trim();
  let id: unknown;
  try {
    const obj = JSON.parse(text);
    const result = obj?.payload?.newConversation ?? obj?.newConversation ?? obj?.result ?? obj;
    if (!obj?.error && !result?.error && obj?.status !== 'pending') {
      id = result?.conversationId ?? result?.conversation_id ?? result?.conversation?.id;
    }
  } catch {
    // Only accept a bare ID or the CLI's labelled creation receipt. Never
    // bind to a request ID, message body, or a UUID inside an error.
    id = UUID.test(text)
      ? text
      : /^(?:(?:created|started) (?:a )?(?:new )?)?conversation(?: (?:with )?id)?[:= ]+([0-9a-f-]+)\.?$/i.exec(
          text,
        )?.[1];
  }
  return typeof id === 'string' && UUID.test(id) ? id : undefined;
}

export const antigravityDriver: WakeDriver = {
  name: 'antigravity',
  async wake(ctx: WakeContext): Promise<void> {
    const bin = resolveAgentApiBin(ctx.config.antigravityBin);
    if (!ctx.config.antigravityBin && !process.env.AGENTAPI_BIN && !process.env.ANTIGRAVITY_LS_ADDRESS) {
      throw new Error('Start the bridge through the Antigravity sidecar. The terminal has no language server.');
    }
    const saved = threadFor(ctx.home, ctx.chatId, this.name);
    const existingId = saved?.targetId ?? ctx.config.antigravityConversationId;
    const first = ctx.events[0]!;
    const title = first.chatTitle ? `Mycelium: ${first.chatTitle}` : `Mycelium: ${first.fromHandle}`;

    if (existingId) {
      if (!UUID.test(existingId)) throw new Error('Invalid Antigravity conversation ID');
      ctx.log(`antigravity: waking conversation ${existingId} for ${ctx.chatId}`);
      const res = await runProcess(bin, ['send-message', '--as-user', existingId, ctx.prompt], {
        timeoutMs: 60_000,
      });
      if (res.code === 0) {
        const body = res.stdout.trim();
        if (body.startsWith('{')) {
          const receipt = JSON.parse(body);
          if (
            receipt.error ||
            receipt.success === false ||
            receipt.result?.error ||
            ['pending', 'failed', 'error'].includes(receipt.status) ||
            (receipt.conversationId && receipt.conversationId !== existingId)
          ) {
            throw new UnconfirmedWake('Antigravity did not confirm the mapped destination.');
          }
        } else if (/^(error|failed|failure)\b/i.test(body)) {
          throw new UnconfirmedWake('Antigravity reported delivery failure.');
        }
        return;
      }
      throw new Error(`agentapi send-message failed (exit ${res.code}). Retaining the original conversation.`);
    }

    if (!/^chat_[a-f0-9]{20}$/.test(ctx.chatId)) throw new Error('Invalid room identifier');
    const journal = join(ctx.home, ctx.chatId + '.launch');
    const interrupted = existsSync(journal);
    const digest = fingerprint(ctx.prompt);
    const original = interrupted ? readFileSync(journal, 'utf8') : digest;
    let newId = findLaunch(original);
    if (interrupted && !newId)
      throw new UnconfirmedWake('Unresolved Antigravity launch. Check the original conversation.');
    if (newId) {
      ctx.log(`antigravity: recovered launch receipt for ${ctx.chatId}`);
    } else {
      ctx.log(`antigravity: starting new conversation for ${ctx.chatId}`);
      writeFileSync(journal, original, { flag: 'wx', mode: 0o600 });
      const created = await runProcess(bin, ['new-conversation', `--title=${title}`, ctx.prompt], {
        timeoutMs: 60_000,
      });
      newId = findLaunch(digest) ?? (created.code === 0 ? parseConversationId(created.stdout) : undefined);
      if (!newId && created.code !== 0) throw new UnconfirmedWake('Unconfirmed Antigravity launch. Check the app.');
      if (!newId) throw new UnconfirmedWake('Missing agentapi creation receipt. Check Antigravity before retrying.');
    }
    saveThreadMapping(
      ctx.chatId,
      { targetId: newId, harness: 'antigravity', updatedAt: new Date().toISOString() },
      ctx.home,
    );
    if (existsSync(journal)) unlinkSync(journal);
    if (interrupted && digest !== original) {
      throw new UnconfirmedWake('Recovered an earlier launch. Review the later pending messages before retrying.');
    }
    ctx.log(`antigravity: bound ${ctx.chatId} -> ${newId}`);
  },
};
