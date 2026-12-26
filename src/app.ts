import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { get, type Db } from './db.ts';
import { audit } from './audit.ts';
import { createSession, endSession, login, sessionCookie, assertSameSiteRequest } from './auth.ts';
import { Automation, verifySignature } from './automation/outbox.ts';
import { mountAdmin } from './admin/routes.ts';
import { mountTelegram, TelegramBot } from './channels/telegram.ts';
import { mountWidget } from './channels/widget.ts';
import type { Services } from './chat/service.ts';
import { config, flags } from './config.ts';
import { DEMO_ACCOUNTS } from './demo.ts';
import { makeLimits, type App } from './context.ts';
import { HttpError, Router, makeCtx, sendJson, serveStatic } from './http.ts';
import { defaultProviders } from './llm/chain.ts';
import { cleanText, isEmail } from './security.ts';
import { getSettings } from './settings.ts';
import { applyDemoBranding, createTenant, loadSampleKnowledge } from './tenants.ts';

const webRoot = join(fileURLToPath(import.meta.url), '..', '..', 'web');

const BASE_CSP = "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'self'; object-src 'none'";
const PAGE_HEADERS = { 'content-security-policy': `${BASE_CSP}; frame-ancestors 'self'`, 'x-content-type-options': 'nosniff', 'referrer-policy': 'strict-origin-when-cross-origin', 'permissions-policy': 'camera=(), microphone=(), geolocation=()' };

export interface BuildOptions {
  db: Db;
  fetchImpl?: typeof fetch;
  streamDelayMs?: number;
  rateScale?: number;
  startBackground?: boolean;
}

export function buildApp(opts: BuildOptions): { app: App; server: Server; stop: () => void } {
  const { db } = opts;
  const automation = new Automation(db, { url: config.n8n.url, secret: config.n8n.secret, fetchImpl: opts.fetchImpl });
  const svc: Services = { db, providers: defaultProviders({ streamDelayMs: opts.streamDelayMs ?? 0, fetchImpl: opts.fetchImpl }), automation };
  const demoTenant = get(db, 'SELECT id FROM tenants WHERE slug = ?', config.demoTenant);
  const telegram = config.telegram.token && demoTenant ? new TelegramBot(svc, demoTenant.id, config.telegram.token, opts.fetchImpl) : null;
  if (telegram) svc.deliver = (conv, text) => telegram.deliver(conv, text);
  const app: App = { db, svc, telegram, limits: makeLimits(opts.rateScale) };

  const router = new Router();
  mountPublic(router, app);
  mountWidget(router, app);
  mountTelegram(router, app);
  mountAdmin(router, app);

  const server = createServer((req, res) => {
    // Ignored by browsers over plain HTTP, so local runs are unaffected.
    res.setHeader('strict-transport-security', 'max-age=31536000');
    handle(app, router, req, res).catch((err) => {
      console.error('unhandled request error:', err);
      if (!res.headersSent) sendJson(res, 500, { error: 'Internal server error' });
      else res.end();
    });
  });

  const timers: NodeJS.Timeout[] = [];
  if (opts.startBackground) {
    timers.push(setInterval(() => automation.processDue().catch(() => undefined), 30_000));
    timers.push(setInterval(() => db.exec(`DELETE FROM sessions WHERE expires_at < datetime('now')`), 3_600_000));
    if (telegram && config.telegram.mode === 'polling') void telegram.poll();
  }
  return { app, server, stop: () => { timers.forEach(clearInterval); telegram?.stop(); } };
}

async function handle(app: App, router: Router, req: IncomingMessage, res: ServerResponse): Promise<void> {
  // "//" and similar targets are not valid URLs.
  if (!URL.canParse(req.url ?? '/', 'http://local')) return sendJson(res, 400, { error: 'Bad request' });
  const url = new URL(req.url ?? '/', 'http://local');
  const path = url.pathname;

  if (path.startsWith('/api/')) {
    const match = router.match(req.method ?? 'GET', path);
    if (!match) return sendJson(res, 404, { error: 'Not found' });
    const ctx = makeCtx(req, res, match.params, flags.trustProxy);
    try {
      const out = await match.handler(ctx);
      if (out !== undefined && !res.writableEnded && !res.headersSent) sendJson(res, 200, out);
    } catch (err) {
      if (err instanceof HttpError) {
        if (res.headersSent) return void res.end();
        const extra: Record<string, string> = ctx.req.headers.origin && path.startsWith('/api/widget') ? { 'access-control-allow-origin': ctx.req.headers.origin, vary: 'origin' } : {};
        // An oversized body is not read to the end, so the connection cannot be reused.
        if (err.status === 413) extra.connection = 'close';
        return sendJson(res, err.status, { error: err.message, ...err.extra }, extra);
      }
      throw err;
    }
    return;
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') return sendJson(res, 405, { error: 'Method not allowed' });

  if (path === '/widget.js') {
    await serveStatic(join(webRoot, 'widget'), '/widget.js', res, { 'access-control-allow-origin': '*', 'cache-control': 'public, max-age=300' });
    return;
  }
  // The widget frame may be embedded only by the origins the workspace allowed.
  if (path === '/widget/frame.html') {
    const tenant = get(app.db, 'SELECT id FROM tenants WHERE site_key = ?', url.searchParams.get('key') ?? '');
    const origins = tenant ? getSettings(app.db, tenant.id).channels.widget.allowedOrigins : [];
    const ancestors = origins.length ? `'self' ${origins.join(' ')}` : '*';
    if (await serveStatic(join(webRoot, 'widget'), '/frame.html', res, { ...PAGE_HEADERS, 'content-security-policy': `${BASE_CSP}; frame-ancestors ${ancestors}` })) return;
  }

  const mounts: [string, string][] = [['/app', 'app'], ['/widget', 'widget'], ['/miniapp', 'miniapp'], ['/demo', 'demo'], ['/shared', 'shared']];
  for (const [prefix, dir] of mounts) {
    if (path === prefix) { res.writeHead(301, { location: `${prefix}/` }); res.end(); return; }
    if (path.startsWith(prefix + '/')) {
      const csp = dir === 'miniapp' ? { 'content-security-policy': BASE_CSP.replace("script-src 'self'", "script-src 'self' https://telegram.org") + "; frame-ancestors https://web.telegram.org https://*.telegram.org" } : dir === 'demo' ? { 'content-security-policy': BASE_CSP.replace("script-src 'self'", "script-src 'self'") + "; frame-ancestors 'self'" } : PAGE_HEADERS;
      if (await serveStatic(join(webRoot, dir), path.slice(prefix.length), res, csp)) return;
    }
  }
  if (await serveStatic(join(webRoot, 'site'), path, res, PAGE_HEADERS)) return;
  const notFound = await serveStatic(join(webRoot, 'site'), '/404.html', res, PAGE_HEADERS, 404).catch(() => false);
  if (!notFound) sendJson(res, 404, { error: 'Not found' });
}

function mountPublic(router: Router, app: App): void {
  const { db } = app;

  router.get('/api/health', () => ({ ok: true }));

  router.get('/api/public/config', () => ({
    signup: flags.allowSignup,
    demoAdmin: flags.publicDemoAdmin && Boolean(get(db, 'SELECT 1 FROM tenants WHERE slug = ?', config.demoTenant)),
    demoWidgetKey: get(db, 'SELECT site_key FROM tenants WHERE slug = ?', config.demoTenant)?.site_key ?? null,
    telegramBot: Boolean(app.telegram),
    n8nConnected: app.svc.automation.connected,
    llmProviders: ['openai', 'anthropic'].filter((p) => app.svc.providers[p]?.configured()),
    // Public by design: the accounts of a demo are meant to be used by anyone.
    demo: flags.demoMode ? { resetHours: flags.demoResetHours, password: flags.demoPassword, accounts: DEMO_ACCOUNTS.map(({ role, email }) => ({ role, email })) } : null,
  }));

  router.post('/api/login', async (ctx) => {
    assertSameSiteRequest(ctx);
    const body = await ctx.body();
    const email = cleanText(body.email, 320).toLowerCase();
    // A per-address limit on a shared demo account would let one visitor lock out all others.
    const shared = flags.demoMode && DEMO_ACCOUNTS.some((a) => a.email === email);
    if (!app.limits.login.allow(`ip:${ctx.ip}`) || (!shared && !app.limits.login.allow(`email:${email}`))) throw new HttpError(429, 'Too many sign-in attempts. Try again in a few minutes.');
    const user = await login(db, email, String(body.password ?? ''));
    if (!user) {
      audit(db, null, email || 'unknown', 'login.failed', undefined, {}, ctx.ip);
      throw new HttpError(401, 'Incorrect email or password');
    }
    audit(db, user.tenant_id, user.id, 'login.succeeded', undefined, {}, ctx.ip);
    sendJson(ctx.res, 200, { ok: true }, { 'set-cookie': sessionCookie(createSession(db, user.id)) });
  });

  router.post('/api/logout', (ctx) => {
    assertSameSiteRequest(ctx);
    endSession(db, ctx);
    sendJson(ctx.res, 200, { ok: true }, { 'set-cookie': sessionCookie('', 0) });
  });

  router.post('/api/signup', async (ctx) => {
    assertSameSiteRequest(ctx);
    if (!flags.allowSignup) throw new HttpError(403, 'Sign-ups are disabled on this deployment');
    if (!app.limits.signup.allow(`ip:${ctx.ip}`)) throw new HttpError(429, 'Too many sign-ups from this address. Try again later.');
    const b = await ctx.body();
    const name = cleanText(b.company, 80);
    const email = cleanText(b.email, 320);
    if (!name || !isEmail(email) || !cleanText(b.ownerName, 80)) throw new HttpError(400, 'Company, your name and a valid email are required');
    const { tenant, user } = await createTenant(db, { slug: cleanText(b.slug, 40).toLowerCase(), name, ownerEmail: email, ownerName: cleanText(b.ownerName, 80), password: String(b.password ?? '') });
    if (b.sampleData) {
      await loadSampleKnowledge(db, tenant.id, user.id);
      applyDemoBranding(db, tenant.id);
    }
    audit(db, tenant.id, user.id, 'tenant.created', tenant.id, { sampleData: Boolean(b.sampleData) }, ctx.ip);
    sendJson(ctx.res, 201, { ok: true }, { 'set-cookie': sessionCookie(createSession(db, user.id)) });
  });

  // One-click entry to the seeded demo workspace, only when the deployment explicitly allows it.
  router.post('/api/demo/session', async (ctx) => {
    assertSameSiteRequest(ctx);
    if (!flags.publicDemoAdmin) throw new HttpError(404, 'Not found');
    if (!app.limits.demo.allow(`ip:${ctx.ip}`)) throw new HttpError(429, 'Too many requests');
    const role = (await ctx.body()).role ?? 'owner';
    if (!DEMO_ACCOUNTS.some((a) => a.role === role)) throw new HttpError(400, 'Unknown demo role');
    const user = get(db, `SELECT u.id FROM users u JOIN tenants t ON t.id = u.tenant_id WHERE t.slug = ? AND u.role = ?`, config.demoTenant, role);
    if (!user) throw new HttpError(404, 'The demo workspace has not been seeded. Run: npm run seed');
    sendJson(ctx.res, 200, { ok: true }, { 'set-cookie': sessionCookie(createSession(db, user.id), 3600) });
  });

  // Failure / success callbacks from n8n workflows (signed with the shared secret).
  router.post('/api/automation/callback', async (ctx) => {
    if (!app.limits.callback.allow(`ip:${ctx.ip}`)) throw new HttpError(429, 'Too many requests');
    const raw = (await ctx.raw(64 * 1024)).toString('utf8');
    const ok = verifySignature(config.n8n.secret, String(ctx.req.headers['x-askbase-timestamp'] ?? ''), raw, String(ctx.req.headers['x-askbase-signature'] ?? ''));
    if (!ok) throw new HttpError(401, 'Invalid signature');
    let body: { eventId?: string; status?: string; detail?: string };
    try { body = JSON.parse(raw); } catch { throw new HttpError(400, 'Invalid JSON'); }
    if (!body.eventId || !['failed', 'delivered'].includes(String(body.status))) throw new HttpError(400, 'eventId and status (failed|delivered) are required');
    if (!app.svc.automation.applyCallback(body.eventId, body.status as 'failed' | 'delivered', cleanText(body.detail, 300))) throw new HttpError(404, 'Unknown event');
    return { ok: true };
  });
}
