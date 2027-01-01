import { existsSync, readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import * as apps from './apps.ts';
import { cookie, COOKIE, hasPassword, login, logout, validSession } from './auth.ts';
import { setToken, tokenHosts } from './git.ts';
import { appPage, homePage, loginPage, SCRIPT, STYLE } from './pages.ts';
import { checkName, getApp, hasApp, listApps, type Access } from './store.ts';
import { ZeusError } from './util.ts';

export const PORT = Number(process.env.ZEUS_PORT ?? 8600);
/** What each app is doing now, and why its last action failed. */
const busy = new Map<string, string>();
const errors = new Map<string, string>();

function background(name: string, label: string, work: () => Promise<unknown>) {
  if (busy.has(name)) throw new ZeusError(`"${name}" is busy: ${busy.get(name)}.`);
  busy.set(name, label);
  errors.delete(name);
  work().catch((e) => {
    if (!(e instanceof ZeusError)) console.error(e);
    errors.set(name, e.message);
  }).finally(() => busy.delete(name));
}

async function readForm(req: IncomingMessage): Promise<URLSearchParams> {
  let body = '';
  for await (const chunk of req.setEncoding('utf8')) if ((body += chunk).length > 200_000) throw new ZeusError('That form is too large.');
  return new URLSearchParams(body);
}

function settingsFrom(form: URLSearchParams): apps.Settings {
  const env: Record<string, string> = {};
  for (const line of (form.get('env') ?? '').split(/\r?\n/).filter((l) => l.trim())) {
    const at = line.indexOf('=');
    if (at < 1) throw new ZeusError(`Write "${line}" as KEY=VALUE.`);
    env[line.slice(0, at).trim()] = line.slice(at + 1);
  }
  const text = (key: string, fallback: string) => form.get(key)?.trim() || fallback;
  return {
    branch: text('branch', ''), port: Number(text('port', '0')), dataPath: text('dataPath', '/data'),
    healthPath: text('healthPath', '/'), memory: text('memory', '512m'), cpus: text('cpus', '1'), env,
    privateNetwork: form.get('privateNetwork') === 'yes',
    gpu: form.get('gpu') === 'yes',
  };
}

function sameOrigin(req: IncomingMessage): boolean {
  try { return new URL(req.headers.origin ?? '').host === req.headers.host; } catch { return false; }
}

/** Tailscale connects from this machine and puts the visitor's address in this header. */
const clientOf = (req: IncomingMessage) => String(req.headers['x-forwarded-for'] ?? req.socket.remoteAddress).split(',').pop()!.trim();

async function handle(req: IncomingMessage, res: ServerResponse) {
  const send = (code: number, type: string, body: string, headers = {}) =>
    void res.writeHead(code, { 'content-type': `${type}; charset=utf-8`, ...headers }).end(body);
  const go = (to: string, headers = {}) => void res.writeHead(303, { location: to, ...headers }).end();
  const path = new URL(req.url ?? '/', 'http://zeus').pathname;
  const post = req.method === 'POST';
  if (!post && req.method !== 'GET') return send(405, 'text/plain', 'Not allowed');
  // Deployed apps live on sibling addresses, so never accept a form sent from another page.
  if (post && !sameOrigin(req)) return send(403, 'text/plain', 'This form came from another site.');

  if (path === '/style.css') return send(200, 'text/css', STYLE);
  if (path === '/app.js') return send(200, 'text/javascript', SCRIPT);
  if (path === '/login') {
    if (!post) return send(200, 'text/html', loginPage(hasPassword()));
    const id = await login((await readForm(req)).get('password') ?? '', clientOf(req));
    return id ? go('/', { 'set-cookie': cookie(id) }) : send(401, 'text/html', loginPage(hasPassword(), 'That password is not right.'));
  }
  const session = req.headers.cookie?.split(/; */).find((c) => c.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1);
  if (!validSession(session)) return go('/login');

  const home = async (message?: string) => {
    const rows = await Promise.all(listApps().map(async (app) => ({ app, state: busy.get(app.name) ?? (await apps.status(app)) })));
    send(message ? 400 : 200, 'text/html', homePage(rows, tokenHosts(), message));
  };
  if (path === '/' && !post) return home();
  if (path === '/logout' && post) { logout(session); return go('/login', { 'set-cookie': cookie('') }); }
  if (path === '/status') {
    const all = await Promise.all(listApps().map(async (a) => [a.name, { state: await apps.status(a), busy: busy.get(a.name), error: errors.get(a.name) }]));
    return send(200, 'application/json', JSON.stringify(Object.fromEntries(all)));
  }
  if (path === '/tokens' && post) {
    const form = await readForm(req);
    try { setToken((form.get('host') ?? '').trim(), (form.get('token') ?? '').trim()); } catch (e: any) { return home(e.message); }
    return go('/');
  }
  if (path === '/apps' && post) {
    const form = await readForm(req);
    try {
      const repo = (form.get('repo') ?? '').trim();
      const app = await apps.createApp(repo, form.get('name')?.trim() || undefined, settingsFrom(form));
      background(app.name, 'deploying', () => apps.deploy(app.name));
      return go(`/apps/${app.name}`);
    } catch (e: any) { return home(e.message); }
  }

  const [, name, verb] = path.match(/^\/apps\/([a-z0-9-]+)(?:\/([a-z-]+))?$/) ?? [];
  if (!name || !hasApp(checkName(name))) return send(404, 'text/plain', 'Not found');
  const app = getApp(name);
  const detail = async (message?: string) =>
    send(message ? 400 : 200, 'text/html', appPage(app, busy.get(name) ?? (await apps.status(app)), message ?? errors.get(name)));
  if (!post) {
    if (!verb) return detail();
    if (verb === 'logs') return send(200, 'text/plain', await apps.logs(name));
    if (verb === 'deploy-log') return send(200, 'text/plain', existsSync(apps.deployLog(name)) ? readFileSync(apps.deployLog(name), 'utf8') : '');
    return send(404, 'text/plain', 'Not found');
  }
  const form = await readForm(req);
  try {
    switch (verb) {
      case 'deploy': background(name, 'deploying', () => apps.deploy(name)); break;
      case 'start': background(name, 'starting', () => apps.start(name)); break;
      case 'stop': background(name, 'stopping', () => apps.stop(name)); break;
      case 'rollback': background(name, 'rolling back', () => apps.rollback(name)); break;
      case 'access': background(name, 'changing access', () => apps.setAccess(name, form.get('access') as Access)); break;
      case 'settings': {
        const settings = settingsFrom(form);
        if (busy.has(name)) throw new ZeusError(`"${name}" is busy: ${busy.get(name)}.`);
        await apps.configure(name, settings);
        if (app.current && !app.stopped) background(name, 'restarting', () => apps.start(name));
        break;
      }
      case 'delete':
        if (form.get('confirm')?.trim() !== name) throw new ZeusError(`Type "${name}" to confirm.`);
        background(name, 'deleting', () => apps.remove(name, form.get('data') === 'yes'));
        break;
      default: return send(404, 'text/plain', 'Not found');
    }
    return go(`/apps/${name}`);
  } catch (e: any) { return detail(e.message); }
}

export function serve(port = PORT) {
  const server = createServer((req, res) => {
    res.setHeader('content-security-policy', "default-src 'none'; style-src 'self'; script-src 'self'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'");
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('referrer-policy', 'same-origin');
    res.setHeader('cache-control', 'no-store');
    handle(req, res).catch((e) => {
      console.error(e);
      if (!res.headersSent) res.writeHead(500, { 'content-type': 'text/plain' });
      res.end('Something went wrong. See: journalctl --user -u zeus');
    });
  });
  server.listen(port, '127.0.0.1', () => console.log(`Zeus is on http://127.0.0.1:${port}`));
  return server;
}
