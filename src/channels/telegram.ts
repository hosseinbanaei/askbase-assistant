import { createHmac, randomInt } from 'node:crypto';
import { all, get, run, type Row } from '../db.ts';
import { config, flags } from '../config.ts';
import { HttpError, sendJson, type Ctx, type Router } from '../http.ts';
import { conversationFor, createLead, escalate, handleUserMessage, parseCitations, setFeedback, type Services } from '../chat/service.ts';
import type { App } from '../context.ts';
import { RateLimiter, cleanText, safeEqual, signToken, verifyToken } from '../security.ts';
import { getSettings } from '../settings.ts';
import { audit } from '../audit.ts';
import { mountVisitorRoutes } from './visitor.ts';
import { searchKnowledge } from '../rag/browse.ts';

// --- Mini App authentication (https://core.telegram.org/bots/webapps#validating-data-received-via-the-mini-app) ---

export interface TelegramUser {
  id: number;
  first_name: string;
  last_name?: string;
  username?: string;
  language_code?: string;
}

/** Token used only by the local preview, when no real bot is configured and NODE_ENV is not production. */
export const DEV_BOT_TOKEN = '0:askbase-local-preview';

export function validateInitData(initData: string, botToken: string, maxAgeSeconds = 3600, now = Date.now()): { user: TelegramUser; authDate: number } {
  const params = new URLSearchParams(initData);
  const hash = params.get('hash');
  if (!hash) throw new HttpError(401, 'Invalid Telegram data');
  params.delete('hash');
  const dataCheckString = [...params.entries()].map(([k, v]) => `${k}=${v}`).sort().join('\n');
  const secret = createHmac('sha256', 'WebAppData').update(botToken).digest();
  const expected = createHmac('sha256', secret).update(dataCheckString).digest('hex');
  if (!safeEqual(hash, expected)) throw new HttpError(401, 'Invalid Telegram data');
  const authDate = Number(params.get('auth_date'));
  if (!authDate || now / 1000 - authDate > maxAgeSeconds || authDate - now / 1000 > 60) throw new HttpError(401, 'Telegram session expired. Reopen the app.');
  let user: TelegramUser;
  try {
    user = JSON.parse(params.get('user') ?? '');
  } catch {
    throw new HttpError(401, 'Invalid Telegram data');
  }
  if (!user || typeof user.id !== 'number') throw new HttpError(401, 'Invalid Telegram data');
  return { user, authDate };
}

/** Build signed initData (used by the local preview and by tests). */
export function signInitData(botToken: string, user: TelegramUser, authDate = Math.floor(Date.now() / 1000)): string {
  const params = new URLSearchParams({ auth_date: String(authDate), query_id: 'preview', user: JSON.stringify(user) });
  const dataCheckString = [...params.entries()].map(([k, v]) => `${k}=${v}`).sort().join('\n');
  const secret = createHmac('sha256', 'WebAppData').update(botToken).digest();
  params.set('hash', createHmac('sha256', secret).update(dataCheckString).digest('hex'));
  return params.toString();
}

// --- Bot -------------------------------------------------------------------------------------------

interface Update {
  update_id: number;
  message?: { chat: { id: number; type: string }; from?: { id: number; first_name?: string; username?: string }; text?: string };
  callback_query?: { id: string; from: { id: number }; data?: string; message?: { chat: { id: number } } };
}

const MAX_TG_TEXT = 3900;

export class TelegramBot {
  svc: Services;
  tenantId: string;
  token: string;
  fetchImpl: typeof fetch;
  limiter = new RateLimiter(20, 60_000);
  offset = 0;
  private stopped = false;

  constructor(svc: Services, tenantId: string, token: string, fetchImpl: typeof fetch = fetch) {
    this.svc = svc;
    this.tenantId = tenantId;
    this.token = token;
    this.fetchImpl = fetchImpl;
  }

  async api<T = unknown>(method: string, body: Record<string, unknown>): Promise<T> {
    const res = await this.fetchImpl(`https://api.telegram.org/bot${this.token}/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(40_000),
    });
    const json = (await res.json().catch(() => ({}))) as { ok?: boolean; result?: T; description?: string };
    // The token is part of the URL, so it must never reach an error message.
    if (!res.ok || !json.ok) throw new Error(`Telegram ${method} failed: ${json.description ?? `HTTP ${res.status}`}`);
    return json.result as T;
  }

  private send(chatId: number | string, text: string, extra: Record<string, unknown> = {}) {
    return this.api('sendMessage', { chat_id: chatId, text: text.slice(0, MAX_TG_TEXT), ...extra });
  }

  /** Operator replies to Telegram conversations go through here. */
  async deliver(conv: Row, text: string): Promise<boolean> {
    if (conv.channel !== 'telegram' || !conv.external_id) return false;
    await this.send(conv.external_id, `Team member: ${text}`);
    return true;
  }

  async handleUpdate(update: Update): Promise<void> {
    if (update.callback_query) return this.handleCallback(update.callback_query);
    const msg = update.message;
    if (!msg?.text || msg.chat.type !== 'private') return;
    const chatId = msg.chat.id;
    const fromId = msg.from?.id ?? chatId;
    if (!this.limiter.allow(String(fromId))) {
      await this.send(chatId, 'You are sending messages too quickly. Please wait a minute.');
      return;
    }
    const settings = getSettings(this.svc.db, this.tenantId);
    if (!settings.channels.telegram.enabled) return;
    const text = cleanText(msg.text, 1000);
    const [command, ...rest] = text.split(/\s+/);

    const link = get(this.svc.db, 'SELECT user_id FROM telegram_links WHERE tenant_id = ? AND telegram_id = ?', this.tenantId, String(fromId));
    const clearance = link ? 'staff' : 'public';
    const conv = conversationFor(this.svc, { tenantId: this.tenantId, channel: 'telegram', externalId: String(chatId), clearance, visitor: { name: msg.from?.first_name ?? null, username: msg.from?.username ?? null } });

    switch (command!.split('@')[0]) {
      case '/start':
        return void (await this.send(chatId, settings.channels.telegram.welcome));
      case '/help':
        return void (await this.send(chatId, 'Just ask a question and I will answer from our documents and show my sources.\n\n/human - talk to a team member\n/lead - leave your contact details\n/link CODE - unlock staff-only answers (employees)'));
      case '/human':
        await escalate(this.svc, conv, 'Visitor asked for a person');
        return void (await this.send(chatId, settings.handoff.message));
      case '/lead':
        this.setFlow(conv, { step: 'name' });
        return void (await this.send(chatId, 'Happy to help the team reach you. What is your name?'));
      case '/link':
        return void (await this.send(chatId, this.linkAccount(String(fromId), rest[0] ?? '')));
    }

    const flow = JSON.parse(conv.visitor).flow as { step: string; name?: string; email?: string } | undefined;
    if (flow) return this.continueLead(conv, chatId, flow, text);

    const turn = await handleUserMessage(this.svc, conv, text);
    if (!turn.message) return void (await this.send(chatId, 'A team member has been notified and will reply here.'));
    const citations = parseCitations(turn.message.citations);
    const sources = citations.length ? '\n\nSources:\n' + citations.map((c) => `[${c.n}] ${c.title}${c.heading ? ` > ${c.heading.split(' > ').pop()}` : ''}${c.page ? ` (p. ${c.page})` : ''}`).join('\n') : '';
    const keyboard = [[
      { text: '👍', callback_data: `fb:${turn.message.id}:1` },
      { text: '👎', callback_data: `fb:${turn.message.id}:-1` },
      ...(turn.offerHandoff && settings.handoff.enabled ? [{ text: 'Talk to a person', callback_data: 'human' }] : []),
    ]];
    await this.send(chatId, turn.message.content + sources, { reply_markup: { inline_keyboard: keyboard } });
  }

  private setFlow(conv: Row, flow: Record<string, unknown> | null): void {
    const visitor = JSON.parse(conv.visitor);
    if (flow) visitor.flow = flow;
    else delete visitor.flow;
    conv.visitor = JSON.stringify(visitor);
    run(this.svc.db, 'UPDATE conversations SET visitor = ? WHERE id = ?', conv.visitor, conv.id);
  }

  private async continueLead(conv: Row, chatId: number, flow: { step: string; name?: string; email?: string }, text: string): Promise<void> {
    if (flow.step === 'name') {
      this.setFlow(conv, { step: 'email', name: text });
      return void (await this.send(chatId, 'Thanks. What email address or phone number should we use?'));
    }
    const isEmail = text.includes('@');
    try {
      await createLead(this.svc, this.tenantId, 'telegram', { name: flow.name, email: isEmail ? text : '', phone: isEmail ? '' : text }, conv.id);
      this.setFlow(conv, null);
      await this.send(chatId, 'Thank you! A team member will get back to you.');
    } catch (err) {
      await this.send(chatId, err instanceof HttpError ? `${err.message}. Please try again.` : 'Something went wrong. Please try again.');
    }
  }

  private linkAccount(telegramId: string, code: string): string {
    const claims = verifyToken<{ uid: string; tid: string }>(config.appSecret, code);
    if (!claims || claims.tid !== this.tenantId) return 'That code is invalid or has expired. Ask an administrator for a new one.';
    run(this.svc.db, 'INSERT OR REPLACE INTO telegram_links (tenant_id, telegram_id, user_id) VALUES (?,?,?)', this.tenantId, telegramId, claims.uid);
    audit(this.svc.db, this.tenantId, claims.uid, 'telegram.linked', telegramId);
    return 'Linked. Staff-only documents are now included in my answers.';
  }

  private async handleCallback(cb: NonNullable<Update['callback_query']>): Promise<void> {
    const chatId = cb.message?.chat.id ?? cb.from.id;
    const conv = get(this.svc.db, `SELECT * FROM conversations WHERE tenant_id = ? AND channel = 'telegram' AND external_id = ? ORDER BY updated_at DESC LIMIT 1`, this.tenantId, String(chatId));
    if (conv && cb.data?.startsWith('fb:')) {
      const [, msgId, value] = cb.data.split(':');
      setFeedback(this.svc.db, conv, msgId!, Number(value));
      await this.api('answerCallbackQuery', { callback_query_id: cb.id, text: 'Thanks for the feedback' });
    } else if (conv && cb.data === 'human') {
      await escalate(this.svc, conv, 'Visitor asked for a person');
      await this.api('answerCallbackQuery', { callback_query_id: cb.id, text: 'A team member has been notified' });
    } else {
      await this.api('answerCallbackQuery', { callback_query_id: cb.id });
    }
  }

  /** Long polling loop for deployments without a public webhook. */
  async poll(): Promise<void> {
    while (!this.stopped) {
      try {
        const updates = await this.api<Update[]>('getUpdates', { offset: this.offset, timeout: 25, allowed_updates: ['message', 'callback_query'] });
        for (const u of updates) {
          this.offset = u.update_id + 1;
          await this.handleUpdate(u).catch((err) => console.error('telegram update failed:', (err as Error).message));
        }
      } catch (err) {
        console.error('telegram polling error:', (err as Error).message);
        await new Promise((r) => setTimeout(r, 5000));
      }
    }
  }
  stop(): void {
    this.stopped = true;
  }
}

// --- HTTP routes -----------------------------------------------------------------------------------

export function mountTelegram(router: Router, app: App): void {
  const tenantId = () => get(app.db, 'SELECT id FROM tenants WHERE slug = ?', config.demoTenant)?.id as string | undefined;

  router.post('/api/telegram/webhook', async (ctx) => {
    if (!app.telegram || !config.telegram.webhookSecret) throw new HttpError(404, 'Not found');
    if (!safeEqual(String(ctx.req.headers['x-telegram-bot-api-secret-token'] ?? ''), config.telegram.webhookSecret)) throw new HttpError(401, 'Unauthorized');
    // Acknowledge first: Telegram retries on slow responses.
    const update = await ctx.body();
    sendJson(ctx.res, 200, { ok: true });
    app.telegram.handleUpdate(update).catch((err) => console.error('telegram update failed:', (err as Error).message));
    return undefined;
  });

  // The preview token exists only outside production or in the public demo, and only when no real bot is configured.
  const preview = () => !config.telegram.token && (flags.demoMode || !config.production);
  const botToken = (): string | null => config.telegram.token || (preview() ? DEV_BOT_TOKEN : null);

  router.get('/api/dev/telegram-initdata', (ctx) => {
    if (!preview()) throw new HttpError(404, 'Not found');
    // Each demo visitor gets an own identity, so nobody sees another visitor's preview chat.
    const id = flags.demoMode ? randomInt(1_000_000, 2_000_000_000) : 900001;
    return sendJson(ctx.res, 200, { initData: signInitData(DEV_BOT_TOKEN, { id, first_name: 'Preview', username: 'preview_user' }) });
  });

  router.post('/api/miniapp/auth', async (ctx) => {
    const token = botToken();
    const tid = tenantId();
    if (!token || !tid) throw new HttpError(503, 'The Telegram Mini App is not configured on this server');
    if (!app.limits.conversation.allow(`ip:${ctx.ip}`)) throw new HttpError(429, 'Too many attempts');
    const { user } = validateInitData(String((await ctx.body()).initData ?? ''), token);
    const s = getSettings(app.db, tid);
    if (!s.channels.miniapp.enabled) throw new HttpError(403, 'The Mini App is disabled');
    const linked = get(app.db, 'SELECT 1 FROM telegram_links WHERE tenant_id = ? AND telegram_id = ?', tid, String(user.id));
    const session = signToken(config.appSecret, { tid, tg: String(user.id), name: user.first_name, staff: Boolean(linked) }, 3600 * 12);
    return sendJson(ctx.res, 200, { token: session, user: { name: user.first_name }, preview: token === DEV_BOT_TOKEN });
  });

  const claimsOf = (ctx: Ctx) => {
    const claims = verifyToken<{ tid: string; tg: string; name: string; staff: boolean }>(config.appSecret, String(ctx.req.headers.authorization ?? '').replace(/^Bearer /, ''));
    if (!claims) throw new HttpError(401, 'Session expired. Reopen the app.');
    return claims;
  };

  mountVisitorRoutes(router, app, '/api/miniapp', (ctx) => {
    const c = claimsOf(ctx);
    return conversationFor(app.svc, { tenantId: c.tid, channel: 'miniapp', externalId: c.tg, clearance: c.staff ? 'staff' : 'public', visitor: { name: c.name } });
  });

  router.get('/api/miniapp/bootstrap', (ctx) => {
    const c = claimsOf(ctx);
    const tenant = get(app.db, 'SELECT name FROM tenants WHERE id = ?', c.tid)!;
    const s = getSettings(app.db, c.tid);
    const conv = conversationFor(app.svc, { tenantId: c.tid, channel: 'miniapp', externalId: c.tg, clearance: c.staff ? 'staff' : 'public', visitor: { name: c.name } });
    return sendJson(ctx.res, 200, {
      name: tenant.name, brand: s.brand, user: c.name, staff: c.staff, handoff: s.handoff.enabled,
      status: conv.status,
      documents: all(app.db, `SELECT id, title FROM documents WHERE tenant_id = ? AND status = 'indexed' AND access IN (${c.staff ? "'public','staff'" : "'public'"}) ORDER BY title`, c.tid),
    });
  });

  router.get('/api/miniapp/knowledge', async (ctx) => {
    const c = claimsOf(ctx);
    const q = cleanText(ctx.url.searchParams.get('q'), 200);
    return sendJson(ctx.res, 200, { results: await searchKnowledge(app.db, c.tid, q, c.staff ? 'staff' : 'public') });
  });
}
