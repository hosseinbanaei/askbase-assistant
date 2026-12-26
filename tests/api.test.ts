import './env.ts';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { buildApp } from '../src/app.ts';
import { makeWorld } from './helpers.ts';
import { all, get } from '../src/db.ts';
import { addUser } from '../src/auth.ts';
import { createTenant } from '../src/tenants.ts';
import { RateLimiter } from '../src/security.ts';
import { makeDocx } from '../scripts/make-samples.ts';

const calls: { url: string; init: RequestInit }[] = [];
let n8nBehaviour: 'ok' | 'down' = 'ok';
const fakeFetch: typeof fetch = async (url, init) => {
  const u = String(url);
  calls.push({ url: u, init: init ?? {} });
  if (u.startsWith('http://n8n.test')) return n8nBehaviour === 'ok' ? new Response('{}', { status: 200 }) : new Response('boom', { status: 502 });
  if (u.startsWith('https://api.telegram.org/')) return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
  throw new Error(`unexpected outbound request: ${u}`);
};

const world = await makeWorld('fjordline', { n8nUrl: 'http://n8n.test/webhook/askbase', fetchImpl: fakeFetch });
const { app, server, stop } = buildApp({ db: world.db, fetchImpl: fakeFetch });
await new Promise<void>((r) => server.listen(0, r));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
after(() => { stop(); server.close(); });

async function call(method: string, path: string, opts: { body?: unknown; raw?: Buffer; cookie?: string; headers?: Record<string, string>; csrf?: boolean } = {}) {
  const headers: Record<string, string> = { ...opts.headers };
  if (opts.cookie) headers.cookie = opts.cookie;
  if (opts.csrf !== false && opts.cookie) headers['x-requested-with'] = 'askbase';
  let body: BodyInit | undefined;
  if (opts.raw) body = opts.raw as unknown as BodyInit;
  else if (opts.body !== undefined) { headers['content-type'] = 'application/json'; body = JSON.stringify(opts.body); }
  const res = await fetch(base + path, { method, headers, body });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: res.status, json, text, headers: res.headers };
}

async function signIn(email: string, password: string): Promise<string> {
  const r = await call('POST', '/api/login', { body: { email, password }, headers: { 'x-requested-with': 'askbase' } });
  assert.equal(r.status, 200, r.text);
  return r.headers.get('set-cookie')!.split(';')[0]!;
}

// Lead submissions are limited to 5 per hour per address; lift that for the suite, keep it for its own test.
const realLeadLimit = app.limits.lead;
app.limits.lead = new RateLimiter(10_000, 1000);
const owner = await signIn('owner@fjordline.example', 'correct-horse-battery');
const { user: opUser } = await addUser(world.db, world.tenantId, { email: 'op@fjordline.example', name: 'Op', role: 'operator', password: 'operator-password-1' });
const operator = await signIn(opUser.email, 'operator-password-1');
const siteKey = get(world.db, 'SELECT site_key FROM tenants WHERE id = ?', world.tenantId)!.site_key as string;

// ---------- authentication and authorization ----------

test('admin API requires a session', async () => {
  for (const path of ['/api/admin/me', '/api/admin/documents', '/api/admin/leads', '/api/admin/conversations', '/api/admin/settings', '/api/admin/audit']) {
    assert.equal((await call('GET', path)).status, 401, path);
  }
});

test('wrong password is rejected and audited without revealing which part was wrong', async () => {
  const r = await call('POST', '/api/login', { body: { email: 'owner@fjordline.example', password: 'nope' }, headers: { 'x-requested-with': 'askbase' } });
  assert.equal(r.status, 401);
  const unknown = await call('POST', '/api/login', { body: { email: 'ghost@fjordline.example', password: 'nope' }, headers: { 'x-requested-with': 'askbase' } });
  assert.equal(unknown.json.error, r.json.error);
  assert.ok(get(world.db, `SELECT 1 FROM audit_log WHERE action = 'login.failed'`));
});

test('state-changing admin requests without the CSRF header are refused', async () => {
  const r = await call('DELETE', '/api/admin/leads/x', { cookie: owner, csrf: false });
  assert.equal(r.status, 403);
  const cross = await call('POST', '/api/admin/knowledge/reindex', { cookie: owner, headers: { origin: 'https://evil.example' } });
  assert.equal(cross.status, 403);
});

test('session cookie is HttpOnly and SameSite', async () => {
  const r = await call('POST', '/api/login', { body: { email: 'owner@fjordline.example', password: 'correct-horse-battery' }, headers: { 'x-requested-with': 'askbase' } });
  const cookie = r.headers.get('set-cookie')!;
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Lax/);
});

test('operators cannot manage knowledge, settings, team or delete data', async () => {
  assert.equal((await call('POST', '/api/admin/documents', { cookie: operator, raw: Buffer.from('x'), headers: { 'x-filename': 'a.txt' } })).status, 403);
  assert.equal((await call('PUT', '/api/admin/settings', { cookie: operator, body: {} })).status, 403);
  assert.equal((await call('GET', '/api/admin/team', { cookie: operator })).status, 403);
  assert.equal((await call('GET', '/api/admin/audit', { cookie: operator })).status, 403);
  assert.equal((await call('POST', '/api/admin/privacy/erase', { cookie: operator, body: { email: 'a@b.co' } })).status, 403);
  assert.equal((await call('GET', '/api/admin/documents', { cookie: operator })).status, 200);
});

test('operators ask with staff clearance, owners with full clearance', async () => {
  const ask = async (cookie: string) => {
    const r = await call('POST', '/api/admin/chat', { cookie, body: { text: 'What is the supplier cost and margin of the Fjord 2 tent?' } });
    return r.text;
  };
  assert.doesNotMatch(await ask(operator), /Pricing and Margins/);
  assert.match(await ask(owner), /Pricing and Margins/);
});

test('tenant isolation over HTTP: another workspace owner cannot see or touch these records', async () => {
  const { user } = await createTenant(world.db, { slug: 'rival', name: 'Rival Shop', ownerEmail: 'boss@rival.example', ownerName: 'Boss', password: 'rival-password-123' });
  const rival = await signIn(user.email, 'rival-password-123');
  const doc = get(world.db, 'SELECT id FROM documents WHERE tenant_id = ? LIMIT 1', world.tenantId)!;
  const conv = get(world.db, 'SELECT id FROM conversations WHERE tenant_id = ? LIMIT 1', world.tenantId) ?? undefined;
  assert.equal((await call('GET', `/api/admin/documents/${doc.id}`, { cookie: rival })).status, 404);
  assert.equal((await call('DELETE', `/api/admin/documents/${doc.id}`, { cookie: rival })).status, 404);
  assert.equal((await call('PATCH', `/api/admin/documents/${doc.id}`, { cookie: rival, body: { access: 'public' } })).status, 404);
  assert.equal((await call('GET', '/api/admin/documents', { cookie: rival })).json.documents.length, 0);
  if (conv) assert.equal((await call('GET', `/api/admin/conversations/${conv.id}`, { cookie: rival })).status, 404);
  assert.ok(get(world.db, 'SELECT 1 FROM documents WHERE id = ?', doc.id));
});

test('demo login works only when explicitly enabled and reaches the demo workspace', async () => {
  const r = await call('POST', '/api/demo/session', { headers: { 'x-requested-with': 'askbase' } });
  assert.equal(r.status, 200);
  const me = await call('GET', '/api/admin/me', { cookie: r.headers.get('set-cookie')!.split(';')[0]! });
  assert.equal(me.json.tenant.slug, 'fjordline');
});

// ---------- uploads and document lifecycle ----------

const upload = (cookie: string, name: string, data: Buffer, extra: Record<string, string> = {}) =>
  call('POST', '/api/admin/documents', { cookie, raw: data, headers: { 'x-filename': name, ...extra } });

test('upload validation: wrong type, empty, fake PDF, binary text and oversized files are rejected with a reason', async () => {
  assert.equal((await upload(owner, 'run.exe', Buffer.from('MZ'))).status, 422);
  assert.equal((await upload(owner, 'empty.txt', Buffer.alloc(0))).status, 422);
  const fake = await upload(owner, 'fake.pdf', Buffer.from('this is not a pdf'));
  assert.equal(fake.status, 422);
  assert.match(fake.json.error, /not a valid PDF/);
  assert.equal((await upload(owner, 'bin.txt', Buffer.from([1, 2, 0, 3]))).status, 422);
  const big = await call('POST', '/api/admin/documents', { cookie: owner, raw: Buffer.alloc(11 * 1024 * 1024, 97), headers: { 'x-filename': 'big.txt' } });
  assert.ok([413, 422].includes(big.status));
  assert.equal(get(world.db, `SELECT COUNT(*) n FROM documents WHERE filename IN ('run.exe','empty.txt','fake.pdf','bin.txt','big.txt') AND status = 'indexed'`)!.n, 0);
});

test('a failed upload is listed with its failure reason', async () => {
  const list = await call('GET', '/api/admin/documents', { cookie: owner });
  const failed = list.json.documents.find((d: any) => d.filename === 'fake.pdf');
  assert.equal(failed.status, 'failed');
  assert.match(failed.error, /PDF/);
});

test('document lifecycle: upload, answer from it, update it, delete it', async () => {
  const ask = async (q: string) => (await call('POST', '/api/admin/chat', { cookie: owner, body: { text: q } })).text;
  const v1 = await upload(owner, 'gift-wrap.md', Buffer.from('# Gift wrapping\n\nGift wrapping costs 4 EUR per parcel and takes one extra day.'), { 'x-access': 'public' });
  assert.equal(v1.status, 201);
  assert.equal(v1.json.document.status, 'indexed');
  assert.match(await ask('How much is gift wrapping?'), /4 EUR/);

  const v2 = await call('PUT', `/api/admin/documents/${v1.json.document.id}`, { cookie: owner, raw: Buffer.from('# Gift wrapping\n\nGift wrapping is free for orders above 100 EUR.'), headers: { 'x-filename': 'gift-wrap.md' } });
  assert.equal(v2.status, 200);
  assert.equal(v2.json.document.version, 2);
  const after = await ask('How much is gift wrapping?');
  assert.match(after, /free/);
  assert.doesNotMatch(after, /4 EUR per parcel/);

  const rejected = await call('PUT', `/api/admin/documents/${v1.json.document.id}`, { cookie: owner, raw: Buffer.from('not a pdf'), headers: { 'x-filename': 'gift-wrap.pdf' } });
  assert.equal(rejected.status, 422);
  assert.match(await ask('How much is gift wrapping?'), /free/, 'previous version stays searchable after a rejected update');

  assert.equal((await call('DELETE', `/api/admin/documents/${v1.json.document.id}`, { cookie: owner })).status, 200);
  assert.doesNotMatch(await ask('How much is gift wrapping?'), /free for orders/);
  assert.equal(get(world.db, 'SELECT COUNT(*) n FROM chunks WHERE document_id = ?', v1.json.document.id)!.n, 0);
  assert.equal(get(world.db, 'SELECT COUNT(*) n FROM chunks_fts WHERE text LIKE ?', '%Gift wrapping%')!.n, 0);
});

test('changing a document to a stricter access level takes effect immediately', async () => {
  const up = await upload(owner, 'launch-plan.md', Buffer.from('# Launch\n\nThe secret launch codename is Aurora Borealis.'), { 'x-access': 'public' });
  const widgetAsk = async (q: string) => {
    const t = (await call('POST', '/api/widget/conversations', { body: { key: siteKey } })).json.token;
    return (await call('POST', '/api/widget/messages', { headers: { authorization: `Bearer ${t}` }, body: { text: q } })).json.message?.content ?? '';
  };
  assert.match(await widgetAsk('What is the launch codename?'), /Aurora/);
  await call('PATCH', `/api/admin/documents/${up.json.document.id}`, { cookie: owner, body: { access: 'private' } });
  assert.doesNotMatch(await widgetAsk('What is the launch codename?'), /Aurora/);
});

test('DOCX upload keeps headings as citation sections', async () => {
  const docx = Buffer.from(makeDocx([{ style: 'Heading1', text: 'Loyalty' }, { style: 'Heading2', text: 'Points' }, { text: 'Members earn 2 points per euro spent in the Bergen store.' }]));
  const r = await upload(owner, 'loyalty.docx', docx);
  assert.equal(r.status, 201);
  const detail = await call('GET', `/api/admin/documents/${r.json.document.id}`, { cookie: owner });
  assert.equal(detail.json.chunks[0].heading, 'Loyalty > Points');
});

// ---------- widget ----------

test('widget: config is public, conversations need a valid site key, messages need a token', async () => {
  assert.equal((await call('GET', `/api/widget/config?key=${siteKey}`)).status, 200);
  assert.equal((await call('GET', '/api/widget/config?key=pk_wrong')).status, 404);
  assert.equal((await call('POST', '/api/widget/conversations', { body: { key: 'pk_wrong' } })).status, 404);
  assert.equal((await call('POST', '/api/widget/messages', { body: { text: 'hi' } })).status, 401);
  assert.equal((await call('POST', '/api/widget/messages', { headers: { authorization: 'Bearer forged.token' }, body: { text: 'hi' } })).status, 401);
});

test('widget: a visitor token cannot read another conversation or any admin data', async () => {
  const a = (await call('POST', '/api/widget/conversations', { body: { key: siteKey } })).json.token;
  const b = (await call('POST', '/api/widget/conversations', { body: { key: siteKey } })).json.token;
  await call('POST', '/api/widget/messages', { headers: { authorization: `Bearer ${a}` }, body: { text: 'What is your return window?' } });
  const mine = await call('GET', '/api/widget/messages', { headers: { authorization: `Bearer ${a}` } });
  const theirs = await call('GET', '/api/widget/messages', { headers: { authorization: `Bearer ${b}` } });
  assert.ok(mine.json.messages.length >= 2);
  assert.equal(theirs.json.messages.length, 0);
  assert.equal((await call('GET', '/api/admin/conversations', { headers: { authorization: `Bearer ${a}` } })).status, 401);
});

test('widget: answer streams over SSE and ends with validated citations', async () => {
  const t = (await call('POST', '/api/widget/conversations', { body: { key: siteKey } })).json.token;
  const r = await call('POST', '/api/widget/messages', { headers: { authorization: `Bearer ${t}`, accept: 'text/event-stream' }, body: { text: 'How much is express shipping?' } });
  assert.match(r.text, /event: token/);
  const final = JSON.parse(r.text.split('event: final\ndata: ')[1]!.split('\n')[0]!);
  assert.equal(final.message.grounded, true);
  assert.equal(final.message.citations[0].title, 'Shipping Policy');
  assert.equal(final.message.provider, undefined, 'internal fields are not exposed to visitors');
});

test('widget: allowed origins are enforced', async () => {
  await call('PUT', '/api/admin/settings', { cookie: owner, body: { channels: { widget: { allowedOrigins: ['https://shop.example'] } } } });
  const bad = await call('GET', `/api/widget/config?key=${siteKey}`, { headers: { origin: 'https://evil.example' } });
  assert.equal(bad.status, 403);
  const good = await call('GET', `/api/widget/config?key=${siteKey}`, { headers: { origin: 'https://shop.example' } });
  assert.equal(good.status, 200);
  assert.equal(good.headers.get('access-control-allow-origin'), 'https://shop.example');
  await call('PUT', '/api/admin/settings', { cookie: owner, body: { channels: { widget: { allowedOrigins: [] } } } });
});

test('widget: message input is validated and rate limited', async () => {
  const t = (await call('POST', '/api/widget/conversations', { body: { key: siteKey } })).json.token;
  const h = { authorization: `Bearer ${t}` };
  assert.equal((await call('POST', '/api/widget/messages', { headers: h, body: { text: '   ' } })).status, 400);
  assert.equal((await call('POST', '/api/widget/messages', { headers: h, body: { text: 42 } })).status, 400);
  const statuses: number[] = [];
  for (let i = 0; i < 25; i++) statuses.push((await call('POST', '/api/widget/messages', { headers: h, body: { text: 'return window' } })).status);
  assert.ok(statuses.includes(429), 'rate limit should trigger');
});

test('widget: feedback is stored on the visitor\'s own assistant message only', async () => {
  const t = (await call('POST', '/api/widget/conversations', { body: { key: siteKey } })).json.token;
  const h = { authorization: `Bearer ${t}` };
  const m = (await call('POST', '/api/widget/messages', { headers: h, body: { text: 'What is your return window?' } })).json.message;
  assert.equal((await call('POST', '/api/widget/feedback', { headers: h, body: { messageId: m.id, value: 1 } })).status, 200);
  assert.equal(get(world.db, 'SELECT feedback FROM messages WHERE id = ?', m.id)!.feedback, 1);
  assert.equal((await call('POST', '/api/widget/feedback', { headers: h, body: { messageId: m.id, value: 5 } })).status, 400);
  const other = (await call('POST', '/api/widget/conversations', { body: { key: siteKey } })).json.token;
  assert.equal((await call('POST', '/api/widget/feedback', { headers: { authorization: `Bearer ${other}` }, body: { messageId: m.id, value: -1 } })).status, 404);
});

// ---------- leads, escalation, automation ----------

test('lead capture validates input and triggers the n8n webhook with a valid signature', async () => {
  const t = (await call('POST', '/api/widget/conversations', { body: { key: siteKey } })).json.token;
  const h = { authorization: `Bearer ${t}` };
  assert.equal((await call('POST', '/api/widget/lead', { headers: h, body: { name: '', email: 'a@b.co' } })).status, 400);
  assert.equal((await call('POST', '/api/widget/lead', { headers: h, body: { name: 'Ann', email: 'not-an-email' } })).status, 400);
  assert.equal((await call('POST', '/api/widget/lead', { headers: h, body: { name: 'Ann' } })).status, 400);
  calls.length = 0;
  const r = await call('POST', '/api/widget/lead', { headers: h, body: { name: 'Ann Lee', email: 'ann@example.com', message: 'Call me' } });
  assert.equal(r.status, 201);
  const hook = calls.find((c) => c.url.startsWith('http://n8n.test'))!;
  assert.ok(hook, 'n8n webhook was called');
  const headers = hook.init.headers as Record<string, string>;
  const { hmacHex } = await import('../src/security.ts');
  assert.equal(headers['x-askbase-signature'], hmacHex('n8n-shared-secret', `${headers['x-askbase-timestamp']}.${hook.init.body}`));
  assert.equal(JSON.parse(String(hook.init.body)).data.email, 'ann@example.com');
  assert.equal(get(world.db, `SELECT status FROM outbox WHERE event = 'lead.created' ORDER BY created_at DESC, rowid DESC LIMIT 1`)!.status, 'delivered');
});

test('human handoff: escalation queue, operator claims and replies, visitor receives it by polling', async () => {
  const t = (await call('POST', '/api/widget/conversations', { body: { key: siteKey } })).json.token;
  const h = { authorization: `Bearer ${t}` };
  const r = await call('POST', '/api/widget/messages', { headers: h, body: { text: 'I want to talk to a real person please' } });
  assert.equal(r.json.handoff, true);
  assert.equal(r.json.message, null);
  const q = (await call('GET', '/api/admin/escalations', { cookie: operator })).json.escalations.find((e: any) => e.status === 'open');
  assert.ok(q);
  const reply = await call('POST', `/api/admin/conversations/${q.conversation_id}/reply`, { cookie: operator, body: { text: 'Hi, this is Op. How can I help?' } });
  assert.equal(reply.json.delivered, true);
  const poll = await call('GET', '/api/widget/messages', { headers: h });
  assert.equal(poll.json.status, 'with_operator');
  assert.ok(poll.json.messages.some((m: any) => m.role === 'operator' && /this is Op/.test(m.content)));
  // While a human owns the conversation the AI stays quiet.
  const silent = await call('POST', '/api/widget/messages', { headers: h, body: { text: 'What is your return window?' } });
  assert.equal(silent.json.message, null);
  await call('POST', `/api/admin/conversations/${q.conversation_id}/resolve`, { cookie: operator, body: {} });
  assert.equal(get(world.db, 'SELECT status FROM escalations WHERE conversation_id = ?', q.conversation_id)!.status, 'resolved');
});

test('failed n8n delivery is recorded, retried with backoff and shown to admins', async () => {
  n8nBehaviour = 'down';
  const t = (await call('POST', '/api/widget/conversations', { body: { key: siteKey } })).json.token;
  await call('POST', '/api/widget/lead', { headers: { authorization: `Bearer ${t}` }, body: { name: 'Bo Down', email: 'bo@example.com' } });
  const ev = get(world.db, `SELECT * FROM outbox WHERE payload LIKE '%bo@example.com%'`)!;
  assert.equal(ev.status, 'failed');
  assert.equal(ev.attempts, 1);
  assert.match(ev.last_error, /502/);
  assert.ok(ev.next_attempt_at);
  n8nBehaviour = 'ok';
  const retry = await call('POST', `/api/admin/integrations/events/${ev.id}/retry`, { cookie: owner, body: {} });
  assert.equal(retry.json.event.status, 'delivered');
});

test('n8n callbacks must be signed, and a failure callback marks the event failed', async () => {
  const ev = get(world.db, `SELECT id FROM outbox WHERE status = 'delivered' LIMIT 1`)!;
  const body = JSON.stringify({ eventId: ev.id, status: 'failed', detail: 'HubSpot 401' });
  assert.equal((await call('POST', '/api/automation/callback', { raw: Buffer.from(body) })).status, 401);
  const ts = String(Math.floor(Date.now() / 1000));
  const { hmacHex } = await import('../src/security.ts');
  const sig = hmacHex('n8n-shared-secret', `${ts}.${body}`);
  assert.equal((await call('POST', '/api/automation/callback', { raw: Buffer.from(body), headers: { 'x-askbase-timestamp': ts, 'x-askbase-signature': 'bad' } })).status, 401);
  const stale = String(Math.floor(Date.now() / 1000) - 3600);
  assert.equal((await call('POST', '/api/automation/callback', { raw: Buffer.from(body), headers: { 'x-askbase-timestamp': stale, 'x-askbase-signature': hmacHex('n8n-shared-secret', `${stale}.${body}`) } })).status, 401);
  const ok = await call('POST', '/api/automation/callback', { raw: Buffer.from(body), headers: { 'x-askbase-timestamp': ts, 'x-askbase-signature': sig } });
  assert.equal(ok.status, 200);
  const row = get(world.db, 'SELECT status, last_error FROM outbox WHERE id = ?', ev.id)!;
  assert.equal(row.status, 'failed');
  assert.match(row.last_error, /HubSpot 401/);
});

test('privacy erase removes a person\'s leads, conversation and local copies', async () => {
  const t = (await call('POST', '/api/widget/conversations', { body: { key: siteKey } })).json.token;
  await call('POST', '/api/widget/messages', { headers: { authorization: `Bearer ${t}` }, body: { text: 'What is your return window?' } });
  await call('POST', '/api/widget/lead', { headers: { authorization: `Bearer ${t}` }, body: { name: 'Erin Gone', email: 'erin.gone@example.com' } });
  const lead = get(world.db, `SELECT conversation_id FROM leads WHERE email = 'erin.gone@example.com'`)!;
  const r = await call('POST', '/api/admin/privacy/erase', { cookie: owner, body: { email: 'erin.gone@example.com' } });
  assert.equal(r.json.leads, 1);
  assert.equal(get(world.db, 'SELECT COUNT(*) n FROM conversations WHERE id = ?', lead.conversation_id)!.n, 0);
  assert.equal(get(world.db, `SELECT COUNT(*) n FROM outbox WHERE payload LIKE '%erin.gone%'`)!.n, 0);
  assert.ok(get(world.db, `SELECT 1 FROM audit_log WHERE action = 'privacy.erased'`));
});

test('lead submissions are rate limited per address', async () => {
  app.limits.lead = realLeadLimit;
  const t = (await call('POST', '/api/widget/conversations', { body: { key: siteKey } })).json.token;
  const statuses: number[] = [];
  for (let i = 0; i < 7; i++) statuses.push((await call('POST', '/api/widget/lead', { headers: { authorization: `Bearer ${t}` }, body: { name: `Rate ${i}`, email: `rate${i}@example.com` } })).status);
  assert.deepEqual(statuses.slice(0, 5), [201, 201, 201, 201, 201]);
  assert.equal(statuses[6], 429);
});

test('settings validation rejects bad values and changes are audited', async () => {
  assert.equal((await call('PUT', '/api/admin/settings', { cookie: owner, body: { ai: { temperature: 7 } } })).status, 400);
  assert.equal((await call('PUT', '/api/admin/settings', { cookie: owner, body: { ai: { providers: ['evil'] } } })).status, 400);
  assert.equal((await call('PUT', '/api/admin/settings', { cookie: owner, body: { brand: { color: 'red' } } })).status, 400);
  assert.equal((await call('PUT', '/api/admin/settings', { cookie: owner, body: { brand: { title: 'Ask Fjord' } } })).status, 200);
  assert.ok(get(world.db, `SELECT 1 FROM audit_log WHERE action = 'settings.updated'`));
});

test('analytics overview reflects real activity', async () => {
  const r = await call('GET', '/api/admin/overview', { cookie: operator });
  assert.equal(r.status, 200);
  assert.ok(r.json.totals.questions > 0);
  assert.ok(r.json.totals.grounded > 0);
  assert.ok(Array.isArray(r.json.gaps));
});

test('operators and admins may not read secrets: no endpoint returns API keys or tokens', async () => {
  for (const path of ['/api/admin/settings', '/api/admin/channels', '/api/admin/integrations']) {
    const text = (await call('GET', path, { cookie: owner })).text;
    assert.doesNotMatch(text, /123456:TEST-TOKEN|n8n-shared-secret|hook-secret|test-secret-test/);
  }
});

test('static pages are served with a restrictive CSP', async () => {
  const r = await fetch(base + '/app/');
  assert.ok([200, 404].includes(r.status));
  if (r.status === 200) assert.match(r.headers.get('content-security-policy')!, /default-src 'self'/);
  assert.equal((await fetch(base + '/../../etc/passwd')).status === 200, false);
  assert.equal((await fetch(base + '/shared/..%2f..%2fpackage.json')).status === 200, false);
});

test('database of this test world still contains no cross-tenant rows', () => {
  const bad = all(world.db, `SELECT c.id FROM chunks c JOIN documents d ON d.id = c.document_id WHERE c.tenant_id != d.tenant_id`);
  assert.equal(bad.length, 0);
});

void before; void app;
