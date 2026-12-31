// Deploys real containers with rootless Podman and systemd, then removes them.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

const cache = join(homedir(), '.cache');
mkdirSync(cache, { recursive: true });
const dir = mkdtempSync(join(cache, 'zeus-test-'));
Object.assign(process.env, { ZEUS_HOME: join(dir, 'home'), ZEUS_CONFIG: join(dir, 'config'), ZEUS_ALLOW_FILE_REPOS: '1' });
const apps = await import('../src/apps.ts');
const { appContainer } = await import('../src/units.ts');
const { getApp } = await import('../src/store.ts');

const { run } = await import('../src/util.ts');

const repo = join(dir, 'repo');
const git = (...a: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@localhost', ...a]);
function commit(version: string, dockerfile?: string) {
  mkdirSync(repo, { recursive: true });
  if (!existsSync(join(repo, '.git'))) git('init', '-q');
  // Runs as a non-root user, and adds a line to /data at every start.
  writeFileSync(join(repo, 'Dockerfile'), dockerfile ?? `FROM docker.io/library/busybox:1
USER 1000
EXPOSE 4000
STOPSIGNAL SIGKILL
CMD echo ${version} >> /data/starts; mkdir -p /tmp/www; { echo "${version} $GREETING"; cat /data/starts; } > /tmp/www/index.html; exec httpd -f -p $PORT -h /tmp/www
`);
  git('add', '-A');
  git('commit', '-qm', version);
}
const name = `zt${process.pid}`;
const get = async () => (await fetch(`http://127.0.0.1:${getApp(name).hostPort}/`)).text();

after(async () => {
  await apps.remove(name, true).catch(() => {});
  // Kept data belongs to a container user, so remove it from inside the user namespace.
  execFileSync('podman', ['unshare', 'rm', '-rf', '--', dir]);
});

test('deploy, redeploy, failed build, rollback, stop, start and delete', async () => {
  commit('v1');
  await apps.createApp(`file://${repo}`, name, { env: { GREETING: 'hi there 100%' } });
  await apps.deploy(name);
  assert.equal(getApp(name).current!.port, 4000);
  assert.match(await get(), /^v1 hi there 100%\nv1\n/);

  const listener = createServer((s) => s.end()).listen(0, '0.0.0.0');
  await new Promise((r) => listener.once('listening', r));
  const reachesHost = async () => (await run('podman', ['exec', appContainer(name), 'timeout', '5', 'nc', '-z', '-w', '3',
    'host.containers.internal', String((listener.address() as AddressInfo).port)], { allowFail: true })).code === 0;
  try {
    assert.equal(await reachesHost(), false, 'private addresses are blocked by default');
    await apps.configure(name, { privateNetwork: true });
    await apps.start(name);
    assert.equal(await reachesHost(), true, 'and can be allowed');
    await apps.configure(name, { privateNetwork: false });
    await apps.start(name);
    assert.equal(await reachesHost(), false);
  } finally { listener.close(); }

  commit('v2');
  await apps.deploy(name);
  assert.match(await get(), /^v2 .*\nv1\n(v1\n)*v2\n/, 'data from v1 is still there');

  commit('v3', 'FROM docker.io/library/alpine:3\nRUN false\n');
  await assert.rejects(apps.deploy(name));
  assert.match(await get(), /^v2 /, 'a broken build leaves v2 running');

  await apps.rollback(name);
  assert.match(await get(), /^v1 /);

  await apps.stop(name);
  assert.equal(await apps.status(getApp(name)), 'stopped');
  await assert.rejects(get());
  await apps.start(name);
  assert.equal(await apps.status(getApp(name)), 'running');
  assert.match(await get(), /^v1 [^]*v2\n/);

  await apps.remove(name);
  assert.ok(existsSync(join(dir, 'home/apps', name, 'data')), 'delete keeps data by default');
  await apps.remove(name, true);
  assert.ok(!existsSync(join(dir, 'home/apps', name)), 'kept data can be deleted later');
});
