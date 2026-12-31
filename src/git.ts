import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { App } from './store.ts';
import { CONFIG, run, writePrivate, ZeusError, type Log } from './util.ts';

const TOKENS = join(CONFIG, 'git-tokens.json');
const tokens = (): Record<string, string> => (existsSync(TOKENS) ? JSON.parse(readFileSync(TOKENS, 'utf8')) : {});

export const tokenHosts = () => Object.keys(tokens()).sort();

export function setToken(host: string, token: string): void {
  if (!/^[a-z0-9.-]+(:\d+)?$/.test(host)) throw new ZeusError('The host should look like github.com.');
  const all = tokens();
  if (token) all[host] = token; else delete all[host];
  writePrivate(TOKENS, JSON.stringify(all, null, 2) + '\n');
}

/** Git settings passed by environment, so a token never appears in arguments, .git/config or logs. */
export function gitEnv(repo: string): Record<string, string> {
  const url = new URL(repo);
  const env: Record<string, string> = {
    GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
    GIT_ALLOW_PROTOCOL: process.env.ZEUS_ALLOW_FILE_REPOS === '1' ? 'https:file' : 'https',
  };
  const token = url.protocol === 'https:' ? tokens()[url.host] : undefined;
  if (token) Object.assign(env, {
    GIT_CONFIG_COUNT: '2',
    GIT_CONFIG_KEY_0: `http.https://${url.host}/.extraHeader`,
    GIT_CONFIG_VALUE_0: `Authorization: Basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`,
    GIT_CONFIG_KEY_1: 'http.followRedirects', // never carry the token to another address
    GIT_CONFIG_VALUE_1: 'false',
  });
  return env;
}

export async function clone(app: App, dir: string, log: Log): Promise<string> {
  const branch = app.branch ? ['--branch', app.branch] : [];
  await run('git', ['clone', '--depth=1', ...branch, '--', app.repo, dir], { env: gitEnv(app.repo), log, timeoutMs: 300_000 });
  return (await run('git', ['-C', dir, 'rev-parse', '--short=10', 'HEAD'])).out;
}
