import { spawn } from 'node:child_process';
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export const HOME = process.env.ZEUS_HOME ?? join(homedir(), '.local/share/zeus');
export const CONFIG = process.env.ZEUS_CONFIG ?? join(homedir(), '.config/zeus');
export const UNITS = join(homedir(), '.config/containers/systemd');

export type Log = (text: string) => void;
/** An error whose message is meant for the user. */
export class ZeusError extends Error {}

type RunOptions = { env?: Record<string, string>; log?: Log; timeoutMs?: number; allowFail?: boolean };

/** Run a command without a shell. Output goes to `log` as it arrives and is also returned. */
export function run(cmd: string, args: string[], o: RunOptions = {}): Promise<{ code: number; out: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      env: { ...process.env, ...o.env },
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: o.timeoutMs ?? 60_000,
    });
    let out = '';
    const onText = (text: string) => {
      out = (out + text).slice(-1_000_000);
      o.log?.(text);
    };
    child.stdout.setEncoding('utf8').on('data', onText);
    child.stderr.setEncoding('utf8').on('data', onText);
    child.on('error', reject);
    child.on('close', (code, signal) => {
      if (code === 0 || (o.allowFail && code !== null)) return resolve({ code: code!, out: out.trim() });
      const why = signal ? `was stopped (${signal}, possibly a timeout)` : `failed with exit code ${code}`;
      reject(new ZeusError(`${cmd} ${args[0]} ${why}: ${out.trim().slice(-600)}`));
    });
  });
}

/** Make text from apps and builds safe to print: control codes could rewrite what the terminal shows. */
export const printable = (text: string) => text.replace(/\r+\n/g, '\n')
  .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, (c) => `\\x${c.charCodeAt(0).toString(16).padStart(2, '0')}`);

/** Write a file atomically, readable only by this user. */
export function writePrivate(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, text, { mode: 0o600 });
  renameSync(tmp, path);
}
