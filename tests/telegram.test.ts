import './env.ts';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { makeWorld } from './helpers.ts';
import { buildApp } from '../src/app.ts';
import { TelegramBot, signInitData, validateInitData, DEV_BOT_TOKEN } from '../src/channels/telegram.ts';
import { all, get } from '../src/db.ts';
import { HttpError } from '../src/http.ts';
import { signToken } from '../src/security.ts';
import { config } from '../src/config.ts';

const TOKEN = '123456:TEST-TOKEN';
const user = { id: 4242, first_name: 'Nora', username: 'nora' };

test('initData: a correctly signed payload is accepted', () => {
  const r = validateInitData(signInitData(TOKEN, user), TOKEN);
  assert.equal(r.user.id, 4242);
});

test('initData: tampering, wrong bot, missing hash and stale payloads are rejected', () => {
  const good = signInitData(TOKEN, user);
  const tampered = good.replace(encodeURIComponent('"id":4242'), encodeURIComponent('"id":1'));
  assert.notEqual(tampered, good);
  assert.throws(() => validateInitData(tampered, TOKEN), HttpError);
  assert.throws(() => validateInitData(good, 'other:token'), HttpError);
  assert.throws(() => validateInitData(good.replace(/&hash=[0-9a-f]+/, ''), TOKEN), HttpError);
  assert.throws(() => validateInitData(signInitData(TOKEN, user, Math.floor(Date.now() / 1000) - 7200), TOKEN), /expired/);
  assert.throws(() => validateInitData(signInitData(TOKEN, user, Math.floor(Date.now() / 1000) + 3600), TOKEN), HttpError);
});

function makeBot(w: Awaited<ReturnType<typeof makeWorld>>) {
  const sent: { method: string; body: any }[] = [];
  const fetchImpl: typeof fetch = async (url, init) => {
    const method = String(url).split('/').pop()!;
    sent.push({ method, body: JSON.parse(String(init!.body)) });
    return new Response(JSON.stringify({ ok: true, result: true }));
  };
  return { bot: new TelegramBot(w.svc, w.tenantId, TOKEN, fetchImpl), sent };
}
const msg = (text: string, chat = 777) => ({ update_id: 1, message: { chat: { id: chat, type: 'private' }, from: { id: chat, first_name: 'Nora' }, text } });

test('bot answers a question with its sources and feedback buttons', async () => {
  const w = await makeWorld();
  const { bot, sent } = makeBot(w);
  await bot.handleUpdate(msg('How much does express shipping cost?'));
  const reply = sent.at(-1)!;
  assert.equal(reply.method, 'sendMessage');
  assert.match(reply.body.text, /14\.90 EUR/);
  assert.match(reply.body.text, /Sources:\n\[1\] Shipping Policy/);
  assert.equal(reply.body.parse_mode, undefined, 'plain text avoids markup injection');
  assert.match(reply.body.reply_markup.inline_keyboard[0][0].callback_data, /^fb:/);
});

test('bot says it does not know instead of guessing, and offers a person', async () => {
  const w = await makeWorld();
  const { bot, sent } = makeBot(w);
  await bot.handleUpdate(msg('Do you sell kayaks on Mars?'));
  assert.match(sent.at(-1)!.body.text, /rather not guess/);
  assert.ok(sent.at(-1)!.body.reply_markup.inline_keyboard[0].some((b: any) => b.callback_data === 'human'));
});

test('/human escalates, then the AI stays silent while waiting for the operator', async () => {
  const w = await makeWorld();
  const { bot, sent } = makeBot(w);
  await bot.handleUpdate(msg('/human'));
  assert.equal(get(w.db, 'SELECT COUNT(*) n FROM escalations')!.n, 1);
  await bot.handleUpdate(msg('What is your return window?'));
  assert.match(sent.at(-1)!.body.text, /team member has been notified/);
  assert.equal(get(w.db, `SELECT COUNT(*) n FROM messages WHERE role = 'assistant'`)!.n, 0);
});

test('/lead collects name then contact and creates a lead', async () => {
  const w = await makeWorld();
  const { bot, sent } = makeBot(w);
  await bot.handleUpdate(msg('/lead'));
  await bot.handleUpdate(msg('Nora Vik'));
  await bot.handleUpdate(msg('not valid'));
  assert.match(sent.at(-1)!.body.text, /Please try again/);
  await bot.handleUpdate(msg('nora@example.com'));
  assert.match(sent.at(-1)!.body.text, /Thank you/);
  assert.equal(get(w.db, 'SELECT email FROM leads')!.email, 'nora@example.com');
  assert.equal(get(w.db, 'SELECT source FROM leads')!.source, 'telegram');
});

test('thumbs callback stores feedback on the message', async () => {
  const w = await makeWorld();
  const { bot, sent } = makeBot(w);
  await bot.handleUpdate(msg('What is your return window?'));
  const data = sent.at(-1)!.body.reply_markup.inline_keyboard[0][0].callback_data as string;
  await bot.handleUpdate({ update_id: 2, callback_query: { id: 'cb1', from: { id: 777 }, data, message: { chat: { id: 777 } } } });
  assert.equal(get(w.db, 'SELECT feedback FROM messages WHERE feedback IS NOT NULL')!.feedback, 1);
});

test('staff link code unlocks staff documents for that Telegram user only', async () => {
  const w = await makeWorld();
  const { bot, sent } = makeBot(w);
  const q = 'When do refunds above 300 EUR need manager approval?';
  await bot.handleUpdate(msg(q, 1));
  assert.match(sent.at(-1)!.body.text, /rather not guess/);
  const code = signToken(config.appSecret, { uid: get(w.db, 'SELECT id FROM users')!.id, tid: w.tenantId }, 600);
  await bot.handleUpdate(msg('/link not-a-code', 1));
  assert.match(sent.at(-1)!.body.text, /invalid/);
  await bot.handleUpdate(msg(`/link ${code}`, 1));
  assert.match(sent.at(-1)!.body.text, /Linked/);
  await bot.handleUpdate(msg(q, 1));
  assert.match(sent.at(-1)!.body.text, /Support Escalation Playbook/);
  await bot.handleUpdate(msg(q, 2));
  assert.match(sent.at(-1)!.body.text, /rather not guess/);
});

test('bot ignores group chats and rate limits a flooding user', async () => {
  const w = await makeWorld();
  const { bot, sent } = makeBot(w);
  await bot.handleUpdate({ update_id: 1, message: { chat: { id: -5, type: 'supergroup' }, from: { id: 9 }, text: 'hello' } });
  assert.equal(sent.length, 0);
  for (let i = 0; i < 25; i++) await bot.handleUpdate(msg('return window', 55));
  assert.match(sent.at(-1)!.body.text, /too quickly/);
});

test('the bot token never appears in an error message', async () => {
  const w = await makeWorld();
  const bot = new TelegramBot(w.svc, w.tenantId, TOKEN, async () => new Response(JSON.stringify({ ok: false, description: 'Forbidden' }), { status: 403 }));
  await assert.rejects(bot.api('sendMessage', {}), (e: Error) => !e.message.includes(TOKEN) && /Forbidden/.test(e.message));
});

test('operator reply to a Telegram conversation is pushed to the chat', async () => {
  const w = await makeWorld();
  const { bot, sent } = makeBot(w);
  await bot.handleUpdate(msg('/human', 31));
  const conv = get(w.db, 'SELECT * FROM conversations')!;
  assert.equal(await bot.deliver(conv, 'On my way'), true);
  assert.deepEqual([sent.at(-1)!.body.chat_id, sent.at(-1)!.body.text], ['31', 'Team member: On my way']);
});

// ---------- HTTP: webhook and Mini App ----------

const w = await makeWorld('fjordline', { n8nUrl: '' });
const outbound: string[] = [];
const { server, stop } = buildApp({ db: w.db, fetchImpl: async (url) => { outbound.push(String(url)); return new Response(JSON.stringify({ ok: true, result: true })); } });
await new Promise<void>((r) => server.listen(0, r));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
after(() => { stop(); server.close(); });
const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });

test('webhook rejects requests without the secret header', async () => {
  assert.equal((await post('/api/telegram/webhook', msg('hi'))).status, 401);
  assert.equal((await post('/api/telegram/webhook', msg('hi'), { 'x-telegram-bot-api-secret-token': 'wrong' })).status, 401);
  const ok = await post('/api/telegram/webhook', msg('What is your return window?', 99), { 'x-telegram-bot-api-secret-token': 'hook-secret' });
  assert.equal(ok.status, 200);
  await new Promise((r) => setTimeout(r, 100));
  assert.ok(outbound.some((u) => u.includes('/sendMessage')));
});

test('Mini App: valid initData yields a session, forged initData does not', async () => {
  const bad = await post('/api/miniapp/auth', { initData: signInitData('other:token', user) });
  assert.equal(bad.status, 401);
  assert.equal((await post('/api/miniapp/auth', { initData: '' })).status, 401);
  const good = await post('/api/miniapp/auth', { initData: signInitData(TOKEN, user) });
  assert.equal(good.status, 200);
  const { token } = (await good.json()) as { token: string };
  const boot = await fetch(base + '/api/miniapp/bootstrap', { headers: { authorization: `Bearer ${token}` } });
  assert.equal(boot.status, 200);
  const info = (await boot.json()) as any;
  assert.equal(info.staff, false);
  assert.ok(info.documents.length > 0);
  assert.ok(!info.documents.some((d: any) => /Pricing|Playbook/.test(d.title)), 'non-public documents are not listed');
});

test('Mini App: API refuses missing, forged and expired sessions', async () => {
  assert.equal((await fetch(base + '/api/miniapp/bootstrap')).status, 401);
  assert.equal((await fetch(base + '/api/miniapp/bootstrap', { headers: { authorization: 'Bearer abc.def' } })).status, 401);
  const expired = signToken(config.appSecret, { tid: w.tenantId, tg: '1', name: 'x', staff: false }, -10);
  assert.equal((await fetch(base + '/api/miniapp/bootstrap', { headers: { authorization: `Bearer ${expired}` } })).status, 401);
});

test('Mini App: chat, knowledge search and lead submission work with a session', async () => {
  const { token } = (await (await post('/api/miniapp/auth', { initData: signInitData(TOKEN, user) })).json()) as { token: string };
  const h = { authorization: `Bearer ${token}` };
  const chat = (await (await post('/api/miniapp/messages', { text: 'How long is the warranty on tents?' }, h)).json()) as any;
  assert.equal(chat.message.citations[0].title, 'Warranty and Repairs');
  const k = (await (await fetch(base + '/api/miniapp/knowledge?q=express%20shipping', { headers: h })).json()) as any;
  assert.equal(k.results[0].title, 'Shipping Policy');
  const priv = (await (await fetch(base + '/api/miniapp/knowledge?q=supplier%20cost%20margin', { headers: h })).json()) as any;
  assert.equal(priv.results.some((r: any) => /Pricing/.test(r.title)), false);
  assert.equal((await post('/api/miniapp/lead', { name: 'Nora', phone: '+47 900 11 222' }, h)).status, 201);
  assert.equal(get(w.db, `SELECT source FROM leads WHERE name = 'Nora'`)!.source, 'miniapp');
  assert.equal(all(w.db, `SELECT 1 FROM conversations WHERE channel = 'miniapp'`).length, 1);
});

test('the dev preview initData endpoint is disabled when a real bot token is configured', async () => {
  assert.equal((await fetch(base + '/api/dev/telegram-initdata')).status, 404);
  assert.equal(DEV_BOT_TOKEN.startsWith('0:'), true);
});
