import { get, type Row } from '../db.ts';
import { HttpError, sendJson, type Ctx, type Router } from '../http.ts';
import { startConversation } from '../chat/service.ts';
import type { App } from '../context.ts';
import { config } from '../config.ts';
import { signToken, verifyToken } from '../security.ts';
import { getSettings } from '../settings.ts';
import { mountVisitorRoutes } from './visitor.ts';

const TOKEN_TTL = 24 * 3600;

function tenantByKey(app: App, key: unknown): Row {
  const tenant = typeof key === 'string' ? get(app.db, 'SELECT * FROM tenants WHERE site_key = ?', key) : undefined;
  if (!tenant) throw new HttpError(404, 'Unknown site key');
  return tenant;
}

/** Soft origin check: browsers always send Origin on cross-origin calls, so other sites are refused. */
function originAllowed(ctx: Ctx, allowed: string[]): boolean {
  const origin = ctx.req.headers.origin;
  if (!origin || !allowed.length) return true;
  return allowed.includes(origin) || origin === config.publicUrl;
}

/** CORS for the widget API: reflect only the origins the tenant allowed (or any when none are configured). */
export function widgetCors(ctx: Ctx, allowed: string[] = []): Record<string, string> {
  const origin = ctx.req.headers.origin;
  if (!origin) return {};
  return { 'access-control-allow-origin': !allowed.length || allowed.includes(origin) || origin === config.publicUrl ? origin : 'null', vary: 'origin' };
}

export function mountWidget(router: Router, app: App): void {
  const tenantOfToken = (ctx: Ctx): { tenant: Row; claims: { cid: string; tid: string } } => {
    const header = String(ctx.req.headers.authorization ?? '');
    const claims = verifyToken<{ cid: string; tid: string }>(config.appSecret, header.replace(/^Bearer /, ''));
    if (!claims) throw new HttpError(401, 'Conversation expired. Please start again.');
    const tenant = get(app.db, 'SELECT * FROM tenants WHERE id = ?', claims.tid);
    if (!tenant) throw new HttpError(401, 'Conversation expired. Please start again.');
    return { tenant, claims };
  };
  const corsFor = (ctx: Ctx) => {
    try {
      return widgetCors(ctx, getSettings(app.db, tenantOfToken(ctx).tenant.id).channels.widget.allowedOrigins);
    } catch {
      return widgetCors(ctx);
    }
  };

  // Preflight for every widget route.
  for (const path of ['/config', '/conversations', '/messages', '/feedback', '/lead', '/handoff']) {
    router.add('OPTIONS', `/api/widget${path}`, (ctx) => {
      ctx.res.writeHead(204, { ...widgetCors(ctx), 'access-control-allow-headers': 'authorization, content-type', 'access-control-allow-methods': 'GET, POST, OPTIONS', 'access-control-max-age': '600' });
      ctx.res.end();
    });
  }

  router.get('/api/widget/config', (ctx) => {
    const tenant = tenantByKey(app, ctx.url.searchParams.get('key'));
    const s = getSettings(app.db, tenant.id);
    if (!s.channels.widget.enabled) throw new HttpError(403, 'The widget is disabled for this workspace');
    if (!originAllowed(ctx, s.channels.widget.allowedOrigins)) throw new HttpError(403, 'This site is not allowed to embed the widget');
    return sendJson(ctx.res, 200, {
      name: tenant.name, brand: s.brand,
      handoff: s.handoff.enabled, leadCapture: s.handoff.offerLeadCapture,
      demoMode: s.ai.providers.every((p) => p === 'demo'),
    }, widgetCors(ctx, s.channels.widget.allowedOrigins));
  });

  router.post('/api/widget/conversations', async (ctx) => {
    const body = await ctx.body();
    const tenant = tenantByKey(app, body.key);
    const s = getSettings(app.db, tenant.id);
    if (!s.channels.widget.enabled || !originAllowed(ctx, s.channels.widget.allowedOrigins)) throw new HttpError(403, 'This site is not allowed to use the widget');
    if (!app.limits.conversation.allow(`ip:${ctx.ip}`)) throw new HttpError(429, 'Too many conversations started. Please try again later.');
    const conv = startConversation(app.svc, { tenantId: tenant.id, channel: 'widget', visitor: { origin: ctx.req.headers.origin ?? null } });
    return sendJson(ctx.res, 201, { token: signToken(config.appSecret, { cid: conv.id, tid: tenant.id }, TOKEN_TTL) }, widgetCors(ctx, s.channels.widget.allowedOrigins));
  });

  mountVisitorRoutes(
    router, app, '/api/widget',
    (ctx) => {
      const { claims } = tenantOfToken(ctx);
      const conv = get(app.db, 'SELECT * FROM conversations WHERE id = ? AND tenant_id = ?', claims.cid, claims.tid);
      if (!conv) throw new HttpError(404, 'Conversation not found');
      return conv;
    },
    corsFor,
  );
}
