import { all, get, run, type Row } from '../db.ts';
import { audit, listAudit, recordUsage } from '../audit.ts';
import { addUser, requireRole, type Role, type Session } from '../auth.ts';
import { config, flags } from '../config.ts';
import type { App } from '../context.ts';
import { HttpError, openSse, sendJson, type Ctx, type Router } from '../http.ts';
import { claimConversation, handleUserMessage, operatorReply, parseCitations, requireConversation, resolveConversation, startConversation, escalate } from '../chat/service.ts';
import { embedderFor } from '../rag/embed.ts';
import { sanitizeQuestion } from '../rag/guard.ts';
import { search } from '../rag/search.ts';
import { ACCESS_LEVELS, deleteDocument, ingestDocument, loadSampleKnowledgeIfEmpty, reindexTenant, touchIndex, type Access } from '../rag/store.ts';
import { cleanText, isEmail, signToken } from '../security.ts';
import { getSettings, updateSettings, KNOWN_PROVIDERS } from '../settings.ts';
import { MAX_UPLOAD_BYTES, SUPPORTED_EXTENSIONS } from '../rag/parse.ts';

const DEMO_MAX_UPLOAD_BYTES = 512 * 1024;
const DEMO_MAX_DOCUMENTS = 25;

const csvCell = (v: unknown) => `"${String(v ?? '').replace(/"/g, '""').replace(/^([=+\-@\t\r])/, "'$1")}"`;

export function mountAdmin(router: Router, app: App): void {
  const { db } = app;
  const guard = (min: Role, ctx: Ctx): Session => {
    const s = requireRole(db, ctx, min);
    if (!app.limits.admin.allow(`u:${s.user.id}`)) throw new HttpError(429, 'Too many requests');
    return s;
  };
  const ok = (ctx: Ctx, data: unknown = { ok: true }, status = 200) => sendJson(ctx.res, status, data);
  const onUsage = (tenantId: string) => (_k: 'embed', provider: string, model: string, tokens: number) => recordUsage(db, tenantId, 'embed', provider, model, tokens);
  const clearanceOf = (s: Session): Access => (s.role === 'operator' ? 'staff' : 'private');
  // Changing shared demo accounts would lock other visitors out.
  const notInDemo = () => {
    if (flags.demoMode) throw new HttpError(403, 'Managing team accounts is disabled in the public demo');
  };

  router.get('/api/admin/me', (ctx) => {
    const s = guard('operator', ctx);
    const tenant = get(db, 'SELECT id, slug, name, site_key FROM tenants WHERE id = ?', s.tenantId)!;
    return ok(ctx, { user: s.user, tenant });
  });

  // ---- analytics ----
  router.get('/api/admin/overview', (ctx) => {
    const s = guard('operator', ctx);
    const t = s.tenantId;
    const days = Math.min(90, Math.max(7, Number(ctx.url.searchParams.get('days')) || 14));
    const since = `-${days} days`;
    const one = (sql: string, ...p: unknown[]) => get(db, sql, ...p) ?? {};
    const totals = one(
      `SELECT (SELECT COUNT(*) FROM conversations WHERE tenant_id = ?1 AND created_at >= datetime('now', ?2)) conversations,
              (SELECT COUNT(*) FROM messages WHERE tenant_id = ?1 AND role = 'user' AND created_at >= datetime('now', ?2)) questions,
              (SELECT COUNT(*) FROM messages WHERE tenant_id = ?1 AND role = 'assistant' AND grounded = 1 AND created_at >= datetime('now', ?2)) grounded,
              (SELECT COUNT(*) FROM messages WHERE tenant_id = ?1 AND role = 'assistant' AND grounded = 0 AND created_at >= datetime('now', ?2)) unanswered,
              (SELECT ROUND(AVG(latency_ms)) FROM messages WHERE tenant_id = ?1 AND role = 'assistant' AND latency_ms IS NOT NULL AND created_at >= datetime('now', ?2)) avg_latency_ms,
              (SELECT COUNT(*) FROM messages WHERE tenant_id = ?1 AND feedback = 1 AND created_at >= datetime('now', ?2)) thumbs_up,
              (SELECT COUNT(*) FROM messages WHERE tenant_id = ?1 AND feedback = -1 AND created_at >= datetime('now', ?2)) thumbs_down,
              (SELECT COUNT(*) FROM leads WHERE tenant_id = ?1 AND created_at >= datetime('now', ?2)) leads,
              (SELECT COUNT(*) FROM escalations WHERE tenant_id = ?1 AND created_at >= datetime('now', ?2)) escalations,
              (SELECT COUNT(*) FROM escalations WHERE tenant_id = ?1 AND status != 'resolved') open_escalations,
              (SELECT COUNT(*) FROM documents WHERE tenant_id = ?1 AND status = 'indexed') documents,
              (SELECT COUNT(*) FROM documents WHERE tenant_id = ?1 AND status = 'failed') failed_documents,
              (SELECT COUNT(*) FROM outbox WHERE tenant_id = ?1 AND status IN ('failed','dead')) failed_events`,
      t, since,
    );
    const perDay = all(db, `SELECT date(created_at) day, COUNT(*) questions, SUM(CASE WHEN role = 'assistant' AND grounded = 1 THEN 1 ELSE 0 END) grounded FROM messages WHERE tenant_id = ? AND role IN ('user','assistant') AND created_at >= datetime('now', ?) GROUP BY day ORDER BY day`, t, since);
    const perDayQ = all(db, `SELECT date(created_at) day, COUNT(*) n FROM messages WHERE tenant_id = ? AND role = 'user' AND created_at >= datetime('now', ?) GROUP BY day`, t, since);
    const byChannel = all(db, `SELECT c.channel, COUNT(*) n FROM messages m JOIN conversations c ON c.id = m.conversation_id WHERE m.tenant_id = ? AND m.role = 'user' AND m.created_at >= datetime('now', ?) GROUP BY c.channel`, t, since);
    const usage = all(db, `SELECT date(created_at) day, provider, kind, SUM(prompt_tokens) prompt_tokens, SUM(completion_tokens) completion_tokens, COUNT(*) calls FROM usage_events WHERE tenant_id = ? AND created_at >= datetime('now', ?) GROUP BY day, provider, kind ORDER BY day`, t, since);
    // Questions the knowledge base could not answer: the most useful list for improving documents.
    const gaps = all(db, `SELECT u.content question, COUNT(*) n FROM messages a JOIN messages u ON u.conversation_id = a.conversation_id AND u.role = 'user' AND u.rowid = (SELECT MAX(rowid) FROM messages x WHERE x.conversation_id = a.conversation_id AND x.role = 'user' AND x.rowid < a.rowid)
      WHERE a.tenant_id = ? AND a.role = 'assistant' AND a.grounded = 0 AND a.created_at >= datetime('now', ?) GROUP BY lower(u.content) ORDER BY n DESC, MAX(a.created_at) DESC LIMIT 8`, t, since);
    const topDocs = all(db, `SELECT json_extract(j.value, '$.title') title, COUNT(*) n FROM messages m, json_each(m.citations) j WHERE m.tenant_id = ? AND m.created_at >= datetime('now', ?) GROUP BY title ORDER BY n DESC LIMIT 6`, t, since);
    const leadsByStatus = all(db, `SELECT status, COUNT(*) n FROM leads WHERE tenant_id = ? GROUP BY status`, t);
    return ok(ctx, { days, totals, perDay: perDay.map((r) => ({ ...r, questions: perDayQ.find((q) => q.day === r.day)?.n ?? 0 })), byChannel, usage, gaps, topDocs, leadsByStatus });
  });

  // ---- knowledge ----
  const docView = (d: Row) => ({ id: d.id, title: d.title, filename: d.filename, mime: d.mime, size: d.size, access: d.access, status: d.status, error: d.error, version: d.version, chunk_count: d.chunk_count, flagged_chunks: d.flagged ?? 0, created_at: d.created_at, updated_at: d.updated_at });

  router.get('/api/admin/documents', (ctx) => {
    const s = guard('operator', ctx);
    const rows = all(db, `SELECT d.*, (SELECT COUNT(*) FROM chunks c WHERE c.document_id = d.id AND c.suspicious = 1) flagged FROM documents d WHERE d.tenant_id = ? ORDER BY d.updated_at DESC`, s.tenantId);
    return ok(ctx, { documents: rows.map(docView), supported: SUPPORTED_EXTENSIONS, maxBytes: MAX_UPLOAD_BYTES });
  });

  router.get('/api/admin/documents/:id', (ctx) => {
    const s = guard('operator', ctx);
    const d = get(db, 'SELECT * FROM documents WHERE id = ? AND tenant_id = ?', ctx.params.id, s.tenantId);
    if (!d) throw new HttpError(404, 'Document not found');
    const chunks = all(db, 'SELECT ord, heading, page, tokens, suspicious, text FROM chunks WHERE document_id = ? ORDER BY ord', d.id);
    return ok(ctx, { document: docView(d), chunks });
  });

  // Uploads are sent as the raw request body; the file name and settings travel in headers.
  const upload = async (ctx: Ctx, s: Session, documentId?: string) => {
    const header = (name: string): string => {
      try { return decodeURIComponent(String(ctx.req.headers[name] ?? '')); } catch { throw new HttpError(400, `Invalid ${name} header`); }
    };
    const filename = cleanText(header('x-filename'), 200).replace(/[/\\]/g, '_');
    if (!filename) throw new HttpError(400, 'Missing X-Filename header');
    const access = String(ctx.req.headers['x-access'] ?? 'public') as Access;
    if (!ACCESS_LEVELS.includes(access)) throw new HttpError(400, 'X-Access must be public, staff or private');
    const title = cleanText(header('x-title'), 160) || undefined;
    const data = await ctx.raw(MAX_UPLOAD_BYTES + 1024);
    if (flags.demoMode) {
      if (data.length > DEMO_MAX_UPLOAD_BYTES) throw new HttpError(413, 'The public demo accepts files up to 512 KB');
      if (!documentId && Number(get(db, 'SELECT COUNT(*) n FROM documents WHERE tenant_id = ?', s.tenantId)!.n) >= DEMO_MAX_DOCUMENTS) {
        throw new HttpError(403, 'The public demo is full. Delete a document or wait for the next reset.');
      }
    }
    try {
      const doc = await ingestDocument(db, { tenantId: s.tenantId, filename, data, title, access, actor: s.user.id, documentId }, { onUsage: onUsage(s.tenantId) });
      audit(db, s.tenantId, s.user.id, documentId ? 'document.updated' : 'document.uploaded', doc.id, { filename, access, size: data.length }, ctx.ip);
      return ok(ctx, { document: docView(doc) }, documentId ? 200 : 201);
    } catch (err) {
      audit(db, s.tenantId, s.user.id, 'document.rejected', undefined, { filename, error: (err as Error).message }, ctx.ip);
      throw new HttpError(422, (err as Error).message);
    }
  };
  router.post('/api/admin/documents', (ctx) => upload(ctx, guard('admin', ctx)));
  router.put('/api/admin/documents/:id', (ctx) => upload(ctx, guard('admin', ctx), ctx.params.id));

  router.patch('/api/admin/documents/:id', async (ctx) => {
    const s = guard('admin', ctx);
    const body = await ctx.body();
    const d = get(db, 'SELECT * FROM documents WHERE id = ? AND tenant_id = ?', ctx.params.id, s.tenantId);
    if (!d) throw new HttpError(404, 'Document not found');
    const access = body.access ?? d.access;
    if (!ACCESS_LEVELS.includes(access)) throw new HttpError(400, 'Invalid access level');
    run(db, `UPDATE documents SET title = ?, access = ?, updated_at = datetime('now') WHERE id = ?`, cleanText(body.title, 160) || d.title, access, d.id);
    touchIndex(s.tenantId);
    audit(db, s.tenantId, s.user.id, 'document.settings_changed', d.id, { access }, ctx.ip);
    return ok(ctx, { document: docView(get(db, 'SELECT * FROM documents WHERE id = ?', d.id)!) });
  });

  router.delete('/api/admin/documents/:id', (ctx) => {
    const s = guard('admin', ctx);
    if (!deleteDocument(db, s.tenantId, ctx.params.id!)) throw new HttpError(404, 'Document not found');
    audit(db, s.tenantId, s.user.id, 'document.deleted', ctx.params.id, {}, ctx.ip);
    return ok(ctx);
  });

  router.post('/api/admin/knowledge/reindex', async (ctx) => {
    const s = guard('admin', ctx);
    const r = await reindexTenant(db, s.tenantId, { onUsage: onUsage(s.tenantId) });
    audit(db, s.tenantId, s.user.id, 'knowledge.reindexed', undefined, r, ctx.ip);
    return ok(ctx, r);
  });

  router.post('/api/admin/knowledge/samples', async (ctx) => {
    const s = guard('admin', ctx);
    const n = await loadSampleKnowledgeIfEmpty(db, s.tenantId, s.user.id);
    audit(db, s.tenantId, s.user.id, 'knowledge.samples_loaded', undefined, { documents: n }, ctx.ip);
    return ok(ctx, { added: n });
  });

  // Retrieval inspector: shows what would be retrieved, with scores. No model is called.
  router.post('/api/admin/retrieval', async (ctx) => {
    const s = guard('operator', ctx);
    const body = await ctx.body();
    const settings = getSettings(db, s.tenantId);
    const clearance = ACCESS_LEVELS.includes(body.clearance) && ACCESS_LEVELS.indexOf(body.clearance) <= ACCESS_LEVELS.indexOf(clearanceOf(s)) ? body.clearance : 'public';
    const r = await search(db, { tenantId: s.tenantId, query: sanitizeQuestion(String(body.query ?? '')), clearance, topK: settings.ai.topK, minCoverage: settings.ai.minCoverage, embedder: embedderFor(settings.ai.embeddings) });
    return ok(ctx, { relevant: r.relevant, confidence: r.confidence, threshold: settings.ai.minCoverage, hits: r.hits.map((h) => ({ ...h, text: h.text.slice(0, 400) })) });
  });

  // ---- console chat (internal assistant) ----
  router.post('/api/admin/chat', async (ctx) => {
    const s = guard('operator', ctx);
    const body = await ctx.body();
    let conv = body.conversationId ? get(db, `SELECT * FROM conversations WHERE id = ? AND tenant_id = ? AND channel = 'console'`, body.conversationId, s.tenantId) : undefined;
    const clearance = ACCESS_LEVELS.includes(body.clearance) && ACCESS_LEVELS.indexOf(body.clearance) <= ACCESS_LEVELS.indexOf(clearanceOf(s)) ? body.clearance : clearanceOf(s);
    if (!conv) conv = startConversation(app.svc, { tenantId: s.tenantId, channel: 'console', clearance, visitor: { user: s.user.name } });
    else if (conv.clearance !== clearance) run(db, 'UPDATE conversations SET clearance = ? WHERE id = ?', clearance, conv.id), (conv = { ...conv, clearance });
    const send = openSse(ctx.res);
    try {
      const turn = await handleUserMessage(app.svc, conv, String(body.text ?? ''), { onToken: (t) => send('token', { t }), onReset: () => send('reset', {}) });
      const m = turn.message;
      send('final', { conversationId: conv.id, message: m && { id: m.id, content: m.content, citations: parseCitations(m.citations), grounded: m.grounded === 1, confidence: m.confidence, provider: m.provider, model: m.model, latency_ms: m.latency_ms, prompt_tokens: m.prompt_tokens, completion_tokens: m.completion_tokens } });
    } catch (err) {
      send('error', { error: err instanceof HttpError ? err.message : 'Something went wrong' });
    }
    ctx.res.end();
    return undefined;
  });

  // ---- conversations & escalations ----
  router.get('/api/admin/conversations', (ctx) => {
    const s = guard('operator', ctx);
    const q = ctx.url.searchParams;
    const where = ['c.tenant_id = ?'];
    const params: unknown[] = [s.tenantId];
    for (const [key, col] of [['status', 'c.status'], ['channel', 'c.channel']] as const) {
      const v = q.get(key);
      if (v) { where.push(`${col} = ?`); params.push(v); }
    }
    const text = cleanText(q.get('q'), 100);
    if (text) { where.push('EXISTS (SELECT 1 FROM messages m WHERE m.conversation_id = c.id AND m.content LIKE ?)'); params.push(`%${text.replace(/[%_]/g, '')}%`); }
    const rows = all(db, `SELECT c.id, c.channel, c.status, c.clearance, c.visitor, c.assigned_to, c.created_at, c.updated_at,
        (SELECT COUNT(*) FROM messages m WHERE m.conversation_id = c.id AND m.role = 'user') questions,
        (SELECT content FROM messages m WHERE m.conversation_id = c.id AND m.role = 'user' ORDER BY m.rowid LIMIT 1) first_question,
        (SELECT COUNT(*) FROM messages m WHERE m.conversation_id = c.id AND m.grounded = 0) unanswered,
        (SELECT COUNT(*) FROM leads l WHERE l.conversation_id = c.id) leads
      FROM conversations c WHERE ${where.join(' AND ')} AND c.channel != 'console' ORDER BY c.updated_at DESC LIMIT 200`, ...params);
    return ok(ctx, { conversations: rows.map((r) => ({ ...r, visitor: JSON.parse(r.visitor) })) });
  });

  router.get('/api/admin/conversations/:id', (ctx) => {
    const s = guard('operator', ctx);
    const conv = requireConversation(db, s.tenantId, ctx.params.id!);
    const messages = all(db, 'SELECT * FROM messages WHERE conversation_id = ? ORDER BY created_at, rowid', conv.id).map((m) => ({ ...m, citations: parseCitations(m.citations) }));
    return ok(ctx, { conversation: { ...conv, visitor: JSON.parse(conv.visitor) }, messages, leads: all(db, 'SELECT id, name, email, phone, status FROM leads WHERE conversation_id = ?', conv.id), escalation: get(db, 'SELECT * FROM escalations WHERE conversation_id = ? ORDER BY created_at DESC LIMIT 1', conv.id) ?? null });
  });
  router.post('/api/admin/conversations/:id/claim', (ctx) => {
    const s = guard('operator', ctx);
    return ok(ctx, { conversation: claimConversation(app.svc, s.tenantId, ctx.params.id!, s.user.id) });
  });
  router.post('/api/admin/conversations/:id/reply', async (ctx) => {
    const s = guard('operator', ctx);
    const r = await operatorReply(app.svc, s.tenantId, ctx.params.id!, s.user.id, String((await ctx.body()).text ?? ''));
    return ok(ctx, { message: r.message, delivered: r.delivered });
  });
  router.post('/api/admin/conversations/:id/resolve', async (ctx) => {
    const s = guard('operator', ctx);
    resolveConversation(app.svc, s.tenantId, ctx.params.id!, s.user.id, Boolean((await ctx.body()).backToAi));
    return ok(ctx);
  });
  router.post('/api/admin/conversations/:id/escalate', async (ctx) => {
    const s = guard('operator', ctx);
    await escalate(app.svc, requireConversation(db, s.tenantId, ctx.params.id!), 'Escalated by staff');
    return ok(ctx);
  });
  router.delete('/api/admin/conversations/:id', (ctx) => {
    const s = guard('admin', ctx);
    requireConversation(db, s.tenantId, ctx.params.id!);
    run(db, 'DELETE FROM conversations WHERE id = ?', ctx.params.id);
    audit(db, s.tenantId, s.user.id, 'conversation.deleted', ctx.params.id, {}, ctx.ip);
    return ok(ctx);
  });

  router.get('/api/admin/escalations', (ctx) => {
    const s = guard('operator', ctx);
    const rows = all(db, `SELECT e.*, c.channel, c.status conversation_status, u.name assignee,
        (SELECT content FROM messages m WHERE m.conversation_id = e.conversation_id AND m.role = 'user' ORDER BY m.rowid DESC LIMIT 1) last_question
      FROM escalations e JOIN conversations c ON c.id = e.conversation_id LEFT JOIN users u ON u.id = e.assigned_to
      WHERE e.tenant_id = ? ORDER BY (e.status = 'resolved'), e.created_at DESC LIMIT 100`, s.tenantId);
    return ok(ctx, { escalations: rows });
  });

  // ---- leads ----
  router.get('/api/admin/leads', (ctx) => {
    const s = guard('operator', ctx);
    const status = ctx.url.searchParams.get('status');
    const rows = all(db, `SELECT * FROM leads WHERE tenant_id = ? ${status ? 'AND status = ?' : ''} ORDER BY created_at DESC LIMIT 500`, ...(status ? [s.tenantId, status] : [s.tenantId]));
    return ok(ctx, { leads: rows });
  });
  router.get('/api/admin/leads.csv', (ctx) => {
    const s = guard('admin', ctx);
    const rows = all(db, 'SELECT created_at, name, email, phone, company, source, status, message FROM leads WHERE tenant_id = ? ORDER BY created_at DESC', s.tenantId);
    const csv = ['created_at,name,email,phone,company,source,status,message', ...rows.map((r) => [r.created_at, r.name, r.email, r.phone, r.company, r.source, r.status, r.message].map(csvCell).join(','))].join('\n');
    ctx.res.writeHead(200, { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': 'attachment; filename="leads.csv"', 'cache-control': 'no-store' });
    ctx.res.end(csv);
    return undefined;
  });
  router.patch('/api/admin/leads/:id', async (ctx) => {
    const s = guard('operator', ctx);
    const status = (await ctx.body()).status;
    if (!['new', 'contacted', 'qualified', 'won', 'lost'].includes(status)) throw new HttpError(400, 'Invalid status');
    if (!get(db, 'SELECT 1 FROM leads WHERE id = ? AND tenant_id = ?', ctx.params.id, s.tenantId)) throw new HttpError(404, 'Lead not found');
    run(db, 'UPDATE leads SET status = ? WHERE id = ?', status, ctx.params.id);
    audit(db, s.tenantId, s.user.id, 'lead.status_changed', ctx.params.id, { status });
    return ok(ctx);
  });
  router.delete('/api/admin/leads/:id', (ctx) => {
    const s = guard('admin', ctx);
    if (!get(db, 'SELECT 1 FROM leads WHERE id = ? AND tenant_id = ?', ctx.params.id, s.tenantId)) throw new HttpError(404, 'Lead not found');
    run(db, 'DELETE FROM leads WHERE id = ?', ctx.params.id);
    audit(db, s.tenantId, s.user.id, 'lead.deleted', ctx.params.id, {}, ctx.ip);
    return ok(ctx);
  });

  // Data erasure for a person who asks to be forgotten: leads, their conversations and local copies.
  router.post('/api/admin/privacy/erase', async (ctx) => {
    const s = guard('admin', ctx);
    const email = cleanText((await ctx.body()).email, 320).toLowerCase();
    if (!isEmail(email)) throw new HttpError(400, 'Enter the email address to erase');
    const leads = all(db, 'SELECT id, conversation_id FROM leads WHERE tenant_id = ? AND lower(email) = ?', s.tenantId, email);
    for (const l of leads) {
      if (l.conversation_id) run(db, 'DELETE FROM conversations WHERE id = ? AND tenant_id = ?', l.conversation_id, s.tenantId);
      run(db, 'DELETE FROM leads WHERE id = ?', l.id);
    }
    const like = `%${email.replace(/[%_]/g, '')}%`;
    const rec = db.prepare('DELETE FROM local_records WHERE tenant_id = ? AND lower(data) LIKE ?').run(s.tenantId, like);
    const out = db.prepare(`UPDATE outbox SET payload = '{"erased":true}' WHERE tenant_id = ? AND lower(payload) LIKE ?`).run(s.tenantId, like);
    audit(db, s.tenantId, s.user.id, 'privacy.erased', undefined, { leads: leads.length, localRecords: Number(rec.changes), events: Number(out.changes) }, ctx.ip);
    return ok(ctx, { leads: leads.length, localRecords: Number(rec.changes), events: Number(out.changes), note: 'Data already forwarded to n8n or an external CRM must be deleted there as well.' });
  });

  // ---- settings, AI and channels ----
  router.get('/api/admin/settings', (ctx) => {
    const s = guard('operator', ctx);
    return ok(ctx, { settings: getSettings(db, s.tenantId), providers: KNOWN_PROVIDERS.map((p) => ({ id: p, configured: app.svc.providers[p]?.configured() ?? false, model: app.svc.providers[p]?.model })), embedder: embedderFor(getSettings(db, s.tenantId).ai.embeddings).model });
  });
  router.put('/api/admin/settings', async (ctx) => {
    const s = guard('admin', ctx);
    const before = getSettings(db, s.tenantId);
    const patch = await ctx.body();
    // These would break the shared chat for every other visitor until the next reset.
    if (flags.demoMode && ((patch.ai?.providers && !patch.ai.providers.includes?.('demo')) || patch.ai?.embeddings === 'openai' || patch.channels?.widget?.enabled === false)) {
      throw new HttpError(403, 'The public demo keeps the demo provider, local embeddings and the website widget on');
    }
    const next = updateSettings(db, s.tenantId, patch);
    audit(db, s.tenantId, s.user.id, 'settings.updated', undefined, { reindexNeeded: before.ai.embeddings !== next.ai.embeddings }, ctx.ip);
    return ok(ctx, { settings: next, reindexNeeded: before.ai.embeddings !== next.ai.embeddings });
  });

  router.get('/api/admin/channels', (ctx) => {
    const s = guard('operator', ctx);
    const tenant = get(db, 'SELECT slug, site_key FROM tenants WHERE id = ?', s.tenantId)!;
    const botHere = Boolean(app.telegram) && tenant.slug === config.demoTenant;
    return ok(ctx, {
      siteKey: tenant.site_key, publicUrl: config.publicUrl,
      snippet: `<script src="${config.publicUrl}/widget.js" data-key="${tenant.site_key}" async></script>`,
      telegram: { botConfigured: botHere, mode: config.telegram.mode, webhookUrl: `${config.publicUrl}/api/telegram/webhook`, webhookSecretSet: Boolean(config.telegram.webhookSecret), servesThisWorkspace: tenant.slug === config.demoTenant },
      miniappUrl: `${config.publicUrl}/miniapp/`,
    });
  });
  router.post('/api/admin/channels/telegram-link-code', (ctx) => {
    const s = guard('admin', ctx);
    return ok(ctx, { code: signToken(config.appSecret, { uid: s.user.id, tid: s.tenantId }, 900), expiresInMinutes: 15 });
  });

  // ---- integrations ----
  router.get('/api/admin/integrations', (ctx) => {
    const s = guard('operator', ctx);
    const t = s.tenantId;
    return ok(ctx, {
      n8n: { connected: app.svc.automation.connected, urlSet: Boolean(config.n8n.url), secretSet: Boolean(config.n8n.secret) },
      counts: all(db, 'SELECT status, COUNT(*) n FROM outbox WHERE tenant_id = ? GROUP BY status', t),
      events: all(db, 'SELECT id, event, status, attempts, last_error, next_attempt_at, created_at, updated_at FROM outbox WHERE tenant_id = ? ORDER BY created_at DESC LIMIT 60', t),
      local: all(db, 'SELECT id, kind, data, created_at FROM local_records WHERE tenant_id = ? ORDER BY id DESC LIMIT 40', t).map((r) => ({ ...r, data: JSON.parse(r.data) })),
    });
  });
  router.post('/api/admin/integrations/events/:id/retry', async (ctx) => {
    const s = guard('admin', ctx);
    if (!app.svc.automation.retry(s.tenantId, ctx.params.id!)) throw new HttpError(404, 'Only failed events can be retried');
    await app.svc.automation.attempt(ctx.params.id!);
    audit(db, s.tenantId, s.user.id, 'automation.retried', ctx.params.id, {}, ctx.ip);
    return ok(ctx, { event: get(db, 'SELECT id, status, attempts, last_error FROM outbox WHERE id = ?', ctx.params.id) });
  });
  router.post('/api/admin/integrations/test', async (ctx) => {
    const s = guard('admin', ctx);
    const row = await app.svc.automation.emit(s.tenantId, 'lead.created', { leadId: 'test', name: 'Test Lead (n8n connection test)', email: 'test@example.invalid', phone: '', company: '', message: 'Connection test from the admin console', source: 'test', createdAt: new Date().toISOString(), followupHours: 24, test: true });
    audit(db, s.tenantId, s.user.id, 'automation.test', row.id, {}, ctx.ip);
    return ok(ctx, { event: { id: row.id, status: row.status, last_error: row.last_error } });
  });

  // ---- team ----
  router.get('/api/admin/team', (ctx) => {
    const s = guard('admin', ctx);
    return ok(ctx, { users: all(db, 'SELECT id, email, name, role, active, created_at FROM users WHERE tenant_id = ? ORDER BY created_at', s.tenantId) });
  });
  router.post('/api/admin/team', async (ctx) => {
    const s = guard('admin', ctx);
    notInDemo();
    const b = await ctx.body();
    const role = b.role as Role;
    if (!['admin', 'operator'].includes(role)) throw new HttpError(400, 'Role must be admin or operator');
    if (role === 'admin' && s.role !== 'owner') throw new HttpError(403, 'Only the owner can add administrators');
    if (!isEmail(b.email) || !cleanText(b.name, 80)) throw new HttpError(400, 'Name and a valid email are required');
    const { user, password } = await addUser(db, s.tenantId, { email: b.email, name: cleanText(b.name, 80), role });
    audit(db, s.tenantId, s.user.id, 'team.added', user.id, { role }, ctx.ip);
    return ok(ctx, { user, temporaryPassword: password }, 201);
  });
  router.patch('/api/admin/team/:id', async (ctx) => {
    const s = guard('admin', ctx);
    notInDemo();
    const target = get(db, 'SELECT * FROM users WHERE id = ? AND tenant_id = ?', ctx.params.id, s.tenantId);
    if (!target) throw new HttpError(404, 'User not found');
    if (target.role === 'owner' || target.id === s.user.id) throw new HttpError(400, 'You cannot change the owner or yourself here');
    if (target.role === 'admin' && s.role !== 'owner') throw new HttpError(403, 'Only the owner can change administrators');
    const b = await ctx.body();
    if (b.role !== undefined) {
      if (!['admin', 'operator'].includes(b.role) || (b.role === 'admin' && s.role !== 'owner')) throw new HttpError(403, 'Not allowed');
      run(db, 'UPDATE users SET role = ? WHERE id = ?', b.role, target.id);
    }
    if (b.active !== undefined) {
      run(db, 'UPDATE users SET active = ? WHERE id = ?', b.active ? 1 : 0, target.id);
      if (!b.active) run(db, 'DELETE FROM sessions WHERE user_id = ?', target.id);
    }
    audit(db, s.tenantId, s.user.id, 'team.updated', target.id, { role: b.role, active: b.active }, ctx.ip);
    return ok(ctx);
  });

  router.get('/api/admin/audit', (ctx) => {
    const s = guard('admin', ctx);
    return ok(ctx, { entries: listAudit(db, s.tenantId, 150) });
  });
}
