import assert from 'node:assert/strict';
import { mkdtempSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const dir = mkdtempSync(join(tmpdir(), 'zeus-unit-'));
process.env.ZEUS_HOME = join(dir, 'home');
process.env.ZEUS_CONFIG = join(dir, 'config');
const { createApp, nameFromRepo, remove, stop } = await import('../src/apps.ts');
const { login, setPassword } = await import('../src/auth.ts');
const { printable } = await import('../src/util.ts');
const { hasApp, validate, withLock } = await import('../src/store.ts');
const { renderFirewall } = await import('../src/firewall.ts');
const { checkGpu, renderContainer, renderNodes, renderPod } = await import('../src/units.ts');
const { gitEnv, setToken } = await import('../src/git.ts');

const app = (extra = {}) => ({
  name: 'a', repo: 'https://example.com/x/y', branch: '', port: 0, hostPort: 18000, dataPath: '/data', healthPath: '/',
  memory: '512m', cpus: '1', env: {}, stopped: false, access: 'off' as const, address: '', current: null, previous: null, lastDeploy: null, ...extra,
});

test('names come from the repo link', () => {
  assert.equal(nameFromRepo('https://github.com/me/My_App.git'), 'my-app');
  assert.equal(nameFromRepo('https://github.com/me/123-site/'), 'site');
});

test('unsafe settings are refused', () => {
  validate(app());
  for (const bad of [
    { name: '../x' }, { repo: 'git@github.com:a/b' }, { repo: 'file:///etc' }, { repo: 'https://u:p@example.com/x' },
    { branch: '--upload-pack=x' }, { dataPath: '/data\nExec=x' }, { dataPath: '/a/../b' }, { memory: '1g --privileged' },
    { env: { A: 'x\nB=y' } }, { env: { 'A B': 'x' } }, { port: 70000 },
  ]) assert.throws(() => validate(app(bad)), `accepted ${JSON.stringify(bad)}`);
});

test('a token is private and only sent to its own host', () => {
  setToken('example.com', 'sekret');
  assert.equal(statSync(join(dir, 'config/git-tokens.json')).mode & 0o777, 0o600);
  assert.equal(gitEnv('https://example.com/x').GIT_CONFIG_KEY_0, 'http.https://example.com/.extraHeader');
  assert.equal(gitEnv('https://other.com/x').GIT_CONFIG_COUNT, undefined);
});

test('apps are kept off private networks unless allowed', () => {
  const release = { image: 'x', commit: 'x', port: 3000, at: '' };
  assert.match(renderPod(app(), release), /ExecStartPost=.* firewall a\n/, 'also for apps saved before this setting existed');
  assert.doesNotMatch(renderPod(app({ privateNetwork: true }), release), /firewall/);
  const rules = renderFirewall(['203.0.113.7/24', '2001:db8::7/64']);
  assert.match(rules, /private4 .*100\.64\.0\.0\/10.*203\.0\.113\.7\/24/);
  assert.match(rules, /private6 .*fc00::\/7.*2001:db8::7\/64/);
});

test('an app sees the graphics device only when allowed', () => {
  const release = { image: 'x', commit: 'x', port: 3000, at: '' };
  const nodes = ['/dev/dri/renderD128'];
  assert.doesNotMatch(renderContainer(app(), release, nodes), /AddDevice|keep-groups/, 'also for apps saved before this setting existed');
  assert.match(renderContainer(app({ gpu: true }), release, nodes), /\nAddDevice=\/dev\/dri\/renderD128\nPodmanArgs=--group-add=keep-groups\n/);
  for (const name of ['card0', 'renderD129', 'renderD128']) writeFileSync(join(dir, name), '');
  assert.deepEqual(renderNodes(dir), [join(dir, 'renderD128'), join(dir, 'renderD129')]);
  assert.deepEqual(renderNodes(join(dir, 'missing')), []);
  assert.throws(() => checkGpu([]), /no graphics device/);
  assert.throws(() => checkGpu([join(dir, 'missing')]), /render/);
  checkGpu(renderNodes(dir));
  assert.throws(() => validate(app({ gpu: 'yes' })), /allow or block/);
});

test('one client guessing passwords does not lock out another', async () => {
  await setPassword('correct horse');
  const guesses = Array.from({ length: 10 }, () => login('wrong guess', 'guesser'));
  assert.equal(await login('correct horse', 'guesser'), null, 'a client with ten attempts waiting is refused');
  const start = Date.now();
  assert.ok(await login('correct horse', 'owner'));
  assert.ok(Date.now() - start < 5000, 'without waiting for the ten guesses');
  await Promise.all(guesses);
});

test('control codes are not sent to the terminal', () => {
  assert.equal(printable('a\tb\r\n\x1b]0;x\x07\x9b\rc é'), 'a\tb\n\\x1b]0;x\\x07\\x9b\\x0dc é');
});

test('an app that will not stop is not reported as stopped or deleted', async () => {
  await createApp('https://example.com/x/stuck', 'stuck');
  // Stand-ins for the real commands: stopping fails, and Podman says the pod exists or cannot tell.
  const path = process.env.PATH;
  writeFileSync(join(dir, 'systemctl'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  process.env.PATH = dir;
  try {
    for (const [code, message] of [[0, /may still be running/], [125, /Could not check/]] as const) {
      writeFileSync(join(dir, 'podman'), `#!/bin/sh\nexit ${code}\n`, { mode: 0o755 });
      await assert.rejects(stop('stuck'), message);
      await assert.rejects(remove('stuck'), message);
      assert.ok(hasApp('stuck'));
    }
  } finally { process.env.PATH = path; }
});

test('one action per app at a time', async () => {
  await withLock('a', async () => { await assert.rejects(withLock('a', async () => {}), /still running/); });
  await withLock('a', async () => {});
});
