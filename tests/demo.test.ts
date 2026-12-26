import './env.ts';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';

process.env.DEMO_MODE = 'true';
// Imported after the flag: the configuration is read once, at import time.
const { openDb, get, run } = await import('../src/db.ts');
const { buildApp } = await import('../src/app.ts');
const { resetDemoIfStale } = await import('../src/demo.ts');
const { config } = await import('../src/config.ts');

const db = openDb(':memory:');
assert.equal(await resetDemoIfStale(db), true);
const { server, stop } = buildApp({ db });
await new Promise<void>((r) => server.listen(0, r));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
after(() => { stop(); server.close(); });

const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(base + path, { method: 'POST', headers: { 'x-requested-with': 'askbase', 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
const enter = async (role: string) => (await post('/api/demo/session', { role })).headers.get('set-cookie')!.split(';')[0]!;

test('the demo publishes its accounts, has no sign-up and ignores outbound keys', async () => {
  const cfg = await (await fetch(`${base}/api/public/config`)).json();
  assert.deepEqual(cfg.demo.accounts.map((a: { role: string }) => a.role), ['owner', 'admin', 'operator']);
  assert.equal(cfg.signup, false);
  assert.equal(config.telegram.token + config.n8n.url, '');
  assert.equal((await post('/api/login', { email: cfg.demo.accounts[1].email, password: cfg.demo.password })).status, 200);
});

test('every demo role signs in with one click, unknown roles do not', async () => {
  for (const role of ['owner', 'admin', 'operator']) {
    const me = await (await fetch(`${base}/api/admin/me`, { headers: { cookie: await enter(role) } })).json();
    assert.equal(me.user.role, role);
  }
  assert.equal((await post('/api/demo/session', { role: 'root' })).status, 400);
});

test('team changes and large uploads are refused, and visitor addresses are not logged', async () => {
  const cookie = await enter('owner');
  assert.equal((await post('/api/admin/team', { name: 'X', email: 'x@example.com', role: 'operator' }, { cookie })).status, 403);
  const big = await fetch(`${base}/api/admin/documents`, { method: 'POST', headers: { 'x-requested-with': 'askbase', cookie, 'x-filename': 'big.txt' }, body: 'a'.repeat(600 * 1024) });
  assert.equal(big.status, 413);
  const put = await fetch(`${base}/api/admin/settings`, { method: 'PUT', headers: { 'x-requested-with': 'askbase', 'content-type': 'application/json', cookie }, body: JSON.stringify({ ai: { providers: ['openai'] } }) });
  assert.equal(put.status, 403);
  await post('/api/login', { email: 'someone@example.com', password: 'x' });
  assert.equal(get(db, `SELECT COUNT(*) n FROM audit_log WHERE ip IS NOT NULL OR actor = 'someone@example.com'`)!.n, 0);
});

test('the Mini App preview gives each visitor an own identity', async () => {
  const id = async () => new URLSearchParams((await (await fetch(`${base}/api/dev/telegram-initdata`)).json()).initData).get('user');
  assert.notEqual(await id(), await id());
});

test('a stale workspace is restored, a fresh one is left alone', async () => {
  assert.equal(await resetDemoIfStale(db), false);
  const count = () => get(db, 'SELECT (SELECT COUNT(*) FROM documents) d, (SELECT COUNT(*) FROM chunks_fts) c, (SELECT COUNT(*) FROM users) u')!;
  const before = count();
  run(db, 'DELETE FROM documents');
  run(db, `UPDATE tenants SET created_at = datetime('now', '-7 hours')`);
  assert.equal(await resetDemoIfStale(db), true);
  assert.deepEqual(count(), before);
});
