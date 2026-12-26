import { all, run, type Db } from './db.ts';
import { flags } from './config.ts';

/** Append an audit entry. Meta must never contain secrets or message content. */
export function audit(db: Db, tenantId: string | null, actor: string, action: string, target?: string, meta: Record<string, unknown> = {}, ip?: string): void {
  // Every demo visitor can read the audit log, so it must not identify other visitors.
  const who = flags.demoMode && action === 'login.failed' ? 'unknown' : actor;
  run(db, 'INSERT INTO audit_log (tenant_id, actor, action, target, meta, ip) VALUES (?,?,?,?,?,?)', tenantId, who, action, target ?? null, JSON.stringify(meta), flags.demoMode ? null : (ip ?? null));
}

export const listAudit = (db: Db, tenantId: string, limit = 100) =>
  all(db, 'SELECT id, actor, action, target, meta, ip, created_at FROM audit_log WHERE tenant_id = ? ORDER BY id DESC LIMIT ?', tenantId, limit).map((r) => ({ ...r, meta: JSON.parse(r.meta) }));

export function recordUsage(db: Db, tenantId: string, kind: 'chat' | 'embed', provider: string, model: string, promptTokens: number, completionTokens = 0): void {
  run(db, 'INSERT INTO usage_events (tenant_id, kind, provider, model, prompt_tokens, completion_tokens) VALUES (?,?,?,?,?,?)', tenantId, kind, provider, model, promptTokens, completionTokens);
}
