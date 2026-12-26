import { all, get, id, run, type Db, type Row } from '../db.ts';
import { audit } from '../audit.ts';
import { hmacHex, safeEqual } from '../security.ts';

export type EventName = 'lead.created' | 'escalation.created';

export interface AutomationConfig {
  /** n8n webhook URL; empty means no external system is connected. */
  url: string;
  secret: string;
  fetchImpl?: typeof fetch;
}

export const MAX_ATTEMPTS = 5;
const BACKOFF_MINUTES = [1, 5, 30, 120, 720];

const sqlTime = (d: Date) => d.toISOString().slice(0, 19).replace('T', ' ');

export function signPayload(secret: string, timestamp: string, body: string): string {
  return hmacHex(secret, `${timestamp}.${body}`);
}

/** Verify a signed request from n8n (callbacks) within a 5 minute window. */
export function verifySignature(secret: string, timestamp: string, body: string, signature: string, now = Date.now()): boolean {
  if (!secret || !timestamp || !signature) return false;
  if (Math.abs(now / 1000 - Number(timestamp)) > 300) return false;
  return safeEqual(signature, signPayload(secret, timestamp, body));
}

export class Automation {
  db: Db;
  cfg: AutomationConfig;
  constructor(db: Db, cfg: AutomationConfig) {
    this.db = db;
    this.cfg = cfg;
  }

  get connected(): boolean {
    return Boolean(this.cfg.url && this.cfg.secret);
  }

  /** Store an event, then try to deliver it right away. Never throws into the caller's request. */
  async emit(tenantId: string, event: EventName, payload: Record<string, unknown>): Promise<Row> {
    const rowId = id();
    run(this.db, `INSERT INTO outbox (id, tenant_id, event, payload, status, next_attempt_at) VALUES (?,?,?,?, 'pending', ?)`, rowId, tenantId, event, JSON.stringify(payload), sqlTime(new Date()));
    await this.attempt(rowId).catch(() => undefined);
    return get(this.db, 'SELECT * FROM outbox WHERE id = ?', rowId)!;
  }

  /** Deliver one outbox row: to n8n when connected, otherwise record it locally and say so. */
  async attempt(rowId: string, now = new Date()): Promise<void> {
    const row = get(this.db, 'SELECT * FROM outbox WHERE id = ?', rowId);
    if (!row || !['pending', 'failed'].includes(row.status)) return;
    if (!this.connected) return this.recordLocally(row);

    const body = JSON.stringify({ id: row.id, event: row.event, tenantId: row.tenant_id, createdAt: row.created_at, data: JSON.parse(row.payload) });
    const ts = String(Math.floor(now.getTime() / 1000));
    const attempts = row.attempts + 1;
    try {
      // A URL ending in / is a base: each event goes to its own webhook path of the bundled workflows.
      const target = this.cfg.url.endsWith('/') ? this.cfg.url + (row.event === 'lead.created' ? 'askbase-lead' : 'askbase-escalation') : this.cfg.url;
      const res = await (this.cfg.fetchImpl ?? fetch)(target, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-askbase-event': row.event, 'x-askbase-timestamp': ts, 'x-askbase-signature': signPayload(this.cfg.secret, ts, body) },
        body,
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) throw new Error(`n8n responded with HTTP ${res.status}`);
      run(this.db, `UPDATE outbox SET status='delivered', attempts=?, last_error=NULL, next_attempt_at=NULL, updated_at=datetime('now') WHERE id=?`, attempts, rowId);
    } catch (err) {
      this.markFailed(rowId, attempts, (err as Error).message, now);
    }
  }

  markFailed(rowId: string, attempts: number, error: string, now = new Date()): void {
    const row = get(this.db, 'SELECT tenant_id, event FROM outbox WHERE id = ?', rowId)!;
    const dead = attempts >= MAX_ATTEMPTS;
    const next = dead ? null : sqlTime(new Date(now.getTime() + (BACKOFF_MINUTES[attempts - 1] ?? 720) * 60_000));
    run(this.db, `UPDATE outbox SET status=?, attempts=?, last_error=?, next_attempt_at=?, updated_at=datetime('now') WHERE id=?`, dead ? 'dead' : 'failed', attempts, error.slice(0, 300), next, rowId);
    if (dead) audit(this.db, row.tenant_id, 'system', 'automation.dead', rowId, { event: row.event, error: error.slice(0, 200) });
  }

  /** Retry everything that is due. Called on a timer and from the admin console. */
  async processDue(now = new Date()): Promise<number> {
    const due = all(this.db, `SELECT id FROM outbox WHERE status IN ('pending','failed') AND next_attempt_at <= ? ORDER BY created_at LIMIT 50`, sqlTime(now));
    for (const r of due) await this.attempt(r.id, now);
    return due.length;
  }

  /** Admin action: put a failed or dead event back in the queue. */
  retry(tenantId: string, rowId: string): boolean {
    const row = get(this.db, 'SELECT status FROM outbox WHERE id = ? AND tenant_id = ?', rowId, tenantId);
    if (!row || !['failed', 'dead'].includes(row.status)) return false;
    run(this.db, `UPDATE outbox SET status='pending', attempts=0, next_attempt_at=?, updated_at=datetime('now') WHERE id=?`, sqlTime(new Date()), rowId);
    return true;
  }

  /** Callback from an n8n error workflow or success workflow. */
  applyCallback(rowId: string, status: 'failed' | 'delivered', detail: string): boolean {
    const row = get(this.db, 'SELECT * FROM outbox WHERE id = ?', rowId);
    if (!row) return false;
    if (status === 'delivered') run(this.db, `UPDATE outbox SET status='delivered', last_error=NULL, updated_at=datetime('now') WHERE id=?`, rowId);
    else this.markFailed(rowId, Math.max(row.attempts, 1), `n8n workflow failed: ${detail}`);
    audit(this.db, row.tenant_id, 'n8n', `automation.callback.${status}`, rowId, { detail: detail.slice(0, 200) });
    return true;
  }

  /** No external system: keep the data in local tables and mark the event as local only. */
  private recordLocally(row: Row): void {
    const data = JSON.parse(row.payload);
    const put = (kind: string, d: unknown) => run(this.db, 'INSERT INTO local_records (tenant_id, kind, data) VALUES (?,?,?)', row.tenant_id, kind, JSON.stringify(d));
    if (row.event === 'lead.created') {
      put('crm', { contact: data.name, email: data.email, company: data.company, note: 'Created in the local demo CRM, not in an external CRM' });
      put('sheet', { row: [data.createdAt, data.name, data.email, data.phone, data.source], note: 'Stored locally, not written to Google Sheets' });
      put('notification', { subject: `New lead: ${data.name}`, note: 'Shown in the admin console only, no email or chat message was sent' });
      put('followup', { leadId: data.leadId, dueInHours: data.followupHours, note: 'Reminder shown in the admin console' });
    } else if (row.event === 'escalation.created') {
      put('notification', { subject: `Escalation: ${data.reason}`, conversationId: data.conversationId, note: 'Shown in the admin console only' });
    }
    run(this.db, `UPDATE outbox SET status='recorded_local', attempts=attempts+1, next_attempt_at=NULL, updated_at=datetime('now') WHERE id=?`, row.id);
  }
}
