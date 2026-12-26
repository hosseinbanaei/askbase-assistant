import './env.ts';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { buildApp } from '../src/app.ts';
import { makeWorld } from './helpers.ts';

const world = await makeWorld('fjordline');
const { server, stop } = buildApp({ db: world.db });
await new Promise<void>((r) => server.listen(0, r));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
after(() => { stop(); server.close(); });

const send = (method: string, path: string, body?: string, headers: Record<string, string> = {}) =>
  fetch(base + path, { method, body, headers: { 'x-requested-with': 'askbase', ...headers } });

async function signIn(): Promise<string> {
  const r = await send('POST', '/api/login', JSON.stringify({ email: 'owner@fjordline.example', password: 'correct-horse-battery' }));
  return r.headers.get('set-cookie')!.split(';')[0]!;
}

test('malformed input is answered with a client error, never a 500', async () => {
  const cookie = await signIn();
  const cases: [string, Promise<Response>, number][] = [
    ['unparsable request target', send('GET', '//'), 400],
    ['bad percent encoding in a route parameter', send('GET', '/api/admin/documents/%zz', undefined, { cookie }), 404],
    ['bad percent encoding in a file name header', send('POST', '/api/admin/documents', 'x', { cookie, 'x-filename': '%zz' }), 400],
    ['unparsable Origin header', send('POST', '/api/login', '{}', { origin: 'null' }), 403],
    ['JSON null body', send('POST', '/api/login', 'null'), 400],
    ['JSON null body on the public widget', send('POST', '/api/widget/conversations', 'null'), 400],
  ];
  for (const [name, response, status] of cases) assert.equal((await response).status, status, name);
  assert.equal((await send('GET', '/api/health')).status, 200);
});

test('console chat ignores an unknown clearance value', async () => {
  const cookie = await signIn();
  const r = await send('POST', '/api/admin/chat', JSON.stringify({ text: 'What is your return window?', clearance: 'everything' }), { cookie });
  assert.equal(r.status, 200);
  assert.match(await r.text(), /"grounded":true/);
});

test('allowed origins cannot smuggle a CSP directive, and CSV cells cannot start a formula with a tab', async () => {
  const cookie = await signIn();
  const saved = await send('PUT', '/api/admin/settings', JSON.stringify({ channels: { widget: { allowedOrigins: ['https://ok.example', 'https://x.example;sandbox'] } } }), { cookie });
  assert.deepEqual((await saved.json() as any).settings.channels.widget.allowedOrigins, ['https://ok.example']);
  world.db.prepare('INSERT INTO leads (id, tenant_id, name, source) VALUES (?,?,?,?)').run('l1', world.tenantId, '\t=1+1', 'test');
  const csv = await (await send('GET', '/api/admin/leads.csv', undefined, { cookie })).text();
  assert.ok(csv.includes(`"'\t=1+1"`), csv);
});
