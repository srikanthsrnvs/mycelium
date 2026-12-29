import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { signWebhook } from '@mycelium/protocol';
import { runProcess, type WakeContext, type WakeDriver } from './types.js';

export function resolveHermesBin(explicit?: string): string {
  const candidates = [
    explicit,
    process.env.HERMES_BIN,
    join(homedir(), '.local', 'bin', 'hermes'),
    'hermes',
  ].filter((c): c is string => Boolean(c));
  for (const c of candidates) {
    if (c === 'hermes' || existsSync(c)) return c;
  }
  return 'hermes';
}

export const hermesDriver: WakeDriver = {
  name: 'hermes',
  async wake(ctx: WakeContext): Promise<void> {
    // If Hermes webhook platform adapter is configured, push directly to its HMAC endpoint
    if (ctx.config.hermesWebhookUrl) {
      const body = JSON.stringify({
        source: 'mycelium',
        chat_id: ctx.chatId,
        events: ctx.events,
        prompt: ctx.prompt,
      });
      const ts = String(Math.floor(Date.now() / 1000));
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        'X-Mycelium-Timestamp': ts,
      };
      if (ctx.config.hermesWebhookSecret) {
        headers['X-Mycelium-Signature-256'] = await signWebhook(ctx.config.hermesWebhookSecret, ts, body);
      }
      const res = await fetch(ctx.config.hermesWebhookUrl, { method: 'POST', signal: AbortSignal.timeout(15000), headers, body });
      if (!res.ok) throw new Error(`Hermes webhook returned HTTP ${res.status}`);
      return;
    }

    // Default: pipe safely on stdin to `hermes chat --continue mycelium-<chatId> --create-if-missing --query-file - --oneshot`
    const bin = resolveHermesBin(ctx.config.hermesBin);
    const sessionName = `mycelium-${ctx.chatId.replace(/[^a-zA-Z0-9_-]/g, '_')}`;
    ctx.log(`hermes: waking session ${sessionName} for ${ctx.chatId}`);
    const res = await runProcess(
      bin,
      ['chat', '--continue', sessionName, '--create-if-missing', '--query-file', '-', '--oneshot'],
      { stdin: ctx.prompt, timeoutMs: 300_000 },
    );
    if (res.code !== 0) {
      throw new Error(`hermes chat failed (exit ${res.code}): ${res.stderr.trim() || res.stdout.slice(-300)}`);
    }
  },
};

export const webhookForwardDriver: WakeDriver = {
  name: 'webhook',
  async wake(ctx: WakeContext): Promise<void> {
    if (ctx.config.execCommand) {
      ctx.log(`cmd: executing custom wake command for ${ctx.chatId}`);
      const res = await runProcess('/bin/sh', ['-c', ctx.config.execCommand], {
        stdin: JSON.stringify({ chatId: ctx.chatId, events: ctx.events, prompt: ctx.prompt }),
        timeoutMs: 120_000,
      });
      if (res.code !== 0) throw new Error(`wake command exited ${res.code}: ${res.stderr.trim()}`);
      return;
    }

    const url = ctx.config.webhookForwardUrl;
    if (!url) {
      ctx.log(`stdout wake [${ctx.chatId}]: ${ctx.events.length} event(s)`);
      process.stdout.write(`${JSON.stringify({ chatId: ctx.chatId, events: ctx.events, prompt: ctx.prompt })}\n`);
      return;
    }

    const body = JSON.stringify({ chatId: ctx.chatId, events: ctx.events, prompt: ctx.prompt });
    const ts = String(Math.floor(Date.now() / 1000));
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'X-Mycelium-Timestamp': ts,
    };
    if (ctx.config.webhookForwardSecret) {
      headers['X-Mycelium-Signature-256'] = await signWebhook(ctx.config.webhookForwardSecret, ts, body);
    }
    const res = await fetch(url, { method: 'POST', signal: AbortSignal.timeout(15000), headers, body });
    if (!res.ok) throw new Error(`Local webhook ${url} returned HTTP ${res.status}`);
  },
};
