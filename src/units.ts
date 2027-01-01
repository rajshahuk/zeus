import { accessSync, constants, existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { appDir, dataDir, type App, type Release } from './store.ts';
import { run, UNITS, writePrivate, ZeusError } from './util.ts';

export const podService = (name: string) => `zeus-${name}-pod.service`;
export const appService = (name: string) => `zeus-${name}-app.service`;
export const appContainer = (name: string) => `zeus-${name}-app`;
const podFile = (name: string) => join(UNITS, `zeus-${name}.pod`);
const containerFile = (name: string) => join(UNITS, `zeus-${name}-app.container`);
export const shareService = (name: string) => `zeus-${name}-ts.service`;
export const shareContainer = (name: string) => `zeus-${name}-ts`;
const shareFile = (name: string) => join(UNITS, `zeus-${name}-ts.container`);
export const shareDir = (name: string) => join(appDir(name), 'tailscale');
export const SECRET = 'zeus-tailscale';
const envFile = (name: string) => join(appDir(name), 'env');

export const systemctl = (...args: string[]) => run('systemctl', ['--user', ...args], { timeoutMs: 180_000 });

export function renderPod(app: App, release: Release): string {
  // ExitPolicy=continue keeps the pod up while its only container restarts.
  // The app's container starts after the pod, so if the firewall fails to load the app does not run.
  const firewall = `\n[Service]\nExecStartPost="${process.execPath}" "${join(import.meta.dirname, 'cli.ts')}" firewall ${app.name}\n`;
  return `[Pod]
PodName=zeus-${app.name}
ExitPolicy=continue
PublishPort=127.0.0.1:${app.hostPort}:${release.port}
${app.privateNetwork ? '' : firewall}${app.stopped ? '' : '\n[Install]\nWantedBy=default.target\n'}`;
}

/** The graphics devices used for work such as video encoding. Screens (card*) are left out. */
export const renderNodes = (dir = '/dev/dri') =>
  existsSync(dir) ? readdirSync(dir).filter((n) => /^renderD\d+$/.test(n)).sort().map((n) => `${dir}/${n}`) : [];

export function checkGpu(nodes = renderNodes()): void {
  if (!nodes.length) throw new ZeusError('This machine has no graphics device in /dev/dri. Turn the graphics setting off.');
  for (const node of nodes) {
    try { accessSync(node, constants.R_OK | constants.W_OK); } catch {
      throw new ZeusError(`Zeus cannot use ${node}. Run: sudo usermod -aG render $USER, then restart the machine.`);
    }
  }
}

export function renderContainer(app: App, release: Release, nodes = renderNodes()): string {
  // keep-groups carries your "render" group in, which is what grants use of the device.
  const gpu = app.gpu ? `${nodes.map((n) => `AddDevice=${n}\n`).join('')}PodmanArgs=--group-add=keep-groups\n` : '';
  // ":U" gives the data folder to whichever user the image runs as.
  return `[Container]
ContainerName=${appContainer(app.name)}
Image=${release.image}
Pull=never
Pod=zeus-${app.name}.pod
EnvironmentFile=${envFile(app.name)}
Volume=${dataDir(app.name)}:${app.dataPath}:U
NoNewPrivileges=true
PodmanArgs=--memory=${app.memory} --cpus=${app.cpus} --pids-limit=1024
${gpu}
[Service]
Restart=always
RestartSec=2
TimeoutStopSec=30
`;
}

/** The Tailscale container that sits beside a shared app and gives it its own name. */
export function renderShare(app: App): string {
  return `[Container]
ContainerName=${shareContainer(app.name)}
Image=docker.io/tailscale/tailscale:stable
Pod=zeus-${app.name}.pod
Secret=${SECRET},type=env,target=TS_AUTHKEY
Environment=TS_HOSTNAME=${app.name} TS_USERSPACE=true TS_AUTH_ONCE=true TS_STATE_DIR=/var/lib/tailscale
Environment=TS_EXTRA_ARGS=--advertise-tags=tag:zeus TS_SERVE_CONFIG=/serve/serve.json
Volume=${shareDir(app.name)}/state:/var/lib/tailscale
Volume=${shareDir(app.name)}/serve:/serve:ro
PodmanArgs=--memory=256m

[Service]
Restart=always
RestartSec=5
TimeoutStartSec=300
`;
}

export function renderServe(app: App, port: number): string {
  const site = '${TS_CERT_DOMAIN}:443';
  return JSON.stringify({
    TCP: { 443: { HTTPS: true } },
    Web: { [site]: { Handlers: { '/': { Proxy: `http://127.0.0.1:${port}` } } } },
    AllowFunnel: { [site]: app.access === 'public' },
  });
}

/** Write the unit files. Returns true if the pod itself changed and must be restarted. */
export async function writeUnits(app: App, release: Release): Promise<boolean> {
  const pod = renderPod(app, release);
  const old = existsSync(podFile(app.name)) ? readFileSync(podFile(app.name), 'utf8') : '';
  const env = { ...app.env, PORT: String(release.port) };
  writePrivate(envFile(app.name), Object.entries(env).map(([k, v]) => `${k}=${v}\n`).join(''));
  writePrivate(podFile(app.name), pod);
  writePrivate(containerFile(app.name), renderContainer(app, release));
  if (app.access === 'off') rmSync(shareFile(app.name), { force: true });
  else {
    mkdirSync(join(shareDir(app.name), 'state'), { recursive: true, mode: 0o700 });
    writePrivate(join(shareDir(app.name), 'serve/serve.json'), renderServe(app, release.port));
    writePrivate(shareFile(app.name), renderShare(app));
  }
  await systemctl('daemon-reload');
  const running = (text: string) => text.split('\n[Install]')[0]; // start-at-boot does not affect a running pod
  return running(old) !== running(pod);
}

export async function removeUnits(name: string): Promise<void> {
  rmSync(podFile(name), { force: true });
  rmSync(containerFile(name), { force: true });
  rmSync(shareFile(name), { force: true });
  await systemctl('daemon-reload');
}
