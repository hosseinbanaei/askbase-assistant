import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { get, id, run, type Db, type Row } from './db.ts';
import { recordUsage } from './audit.ts';
import { ingestDocument, type Access } from './rag/store.ts';
import { hashPassword, randomToken } from './security.ts';
import { updateSettings } from './settings.ts';
import { HttpError } from './http.ts';

export async function createTenant(db: Db, input: { slug: string; name: string; ownerEmail: string; ownerName: string; password: string }): Promise<{ tenant: Row; user: Row }> {
  if (!/^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$/.test(input.slug)) throw new HttpError(400, 'Workspace address must be 3-40 characters: lowercase letters, digits and dashes');
  if (input.password.length < 10) throw new HttpError(400, 'Password must be at least 10 characters');
  if (get(db, 'SELECT 1 FROM tenants WHERE slug = ?', input.slug)) throw new HttpError(409, 'That workspace address is taken');
  if (get(db, 'SELECT 1 FROM users WHERE email = ?', input.ownerEmail.toLowerCase())) throw new HttpError(409, 'An account with that email already exists');
  const tenantId = id();
  const userId = id();
  run(db, 'INSERT INTO tenants (id, slug, name, site_key) VALUES (?,?,?,?)', tenantId, input.slug, input.name, `pk_${randomToken(18)}`);
  run(db, 'INSERT INTO users (id, tenant_id, email, name, password_hash, role) VALUES (?,?,?,?,?,?)', userId, tenantId, input.ownerEmail.toLowerCase(), input.ownerName, await hashPassword(input.password), 'owner');
  return { tenant: get(db, 'SELECT * FROM tenants WHERE id = ?', tenantId)!, user: get(db, 'SELECT id, email, name, role, tenant_id FROM users WHERE id = ?', userId)! };
}

const kbDir = join(fileURLToPath(import.meta.url), '..', '..', 'sample-kb');

/** Index the bundled Fjordline sample documents into a tenant. */
export async function loadSampleKnowledge(db: Db, tenantId: string, actor = 'system'): Promise<number> {
  const manifest = JSON.parse(readFileSync(join(kbDir, 'manifest.json'), 'utf8')) as Record<string, { title: string; access: Access }>;
  let n = 0;
  for (const [filename, meta] of Object.entries(manifest)) {
    await ingestDocument(db, { tenantId, filename, data: readFileSync(join(kbDir, filename)), title: meta.title, access: meta.access, actor }, { onUsage: (k, p, m, t) => recordUsage(db, tenantId, k, p, m, t) });
    n++;
  }
  return n;
}

export function applyDemoBranding(db: Db, tenantId: string): void {
  updateSettings(db, tenantId, {
    brand: {
      title: 'Fjordline assistant',
      color: '#ff6b3d',
      welcome: 'Hei! I can answer questions about orders, returns, warranty and gear. Every answer shows its source.',
      launcherLabel: 'Ask Fjordline',
      suggestions: ['What is your return window?', 'How much is express shipping?', 'Which tent is best for winter?', 'How do I wash a waterproof jacket?'],
    },
    ai: { persona: 'You are the friendly support assistant of Fjordline Outdoor, a Norwegian outdoor gear shop. Keep answers short and practical.' },
  });
}
