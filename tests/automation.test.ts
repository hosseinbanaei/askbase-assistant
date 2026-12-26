import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeWorld } from './helpers.ts';
import { all, get } from '../src/db.ts';
import { createLead, startConversation, escalate } from '../src/chat/service.ts';
import { MAX_ATTEMPTS, signPayload, verifySignature } from '../src/automation/outbox.ts';

test('without n8n, events are recorded locally and labelled as local only (never as synced)', async () => {
  const w = await makeWorld();
  const lead = await createLead(w.svc, w.tenantId, 'widget', { name: 'Kari Nord', email: 'kari@example.com', company: 'Nord AS' });
  const ev = get(w.db, 'SELECT * FROM outbox WHERE event = ?', 'lead.created')!;
  assert.equal(ev.status, 'recorded_local');
  assert.equal(w.svc.automation.connected, false);
  const kinds = all(w.db, 'SELECT kind, data FROM local_records').map((r) => r.kind).sort();
  assert.deepEqual(kinds, ['crm', 'followup', 'notification', 'sheet']);
  for (const r of all(w.db, 'SELECT data FROM local_records')) assert.match(r.data, /local|not |admin console/i, 'every local record says what it is not');
  assert.ok(lead.id);
});

test('without n8n, an escalation produces a local notification only', async () => {
  const w = await makeWorld();
  await escalate(w.svc, startConversation(w.svc, { tenantId: w.tenantId, channel: 'widget' }), 'Visitor asked for a person');
  assert.equal(get(w.db, 'SELECT status FROM outbox WHERE event = ?', 'escalation.created')!.status, 'recorded_local');
  assert.equal(all(w.db, `SELECT 1 FROM local_records WHERE kind = 'notification'`).length, 1);
});

test('with n8n, a lead is delivered once with a signed body and no local fake records', async () => {
  const seen: { url: string; headers: Record<string, string>; body: string }[] = [];
  const w = await makeWorld('fjordline', { n8nUrl: 'http://n8n.test/hook', fetchImpl: async (url, init) => { seen.push({ url: String(url), headers: init!.headers as Record<string, string>, body: String(init!.body) }); return new Response('{}'); } });
  await createLead(w.svc, w.tenantId, 'widget', { name: 'Kari Nord', phone: '+47 900 00 000' });
  assert.equal(seen.length, 1);
  assert.equal(get(w.db, 'SELECT status FROM outbox')!.status, 'delivered');
  assert.equal(all(w.db, 'SELECT 1 FROM local_records').length, 0);
  assert.equal(seen[0]!.headers['x-askbase-signature'], signPayload('test-secret', seen[0]!.headers['x-askbase-timestamp']!, seen[0]!.body));
  assert.ok(verifySignature('test-secret', seen[0]!.headers['x-askbase-timestamp']!, seen[0]!.body, seen[0]!.headers['x-askbase-signature']!));
});

test('failed deliveries back off, retry when due, and end as dead after the maximum attempts', async () => {
  let up = false;
  const w = await makeWorld('fjordline', { n8nUrl: 'http://n8n.test/hook', fetchImpl: async () => (up ? new Response('{}') : new Response('nope', { status: 500 })) });
  await createLead(w.svc, w.tenantId, 'widget', { name: 'Kari Nord', email: 'kari@example.com' });
  const id = get(w.db, 'SELECT id FROM outbox')!.id as string;
  assert.equal(get(w.db, 'SELECT status FROM outbox WHERE id = ?', id)!.status, 'failed');

  // Not due yet: nothing happens.
  assert.equal(await w.svc.automation.processDue(new Date()), 0);

  // Walk through the backoff schedule until the event is dead.
  let now = Date.now();
  for (let attempt = 2; attempt <= MAX_ATTEMPTS; attempt++) {
    now += 13 * 3600_000;
    assert.equal(await w.svc.automation.processDue(new Date(now)), 1);
    assert.equal(get(w.db, 'SELECT attempts FROM outbox WHERE id = ?', id)!.attempts, attempt);
  }
  const dead = get(w.db, 'SELECT status, next_attempt_at FROM outbox WHERE id = ?', id)!;
  assert.equal(dead.status, 'dead');
  assert.equal(dead.next_attempt_at, null);
  assert.ok(get(w.db, `SELECT 1 FROM audit_log WHERE action = 'automation.dead'`));
  assert.equal(await w.svc.automation.processDue(new Date(now + 99 * 3600_000)), 0, 'dead events are not retried automatically');

  // An admin can revive it once n8n is back.
  up = true;
  assert.equal(w.svc.automation.retry(w.tenantId, id), true);
  await w.svc.automation.attempt(id);
  assert.equal(get(w.db, 'SELECT status FROM outbox WHERE id = ?', id)!.status, 'delivered');
});

test('a network error is handled like an HTTP failure', async () => {
  const w = await makeWorld('fjordline', { n8nUrl: 'http://n8n.test/hook', fetchImpl: async () => { throw new Error('connect ECONNREFUSED'); } });
  await createLead(w.svc, w.tenantId, 'widget', { name: 'Kari Nord', email: 'kari@example.com' });
  const ev = get(w.db, 'SELECT * FROM outbox')!;
  assert.equal(ev.status, 'failed');
  assert.match(ev.last_error, /ECONNREFUSED/);
});

test('signatures reject tampering, missing values and stale timestamps', () => {
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = signPayload('s', ts, 'body');
  assert.equal(verifySignature('s', ts, 'body', sig), true);
  assert.equal(verifySignature('s', ts, 'body2', sig), false);
  assert.equal(verifySignature('other', ts, 'body', sig), false);
  assert.equal(verifySignature('', ts, 'body', sig), false);
  assert.equal(verifySignature('s', String(Number(ts) - 1000), 'body', signPayload('s', String(Number(ts) - 1000), 'body')), false);
});

test('duplicate lead submissions in one conversation do not create duplicates or events', async () => {
  const w = await makeWorld();
  const conv = startConversation(w.svc, { tenantId: w.tenantId, channel: 'widget' });
  const a = await createLead(w.svc, w.tenantId, 'widget', { name: 'Kari', email: 'kari@example.com' }, conv.id);
  const b = await createLead(w.svc, w.tenantId, 'widget', { name: 'Kari', email: 'kari@example.com' }, conv.id);
  assert.equal(a.id, b.id);
  assert.equal(all(w.db, 'SELECT 1 FROM outbox').length, 1);
});
