import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import type { InboxEvent } from '@mycelium/protocol';
import type { LocalMyceliumConfig } from '../config.js';

export interface WakeContext {
  home: string;
  config: LocalMyceliumConfig;
  ownedConversation?: boolean;
  reply?: (text: string, quiet: boolean) => Promise<void>;
  selfHandle: string;
  chatId: string;
  events: InboxEvent[];
  prompt: string;
  log: (line: string) => void;
}

export const UUID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;

/** The app may already have launched. An automatic retry could open another thread. */
export class UnconfirmedWake extends Error {}

/** A durable queue receipt is distinct from a completed turn. */
export type WakeResult = void | 'queued';

export function scopedMcp(ctx: WakeContext) {
  const cli = fileURLToPath(new URL('../../bin/mycelium.mjs', import.meta.url));
  return { command: process.execPath, args: [cli, 'mcp', '--home', ctx.home, '--chat', ctx.chatId] };
}

export interface WakeDriver {
  readonly name: string;
  wake(ctx: WakeContext): Promise<WakeResult>;
}

export function runProcess(
  command: string,
  args: string[],
  opts: { stdin?: string; cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number } = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: opts.cwd,
      env: opts.env ?? process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
    child.on('error', reject);
    child.stdin.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code !== 'EPIPE') reject(err);
    });

    let timer: ReturnType<typeof setTimeout> | undefined;
    if (opts.timeoutMs) {
      timer = setTimeout(() => {
        child.kill('SIGTERM');
        reject(new Error(`${command} timed out after ${opts.timeoutMs}ms`));
      }, opts.timeoutMs);
    }

    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
      resolve({ code: code ?? 1, stdout, stderr });
    });

    if (opts.stdin !== undefined) {
      child.stdin.write(opts.stdin);
    }
    child.stdin.end();
  });
}
