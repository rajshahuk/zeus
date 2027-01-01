import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { HOME, writePrivate, ZeusError } from './util.ts';

export type Release = { image: string; commit: string; port: number; at: string };
export type Access = 'off' | 'tailnet' | 'public';
export type App = {
  name: string;
  repo: string;
  branch: string; // empty: the repo's default branch
  port: number; // 0: use the image's EXPOSE, or 3000
  hostPort: number;
  dataPath: string;
  healthPath: string;
  memory: string;
  cpus: string;
  privateNetwork?: boolean; // true: may connect to private and Tailscale addresses
  gpu?: boolean; // true: may use this machine's graphics device
  env: Record<string, string>;
  stopped: boolean;
  access: Access;
  address: string; // https link once shared
  current: Release | null;
  previous: Release | null;
  lastDeploy: { at: string; ok: boolean; message: string } | null;
};

const APPS = join(HOME, 'apps');
export const appDir = (name: string) => join(APPS, checkName(name));
export const dataDir = (name: string) => join(appDir(name), 'data');
const appFile = (name: string) => join(appDir(name), 'app.json');

export function checkName(name: string): string {
  if (!/^[a-z]([a-z0-9-]{0,38}[a-z0-9])?$/.test(name))
    throw new ZeusError('App names need 1-40 lowercase letters, digits or dashes, starting with a letter.');
  return name;
}

/** These values end up in unit files, so each is limited to characters that are safe there. */
export function validate(app: App): App {
  checkName(app.name);
  let url: URL;
  try { url = new URL(app.repo); } catch { throw new ZeusError('The repo must be a full https:// link.'); }
  const fileAllowed = process.env.ZEUS_ALLOW_FILE_REPOS === '1' && url.protocol === 'file:';
  if (url.protocol !== 'https:' && !fileAllowed) throw new ZeusError('The repo must be an https:// link.');
  if (url.username || url.password) throw new ZeusError('Do not put credentials in the link. Use "zeus token" instead.');
  const check = (ok: boolean, message: string) => { if (!ok) throw new ZeusError(message); };
  check(/^([A-Za-z0-9_][\w./-]*)?$/.test(app.branch), 'That branch name is not supported.');
  check(Number.isInteger(app.port) && app.port >= 0 && app.port < 65536, 'The port must be between 1 and 65535.');
  check(/^(\/[\w.-]+)+$/.test(app.dataPath) && !app.dataPath.split('/').includes('..'), 'The data path must be absolute, such as /data.');
  check(/^\/[\w./?=&-]*$/.test(app.healthPath), 'The health path must start with /.');
  check(/^[1-9]\d*[mg]$/.test(app.memory), 'Memory must look like 512m or 2g.');
  check(/^\d+(\.\d+)?$/.test(app.cpus) && Number(app.cpus) > 0, 'CPUs must be a number such as 1 or 0.5.');
  check([undefined, true, false].includes(app.privateNetwork), 'Private network must be allow or block.');
  check([undefined, true, false].includes(app.gpu), 'Graphics must be allow or block.');
  check(['off', 'tailnet', 'public'].includes(app.access), 'Access must be off, tailnet or public.');
  for (const [key, value] of Object.entries(app.env)) {
    check(/^[A-Za-z_]\w*$/.test(key), `"${key}" is not a valid variable name.`);
    check(!/[\r\n\0]/.test(value), `The value of ${key} must be a single line.`);
  }
  return app;
}

export function listApps(): App[] {
  if (!existsSync(APPS)) return [];
  return readdirSync(APPS).filter((n) => existsSync(join(APPS, n, 'app.json'))).sort().map(getApp);
}

export function getApp(name: string): App {
  if (!existsSync(appFile(name))) throw new ZeusError(`There is no app called "${name}".`);
  return JSON.parse(readFileSync(appFile(name), 'utf8'));
}

export const hasApp = (name: string) => existsSync(appFile(name));
export const saveApp = (app: App) => writePrivate(appFile(app.name), JSON.stringify(validate(app), null, 2) + '\n');

/** Hold a lock across processes, so the web page and command line cannot change one app at once. */
export async function withLock<T>(name: string, work: () => Promise<T>): Promise<T> {
  mkdirSync(join(HOME, 'locks'), { recursive: true, mode: 0o700 });
  const path = join(HOME, 'locks', name);
  const take = () => { const fd = openSync(path, 'wx', 0o600); writeSync(fd, String(process.pid)); closeSync(fd); };
  try { take(); } catch (e: any) {
    if (e.code !== 'EEXIST') throw e;
    const pid = Number(readFileSync(path, 'utf8'));
    let alive = true;
    try { if (pid) process.kill(pid, 0); } catch (k: any) { alive = k.code !== 'ESRCH'; }
    if (alive) throw new ZeusError(`Another action on "${name}" is still running.`);
    rmSync(path, { force: true });
    take();
  }
  try { return await work(); } finally { rmSync(path, { force: true }); }
}
