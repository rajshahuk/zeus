import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';

const dir = mkdtempSync(join(tmpdir(), 'zeus-server-'));
Object.assign(process.env, { ZEUS_HOME: join(dir, 'home'), ZEUS_CONFIG: join(dir, 'config') });
const { serve } = await import('../src/server.ts');
const { setPassword } = await import('../src/auth.ts');
const { createApp } = await import('../src/apps.ts');
const server = serve(0);
let base = '';
before(async () => {
  if (!server.listening) await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => server.close());

const post = (path: string, body: Record<string, string>, headers = {}) =>
  fetch(base + path, { method: 'POST', body: new URLSearchParams(body), redirect: 'manual', headers: { origin: base, ...headers } });
const signIn = async (password: string) => (await post('/login', { password })).headers.get('set-cookie')?.split(';')[0] ?? '';

test('sign-in guards every page and action', async () => {
  assert.equal(await signIn(''), '', 'no password set means nobody can sign in');
  await setPassword('correct horse');
  for (const path of ['/', '/status', '/apps/x', '/apps/x/logs'])
    assert.equal((await fetch(base + path, { redirect: 'manual' })).headers.get('location'), '/login');
  assert.equal((await post('/apps', { repo: 'https://example.com/x' })).headers.get('location'), '/login');
  assert.equal(await signIn('wrong password'), '');

  const cookie = await signIn('correct horse');
  assert.equal((await fetch(base, { headers: { cookie } })).status, 200);
  assert.equal((await post('/apps', { repo: 'https://example.com/x' }, { cookie, origin: 'https://evil.example' })).status, 403);
  await setPassword('another password');
  assert.equal((await fetch(base, { headers: { cookie }, redirect: 'manual' })).status, 303, 'a new password signs out old sessions');
});

test('pages escape text and refuse bad input', async () => {
  await setPassword('correct horse');
  const cookie = await signIn('correct horse');
  await createApp('https://example.com/x/demo', 'demo', { env: { A: '</textarea><script>alert(1)</script>' } });
  const page = await (await fetch(`${base}/apps/demo`, { headers: { cookie } })).text();
  assert.ok(!page.includes('<script>alert'));
  assert.equal((await post('/apps', { repo: 'file:///etc' }, { cookie })).status, 400);
  assert.equal((await post('/apps/demo/delete', { confirm: 'nope' }, { cookie })).status, 400);
  assert.equal((await fetch(`${base}/apps/nothing`, { headers: { cookie } })).status, 404);
});
