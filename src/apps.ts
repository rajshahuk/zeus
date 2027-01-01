import { appendFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { checkFirewall } from './firewall.ts';
import { clone } from './git.ts';
import { appDir, dataDir, getApp, hasApp, listApps, saveApp, validate, withLock, type Access, type App, type Release } from './store.ts';
import { appContainer, checkGpu, appService, podService, removeUnits, SECRET, shareContainer, shareDir, shareService, systemctl, writeUnits } from './units.ts';
import { CONFIG, HOME, run, writePrivate, ZeusError, type Log } from './util.ts';

export type Settings = Partial<Pick<App, 'branch' | 'port' | 'dataPath' | 'healthPath' | 'memory' | 'cpus' | 'privateNetwork' | 'gpu' | 'env'>>;
export const deployLog = (name: string) => join(appDir(name), 'deploy.log');
const podman = (args: string[], o = {}) => run('podman', args, o);

export function nameFromRepo(repo: string): string {
  const last = repo.replace(/\/+$/, '').replace(/\.git$/, '').split('/').pop() ?? '';
  return last.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^[^a-z]+|-+$/g, '').slice(0, 40).replace(/-+$/, '');
}

const portFree = (port: number) => new Promise<boolean>((resolve) => {
  const server = createServer().once('error', () => resolve(false));
  server.listen(port, '127.0.0.1', () => server.close(() => resolve(true)));
});

async function pickHostPort(): Promise<number> {
  const used = new Set(listApps().map((a) => a.hostPort));
  for (let port = 18000; port < 19000; port++) if (!used.has(port) && (await portFree(port))) return port;
  throw new ZeusError('No free local port between 18000 and 18999.');
}

export async function createApp(repo: string, name = nameFromRepo(repo), settings: Settings = {}): Promise<App> {
  const app: App = {
    name, repo, branch: '', port: 0, hostPort: 0, dataPath: '/data', healthPath: '/', memory: '512m', cpus: '1', privateNetwork: false, gpu: false,
    env: {}, stopped: false, access: 'off', address: '', current: null, previous: null, lastDeploy: null, ...settings,
  };
  validate(app);
  return withLock('_create', async () => {
    if (hasApp(name)) throw new ZeusError(`An app called "${name}" already exists. Redeploy it, or choose another name.`);
    app.hostPort = await pickHostPort();
    mkdirSync(dataDir(name), { recursive: true, mode: 0o700 });
    saveApp(app);
    return app;
  });
}

async function build(app: App, log: Log): Promise<Release> {
  mkdirSync(join(HOME, 'tmp'), { recursive: true, mode: 0o700 });
  const dir = mkdtempSync(join(HOME, 'tmp', `${app.name}-`));
  try {
    log(`Cloning ${app.repo}\n`);
    const commit = await clone(app, join(dir, 'src'), log);
    const dockerfile = join(dir, 'src', 'Dockerfile');
    // A symlink could point the build at a file outside the repo.
    if (!lstatSync(dockerfile, { throwIfNoEntry: false })?.isFile())
      throw new ZeusError('This repo has no Dockerfile in its top folder. Add one and deploy again.');
    const image = `localhost/zeus/${app.name}:${Date.now()}-${commit}`;
    log(`Building ${image}\n`);
    await podman(['build', '--tag', image, '--file', dockerfile, join(dir, 'src')], { log, timeoutMs: 1_800_000 });
    let port = app.port;
    if (!port) {
      const info = JSON.parse((await podman(['image', 'inspect', '--format', '{{json .Config.ExposedPorts}}', image])).out);
      const exposed = Object.keys(info ?? {}).filter((p) => p.endsWith('/tcp')).map((p) => parseInt(p, 10));
      port = exposed.length === 1 ? exposed[0] : 3000;
    }
    return { image, commit, port, at: new Date().toISOString() };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function healthy(app: App, seconds = 60): Promise<boolean> {
  const url = `http://127.0.0.1:${app.hostPort}${app.healthPath}`;
  for (const end = Date.now() + seconds * 1000; Date.now() < end; await sleep(500)) {
    try {
      const r = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(5000) });
      await r.body?.cancel();
      if (r.status < 500) return true;
    } catch { /* not listening yet */ }
  }
  return false;
}

/** Start `release` and wait until it answers. */
async function activate(app: App, release: Release): Promise<boolean> {
  if (!app.privateNetwork) checkFirewall();
  if (app.gpu) checkGpu();
  const podChanged = await writeUnits(app, release);
  await systemctl('reset-failed', appService(app.name), podService(app.name)).catch(() => {});
  if (podChanged) await systemctl('restart', podService(app.name));
  else await systemctl('start', podService(app.name));
  // The pod starts its container by itself; restart it to pick up a new image or settings.
  await systemctl('restart', appService(app.name));
  if (app.access !== 'off') await systemctl('start', shareService(app.name));
  return healthy(app);
}

/** Podman answers 0 for yes and 1 for no. Anything else means it could not tell. */
async function exists(kind: 'pod' | 'container', name: string): Promise<boolean> {
  const { code, out } = await podman([kind, 'exists', name], { allowFail: true });
  if (code > 1) throw new ZeusError(`Could not check whether ${name} is running: ${out}`);
  return code === 0;
}

/** Stop an app and make sure it is gone, so it is never reported as stopped while still running or shared. */
async function stopUnits(name: string) {
  const pod = `zeus-${name}`;
  // This also fails when the app was never started, so what counts is whether the pod is still there.
  await systemctl('stop', podService(name)).catch(() => {});
  if (!(await exists('pod', pod))) return;
  await podman(['pod', 'rm', '--force', '--time=10', pod], { allowFail: true });
  if (await exists('pod', pod)) throw new ZeusError(`"${name}" could not be stopped, so it may still be running and shared. Check: podman pod ps`);
}

/** Switch to `next`. If it does not become healthy, go back to `app.current`. */
async function swap(app: App, next: Release, log: Log): Promise<void> {
  log('Starting the new version\n');
  let ok = false;
  try { ok = await activate(app, next); } catch (e: any) { log(`${e.message}\n`); }
  if (ok) return;
  log((await podman(['logs', '--tail=40', appContainer(app.name)], { allowFail: true })).out + '\n');
  const problem = `The new version did not answer on port ${next.port} at ${app.healthPath}.`;
  if (!app.current) {
    await stopUnits(app.name);
    throw new ZeusError(`${problem} The app is stopped.`);
  }
  log('Restoring the previous version\n');
  const back = await activate(app, app.current).catch(() => false);
  throw new ZeusError(`${problem} ${back ? 'The version that was running before is back.' : 'Restoring the earlier version also failed.'}`);
}

async function prune(app: App) {
  const keep = new Set([app.current?.image, app.previous?.image]);
  const { out } = await podman(['images', '--filter', `reference=localhost/zeus/${app.name}`, '--format', '{{.Repository}}:{{.Tag}}']);
  for (const image of out.split('\n').filter((i) => i && !keep.has(i))) await podman(['rmi', '--force', image], { allowFail: true });
}

export function deploy(name: string, echo: Log = () => {}): Promise<App> {
  return withLock(name, async () => {
    const app = getApp(name);
    writePrivate(deployLog(name), '');
    const log: Log = (text) => { appendFileSync(deployLog(name), text); echo(text); };
    const finish = (ok: boolean, message: string) => {
      app.lastDeploy = { at: new Date().toISOString(), ok, message };
      saveApp(app);
      log(message + '\n');
    };
    try {
      const release = await build(app, log);
      app.stopped = false;
      await swap(app, release, log);
      app.previous = app.current;
      app.current = release;
      finish(true, `Deployed ${release.commit}.`);
    } catch (e: any) {
      finish(false, e.message);
      throw e;
    } finally {
      await prune(app).catch((e) => log(`Could not remove old images: ${e.message}\n`));
    }
    return app;
  });
}

const deployed = (app: App): Release => {
  if (!app.current) throw new ZeusError(`"${app.name}" has not been deployed successfully yet.`);
  return app.current;
};

export const stop = (name: string) => withLock(name, async () => {
  const app = getApp(name);
  app.stopped = true;
  if (app.current) await writeUnits(app, app.current); // drops start-at-boot
  await stopUnits(name);
  saveApp(app);
});

/** Start or restart the current version. */
export const start = (name: string) => withLock(name, async () => {
  const app = getApp(name);
  app.stopped = false;
  const ok = await activate(app, deployed(app));
  saveApp(app);
  if (!ok) throw new ZeusError(`"${name}" started but is not answering at ${app.healthPath}. Check its logs.`);
});

export const rollback = (name: string) => withLock(name, async () => {
  const app = getApp(name);
  if (!app.previous) throw new ZeusError(`"${name}" has no earlier version to go back to.`);
  app.stopped = false;
  await swap(app, app.previous, () => {});
  [app.current, app.previous] = [app.previous, app.current];
  saveApp(app);
});

/** Save settings. They take effect at the next start or deploy. */
export const configure = (name: string, settings: Settings) => withLock(name, async () => {
  const app = { ...getApp(name), ...settings };
  if (settings.port && app.current) app.current.port = settings.port;
  saveApp(app);
});

/** Hand the OAuth secret to Podman, which passes it only to Tailscale containers. */
async function installSecret() {
  const file = join(CONFIG, 'tailscale-secret');
  if (!existsSync(file)) throw new ZeusError(`Sharing needs a Tailscale OAuth client secret in ${file}. See the README.`);
  const prepared = join(CONFIG, `.tailscale-secret.${process.pid}`);
  writePrivate(prepared, `${readFileSync(file, 'utf8').trim()}?ephemeral=false&preauthorized=true`);
  try { await podman(['secret', 'create', '--replace', SECRET, prepared]); } finally { rmSync(prepared, { force: true }); }
}

async function joinedAddress(name: string): Promise<string> {
  for (const end = Date.now() + 90_000; Date.now() < end; await sleep(1000)) {
    const r = await podman(['exec', shareContainer(name), 'tailscale', 'status', '--json', '--peers=false'], { allowFail: true });
    try {
      const s = JSON.parse(r.out);
      if (s.BackendState === 'Running' && s.Self?.DNSName) return `https://${s.Self.DNSName.replace(/\.$/, '')}`;
    } catch { /* still starting */ }
  }
  throw new ZeusError(`"${name}" could not join Tailscale. Check: journalctl --user -u ${shareService(name)}`);
}

export const setAccess = (name: string, access: Access) => withLock(name, async () => {
  const app = getApp(name);
  const release = deployed(app);
  const before = app.access;
  app.access = access;
  validate(app);
  if (access === 'off') {
    // Save first: whatever goes wrong next, the app must not come back shared.
    app.address = '';
    saveApp(app);
    const podChanged = await writeUnits(app, release);
    await systemctl('stop', shareService(name)).catch(() => {});
    if (podChanged && !app.stopped) await systemctl('restart', podService(name));
    if (await exists('container', shareContainer(name))) throw new ZeusError('The Tailscale container is still running, so the app may still be shared.');
    return;
  }
  if (app.stopped) throw new ZeusError('Start the app before sharing it.');
  await installSecret();
  if (!app.privateNetwork) checkFirewall();
  saveApp(app);
  if (await writeUnits(app, release)) await systemctl('restart', podService(name));
  if (before === 'off') await systemctl('reset-failed', shareService(name)).catch(() => {});
  // Restarting applies the new setting at once, rather than relying on the container noticing the file.
  await systemctl('restart', shareService(name));
  app.address = await joinedAddress(name);
  saveApp(app);
  // The first request makes Tailscale fetch the HTTPS certificate, which can take a while.
  for (const end = Date.now() + 60_000; Date.now() < end; await sleep(2000)) {
    try {
      const r = await fetch(app.address, { redirect: 'manual', signal: AbortSignal.timeout(20_000) });
      await r.body?.cancel();
      if (r.status !== 502) return;
    } catch { /* certificate not ready */ }
  }
  throw new ZeusError(`${app.address} is set up but is not answering yet. The certificate may need a few more minutes.`);
});

/** Remove an app. Its data stays on disk unless `withData` is true. */
export const remove = (name: string, withData = false) => withLock(name, async () => {
  // With the app already gone, this can still clear the data it left behind.
  if (hasApp(name) || !withData || !existsSync(dataDir(name))) {
    const app = getApp(name);
    await stopUnits(name);
    await removeUnits(name);
    app.current = app.previous = null;
    await prune(app);
  }
  // Files in the data folder can belong to container users, so delete them from inside the user namespace.
  if (withData) await podman(['unshare', 'rm', '-rf', '--', dataDir(name)]);
  for (const file of ['env', 'deploy.log', 'app.json']) rmSync(join(appDir(name), file), { force: true });
  rmSync(shareDir(name), { recursive: true, force: true });
  if (!existsSync(dataDir(name))) rmSync(appDir(name), { recursive: true, force: true });
});

export async function status(app: App): Promise<string> {
  if (!app.current) return app.lastDeploy ? 'deploy failed' : 'not deployed';
  const { out } = await run('systemctl', ['--user', 'show', '--property=ActiveState', '--value', appService(app.name)]);
  if (out === 'active') return 'running';
  if (app.stopped) return 'stopped';
  return out === 'activating' ? 'restarting' : out === 'inactive' ? 'stopped' : out;
}

export const logs = async (name: string, lines = 200) =>
  (await run('journalctl', ['--user', '--no-pager', '-o', 'cat', '-n', String(lines), `CONTAINER_NAME=${appContainer(getApp(name).name)}`])).out;
