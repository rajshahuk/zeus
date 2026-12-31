import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { CONFIG, writePrivate, ZeusError } from './util.ts';

const FILE = join(CONFIG, 'password.json');
const DAYS = 30;
const hash = promisify(scrypt) as (password: string, salt: Buffer, length: number) => Promise<Buffer>;
const sessions = new Map<string, { expires: number; password: string }>();
const stored = () => (existsSync(FILE) ? readFileSync(FILE, 'utf8') : '');

export const hasPassword = () => stored() !== '';

export async function setPassword(password: string): Promise<void> {
  if (password.length < 10) throw new ZeusError('Use a password of at least 10 characters.');
  const salt = randomBytes(16);
  writePrivate(FILE, JSON.stringify({ salt: salt.toString('hex'), hash: (await hash(password, salt, 32)).toString('hex') }));
}

const clients = new Map<string, { queue: Promise<unknown>; waiting: number }>();
let hashing: Promise<unknown> = Promise.resolve();
/**
 * Check a password. Each client's attempts run one at a time and its failures wait a second, which makes
 * guessing slow without letting one client keep another from signing in.
 */
export async function login(password: string, client = ''): Promise<string | null> {
  const mine = clients.get(client) ?? { queue: Promise.resolve(), waiting: 0 };
  if (mine.waiting >= 10) return null;
  mine.waiting++;
  clients.set(client, mine);
  const attempt = mine.queue.then(async () => {
    const text = stored();
    if (!text) return null;
    const saved = JSON.parse(text);
    // Hashing uses a lot of memory, so only one runs at a time across all clients.
    const hashed = hashing.then(() => hash(password, Buffer.from(saved.salt, 'hex'), 32));
    hashing = hashed.catch(() => {});
    if (!timingSafeEqual(await hashed, Buffer.from(saved.hash, 'hex'))) {
      await new Promise((r) => setTimeout(r, 1000));
      return null;
    }
    const id = randomBytes(32).toString('hex');
    sessions.set(id, { expires: Date.now() + DAYS * 86_400_000, password: text });
    return id;
  });
  mine.queue = attempt.catch(() => {});
  try { return await attempt; } finally { if (--mine.waiting === 0) clients.delete(client); }
}

/** Changing the password signs everyone out, because each session remembers the one it used. */
export function validSession(id: string | undefined): boolean {
  const s = id ? sessions.get(id) : undefined;
  if (s && s.expires > Date.now() && s.password === stored()) return true;
  if (id) sessions.delete(id);
  return false;
}
export const logout = (id: string | undefined) => { if (id) sessions.delete(id); };
export const COOKIE = '__Host-zeus';
export const cookie = (id: string) => `${COOKIE}=${id}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${id ? DAYS * 86_400 : 0}`;
