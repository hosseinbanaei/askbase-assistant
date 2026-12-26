import type { Row } from '../db.ts';
import { HttpError, openSse, sendJson, type Ctx, type Router } from '../http.ts';
import { createLead, escalate, handleUserMessage, publicMessages, setFeedback } from '../chat/service.ts';
import type { App } from '../context.ts';

export type ResolveConversation = (ctx: Ctx) => Promise<Row> | Row;

const MAX_MESSAGES_PER_CONVERSATION = 200;

function publicMessage(m: Row | null) {
  return m && { id: m.id, role: m.role, content: m.content, citations: JSON.parse(m.citations), grounded: m.grounded === 1, created_at: m.created_at };
}

/**
 * Routes shared by every visitor-facing channel (widget, Telegram Mini App): the channel supplies
 * `resolve`, which authenticates the caller and returns their conversation.
 */
export function mountVisitorRoutes(router: Router, app: App, prefix: string, resolve: ResolveConversation, extraHeaders: (ctx: Ctx) => Record<string, string> = () => ({})): void {
  router.post(`${prefix}/messages`, async (ctx) => {
    const conv = await resolve(ctx);
    if (!app.limits.message.allow(`${conv.id}`) || !app.limits.messageIp.allow(`ip:${ctx.ip}`)) throw new HttpError(429, 'You are sending messages too quickly. Please wait a moment.');
    const body = await ctx.body();
    if (typeof body.text !== 'string' || !body.text.trim()) throw new HttpError(400, 'Message is empty');
    const count = (app.db.prepare('SELECT COUNT(*) n FROM messages WHERE conversation_id = ?').get(conv.id) as { n: number }).n;
    if (count >= MAX_MESSAGES_PER_CONVERSATION) throw new HttpError(429, 'This conversation is full. Please start a new one.');
    const headers = extraHeaders(ctx);

    if (String(ctx.req.headers.accept).includes('text/event-stream')) {
      const send = openSse(ctx.res, headers);
      try {
        const turn = await handleUserMessage(app.svc, conv, body.text, { onToken: (t) => send('token', { t }), onReset: () => send('reset', {}) });
        send('final', { message: publicMessage(turn.message), handoff: turn.handoff, offerHandoff: turn.offerHandoff });
      } catch (err) {
        send('error', { error: err instanceof HttpError ? err.message : 'Something went wrong. Please try again.' });
      }
      ctx.res.end();
      return undefined;
    }
    const turn = await handleUserMessage(app.svc, conv, body.text);
    return sendJson(ctx.res, 200, { message: publicMessage(turn.message), handoff: turn.handoff, offerHandoff: turn.offerHandoff }, headers);
  });

  // Polling is how a visitor receives operator replies.
  router.get(`${prefix}/messages`, async (ctx) => {
    const conv = await resolve(ctx);
    const after = ctx.url.searchParams.get('after') || undefined;
    return sendJson(ctx.res, 200, { status: conv.status, messages: publicMessages(app.db, conv.id, after).map((m) => ({ ...m, grounded: m.grounded === 1 })) }, extraHeaders(ctx));
  });

  router.post(`${prefix}/feedback`, async (ctx) => {
    const conv = await resolve(ctx);
    const body = await ctx.body();
    if (!setFeedback(app.db, conv, String(body.messageId), Number(body.value))) throw new HttpError(404, 'Message not found');
    return sendJson(ctx.res, 200, { ok: true }, extraHeaders(ctx));
  });

  router.post(`${prefix}/lead`, async (ctx) => {
    const conv = await resolve(ctx);
    if (!app.limits.lead.allow(`ip:${ctx.ip}`)) throw new HttpError(429, 'Too many submissions. Please try again later.');
    const body = await ctx.body();
    const lead = await createLead(app.svc, conv.tenant_id, conv.channel, body, conv.id);
    return sendJson(ctx.res, 201, { ok: true, id: lead.id }, extraHeaders(ctx));
  });

  router.post(`${prefix}/handoff`, async (ctx) => {
    const conv = await resolve(ctx);
    await escalate(app.svc, conv, 'Visitor asked for a person');
    return sendJson(ctx.res, 200, { ok: true }, extraHeaders(ctx));
  });
}
