import { all, get, id, run, type Db, type Row } from '../db.ts';
import { audit, recordUsage } from '../audit.ts';
import type { ProviderRegistry } from '../llm/chain.ts';
import { answerQuestion, type Answer, type Citation } from '../rag/answer.ts';
import { sanitizeQuestion } from '../rag/guard.ts';
import type { Access } from '../rag/store.ts';
import { cleanText, isEmail } from '../security.ts';
import { getSettings } from '../settings.ts';
import { Automation } from '../automation/outbox.ts';
import { HttpError } from '../http.ts';

export type Channel = 'widget' | 'telegram' | 'miniapp' | 'console';

export interface Services {
  db: Db;
  providers: ProviderRegistry;
  automation: Automation;
  /** Push an operator message to the visitor's channel (Telegram). Returns whether it was delivered. */
  deliver?: (conversation: Row, text: string) => Promise<boolean>;
}

export function startConversation(svc: Services, input: { tenantId: string; channel: Channel; externalId?: string; clearance?: Access; visitor?: Record<string, unknown> }): Row {
  const convId = id();
  run(svc.db, 'INSERT INTO conversations (id, tenant_id, channel, external_id, clearance, visitor) VALUES (?,?,?,?,?,?)', convId, input.tenantId, input.channel, input.externalId ?? null, input.clearance ?? 'public', JSON.stringify(input.visitor ?? {}));
  return get(svc.db, 'SELECT * FROM conversations WHERE id = ?', convId)!;
}

/** Find the open conversation of an external user (Telegram chat), or start one. */
export function conversationFor(svc: Services, input: { tenantId: string; channel: Channel; externalId: string; clearance?: Access; visitor?: Record<string, unknown> }): Row {
  const existing = get(svc.db, `SELECT * FROM conversations WHERE tenant_id = ? AND channel = ? AND external_id = ? AND status != 'resolved' ORDER BY created_at DESC LIMIT 1`, input.tenantId, input.channel, input.externalId);
  if (existing) {
    if (input.clearance && existing.clearance !== input.clearance) run(svc.db, 'UPDATE conversations SET clearance = ? WHERE id = ?', input.clearance, existing.id);
    return get(svc.db, 'SELECT * FROM conversations WHERE id = ?', existing.id)!;
  }
  return startConversation(svc, input);
}

const WANTS_HUMAN = /\b(human|real person|live agent|operator|representative|customer service|talk to (?:a |an )?(?:person|someone|agent)|speak to (?:a |an )?(?:person|someone|agent))\b/i;

export const parseCitations = (s: string): Citation[] => JSON.parse(s || '[]');

export function addMessage(db: Db, conv: Row, role: 'user' | 'assistant' | 'operator' | 'system', content: string, extra: Partial<Answer> = {}): Row {
  const msgId = id();
  run(
    db,
    `INSERT INTO messages (id, conversation_id, tenant_id, role, content, citations, grounded, confidence, provider, model, prompt_tokens, completion_tokens, latency_ms)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    msgId, conv.id, conv.tenant_id, role, content, JSON.stringify(extra.citations ?? []),
    extra.grounded === undefined ? null : Number(extra.grounded), extra.confidence ?? null, extra.provider ?? null, extra.model ?? null,
    extra.promptTokens ?? 0, extra.completionTokens ?? 0, extra.latencyMs ?? null,
  );
  run(db, `UPDATE conversations SET updated_at = datetime('now') WHERE id = ?`, conv.id);
  return get(db, 'SELECT * FROM messages WHERE id = ?', msgId)!;
}

export interface TurnResult {
  /** Present when the AI answered. */
  message: Row | null;
  /** The visitor is now waiting for, or talking with, a human. */
  handoff: boolean;
  /** The question could not be answered from documents; the UI should offer a human. */
  offerHandoff: boolean;
}

export async function handleUserMessage(
  svc: Services,
  conv: Row,
  text: string,
  hooks: { onToken?: (t: string) => void; onReset?: () => void } = {},
): Promise<TurnResult> {
  const question = sanitizeQuestion(text);
  if (!question) throw new HttpError(400, 'Message is empty');
  const settings = getSettings(svc.db, conv.tenant_id);
  const history = all(svc.db, `SELECT role, content FROM messages WHERE conversation_id = ? AND role IN ('user','assistant') ORDER BY created_at DESC, rowid DESC LIMIT 12`, conv.id)
    .reverse().map((m) => ({ role: m.role as 'user' | 'assistant', content: m.content as string }));

  addMessage(svc.db, conv, 'user', question);
  if (conv.status === 'resolved') run(svc.db, `UPDATE conversations SET status = 'ai' WHERE id = ?`, conv.id);

  // A human already owns this conversation: the AI stays silent.
  if (conv.status === 'waiting_operator' || conv.status === 'with_operator') return { message: null, handoff: true, offerHandoff: false };

  if (settings.handoff.enabled && WANTS_HUMAN.test(question)) {
    await escalate(svc, conv, 'Visitor asked for a person');
    return { message: null, handoff: true, offerHandoff: false };
  }

  const tenant = get(svc.db, 'SELECT name FROM tenants WHERE id = ?', conv.tenant_id)!;
  const answer = await answerQuestion({
    db: svc.db, tenantId: conv.tenant_id, businessName: tenant.name, settings, question, history,
    clearance: conv.clearance, providers: svc.providers, onToken: hooks.onToken, onReset: hooks.onReset,
  });
  if (answer.provider) recordUsage(svc.db, conv.tenant_id, 'chat', answer.provider, answer.model ?? '', answer.promptTokens, answer.completionTokens);
  const message = addMessage(svc.db, conv, 'assistant', answer.text, answer);
  return { message, handoff: false, offerHandoff: !answer.grounded && settings.handoff.enabled };
}

export async function escalate(svc: Services, conv: Row, reason: string): Promise<void> {
  const settings = getSettings(svc.db, conv.tenant_id);
  run(svc.db, `UPDATE conversations SET status = 'waiting_operator', updated_at = datetime('now') WHERE id = ?`, conv.id);
  const open = get(svc.db, `SELECT id FROM escalations WHERE conversation_id = ? AND status != 'resolved'`, conv.id);
  if (!open) {
    const escId = id();
    run(svc.db, 'INSERT INTO escalations (id, tenant_id, conversation_id, reason) VALUES (?,?,?,?)', escId, conv.tenant_id, conv.id, cleanText(reason, 200));
    addMessage(svc.db, conv, 'system', settings.handoff.message);
    audit(svc.db, conv.tenant_id, 'visitor', 'escalation.created', conv.id, { reason });
    await svc.automation.emit(conv.tenant_id, 'escalation.created', { escalationId: escId, conversationId: conv.id, channel: conv.channel, reason });
  }
}

export interface LeadInput {
  name?: unknown; email?: unknown; phone?: unknown; company?: unknown; message?: unknown;
}

export async function createLead(svc: Services, tenantId: string, source: string, input: LeadInput, conversationId?: string): Promise<Row> {
  const name = cleanText(input.name, 120);
  const email = cleanText(input.email, 320);
  const phone = cleanText(input.phone, 40);
  if (!name) throw new HttpError(400, 'Please tell us your name');
  if (!email && !phone) throw new HttpError(400, 'Please leave an email address or a phone number');
  if (email && !isEmail(email)) throw new HttpError(400, 'That email address does not look right');
  if (phone && !/^[+\d][\d\s().-]{5,}$/.test(phone)) throw new HttpError(400, 'That phone number does not look right');
  if (conversationId) {
    const dup = get(svc.db, 'SELECT * FROM leads WHERE tenant_id = ? AND conversation_id = ? AND (email = ? OR name = ?)', tenantId, conversationId, email || null, name);
    if (dup) return dup;
  }
  const leadId = id();
  run(svc.db, 'INSERT INTO leads (id, tenant_id, conversation_id, name, email, phone, company, message, source) VALUES (?,?,?,?,?,?,?,?,?)', leadId, tenantId, conversationId ?? null, name, email || null, phone || null, cleanText(input.company, 120) || null, cleanText(input.message, 1000) || null, source);
  audit(svc.db, tenantId, 'visitor', 'lead.created', leadId, { source });
  const settings = getSettings(svc.db, tenantId);
  await svc.automation.emit(tenantId, 'lead.created', { leadId, name, email, phone, company: cleanText(input.company, 120), message: cleanText(input.message, 1000), source, conversationId, createdAt: new Date().toISOString(), followupHours: settings.automation.followupHours });
  return get(svc.db, 'SELECT * FROM leads WHERE id = ?', leadId)!;
}

export function setFeedback(db: Db, conv: Row, messageId: string, value: number): boolean {
  if (![1, -1, 0].includes(value)) throw new HttpError(400, 'Feedback must be 1, -1 or 0');
  const msg = get(db, `SELECT id FROM messages WHERE id = ? AND conversation_id = ? AND role = 'assistant'`, messageId, conv.id);
  if (!msg) return false;
  run(db, 'UPDATE messages SET feedback = ? WHERE id = ?', value || null, messageId);
  return true;
}

/** Messages visible to the visitor. Internal fields (provider, tokens) are not exposed. */
export function publicMessages(db: Db, convId: string, after?: string): Row[] {
  const rows = all(db, `SELECT id, role, content, citations, grounded, feedback, created_at FROM messages WHERE conversation_id = ? ORDER BY created_at, rowid`, convId);
  const start = after ? rows.findIndex((r) => r.id === after) + 1 : 0;
  return rows.slice(start).map((r) => ({ ...r, citations: parseCitations(r.citations) }));
}

// --- operator actions ------------------------------------------------------------------------------

export function claimConversation(svc: Services, tenantId: string, convId: string, userId: string): Row {
  const conv = requireConversation(svc.db, tenantId, convId);
  run(svc.db, `UPDATE conversations SET status = 'with_operator', assigned_to = ?, updated_at = datetime('now') WHERE id = ?`, userId, conv.id);
  run(svc.db, `UPDATE escalations SET status = 'claimed', assigned_to = ? WHERE conversation_id = ? AND status = 'open'`, userId, conv.id);
  audit(svc.db, tenantId, userId, 'conversation.claimed', convId);
  return requireConversation(svc.db, tenantId, convId);
}

export async function operatorReply(svc: Services, tenantId: string, convId: string, userId: string, text: string): Promise<{ message: Row; delivered: boolean }> {
  const conv = requireConversation(svc.db, tenantId, convId);
  const content = cleanText(text, 2000);
  if (!content) throw new HttpError(400, 'Reply is empty');
  if (conv.status !== 'with_operator') claimConversation(svc, tenantId, convId, userId);
  const message = addMessage(svc.db, conv, 'operator', content);
  // Widget and Mini App visitors poll for replies; only Telegram needs an outbound push.
  const delivered = conv.channel === 'telegram' ? Boolean(svc.deliver && (await svc.deliver(conv, content).catch(() => false))) : true;
  return { message, delivered };
}

export function resolveConversation(svc: Services, tenantId: string, convId: string, userId: string, backToAi = false): void {
  const conv = requireConversation(svc.db, tenantId, convId);
  run(svc.db, `UPDATE conversations SET status = ?, updated_at = datetime('now') WHERE id = ?`, backToAi ? 'ai' : 'resolved', conv.id);
  run(svc.db, `UPDATE escalations SET status = 'resolved', resolved_at = datetime('now') WHERE conversation_id = ? AND status != 'resolved'`, conv.id);
  audit(svc.db, tenantId, userId, backToAi ? 'conversation.returned_to_ai' : 'conversation.resolved', convId);
}

export function requireConversation(db: Db, tenantId: string, convId: string): Row {
  const conv = get(db, 'SELECT * FROM conversations WHERE id = ? AND tenant_id = ?', convId, tenantId);
  if (!conv) throw new HttpError(404, 'Conversation not found');
  return conv;
}
