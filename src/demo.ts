import { all, get, run, tx, type Db } from './db.ts';
import { config, flags } from './config.ts';
import { addUser } from './auth.ts';
import { createTenant, applyDemoBranding, loadSampleKnowledge } from './tenants.ts';
import { defaultProviders } from './llm/chain.ts';
import { Automation } from './automation/outbox.ts';
import { handleUserMessage, startConversation, createLead, escalate, setFeedback, type Services } from './chat/service.ts';
import { updateSettings } from './settings.ts';
import { verifyPassword } from './security.ts';
import { touchIndex } from './rag/store.ts';

export const DEMO_ACCOUNTS = [
  { role: 'owner', email: 'owner@fjordline.example', name: 'Ingrid Solberg' },
  { role: 'admin', email: 'admin@fjordline.example', name: 'Sofie Haugen' },
  { role: 'operator', email: 'operator@fjordline.example', name: 'Magnus Berg' },
] as const;

export async function seedDemo(db: Db): Promise<void> {
  const [owner, admin, operator] = DEMO_ACCOUNTS;
  const { tenant } = await createTenant(db, { slug: config.demoTenant, name: 'Fjordline Outdoor', ownerEmail: owner.email, ownerName: owner.name, password: flags.demoPassword });
  await addUser(db, tenant.id, { email: operator.email, name: operator.name, role: operator.role, password: flags.demoPassword });
  await addUser(db, tenant.id, { email: admin.email, name: admin.name, role: admin.role, password: flags.demoPassword });
  applyDemoBranding(db, tenant.id);
  updateSettings(db, tenant.id, { channels: { widget: { allowedOrigins: [] } } });
  await loadSampleKnowledge(db, tenant.id);

  // A believable week of history so the dashboard is not empty. It goes through the real pipeline.
  const svc: Services = { db, providers: defaultProviders(), automation: new Automation(db, { url: '', secret: '' }) };
  const questions: [string, string][] = [
    ['widget', 'What is your return window?'], ['widget', 'How much does express shipping cost?'], ['telegram', 'How long is the warranty on tents?'],
    ['widget', 'Can I return a personalised sleeping bag?'], ['miniapp', 'Which tent is best for winter?'], ['widget', 'How do I wash a waterproof jacket?'],
    ['telegram', 'Do you ship to Canada?'], ['widget', 'Do you sell kayaks?'], ['widget', 'What are the store opening hours?'],
    ['miniapp', 'How heavy is the Fjord 2 tent?'], ['widget', 'Do you have a loyalty program?'], ['telegram', 'How long do refunds take?'],
    ['widget', 'Do you offer student discounts?'], ['widget', 'What chest size is a medium jacket?'], ['widget', 'Do you have a loyalty program?'],
  ];
  let n = 0;
  for (const [channel, q] of questions) {
    const conv = startConversation(svc, { tenantId: tenant.id, channel: channel as 'widget', visitor: { demo: true } });
    const turn = await handleUserMessage(svc, conv, q);
    if (turn.message && n++ % 3 === 0) setFeedback(db, conv, turn.message.id, n % 2 ? 1 : -1);
    const age = `-${Math.floor(n / 2.5)} days`;
    run(db, `UPDATE conversations SET created_at = datetime('now', ?), updated_at = datetime('now', ?) WHERE id = ?`, age, age, conv.id);
    run(db, `UPDATE messages SET created_at = datetime('now', ?) WHERE conversation_id = ?`, age, conv.id);
    if (q.includes('loyalty') && n % 2) {
      await escalate(svc, conv, 'Question not covered by the knowledge base');
    }
    if (q.includes('kayaks')) await createLead(svc, tenant.id, channel, { name: 'Lars Eriksen', email: 'lars.eriksen@example.com', message: 'Interested in kayak accessories' }, conv.id);
    if (q.includes('Canada')) await createLead(svc, tenant.id, channel, { name: 'Emily Carter', email: 'emily.carter@example.com', company: 'Trailhead Tours' }, conv.id);
  }
  run(db, `UPDATE leads SET status = 'contacted' WHERE name = 'Lars Eriksen'`);
}

function removeDemo(db: Db, tenantId: string): void {
  tx(db, () => {
    // Tables without a cascading foreign key to tenants.
    for (const table of ['chunks_fts', 'usage_events', 'audit_log', 'outbox', 'local_records', 'telegram_links']) {
      run(db, `DELETE FROM ${table} WHERE tenant_id = ?`, tenantId);
    }
    run(db, 'DELETE FROM tenants WHERE id = ?', tenantId);
  });
  touchIndex(tenantId);
}

let resetting = false;

/** Re-seed the demo workspace when it is missing, older than the reset interval or has another password. */
export async function resetDemoIfStale(db: Db): Promise<boolean> {
  if (resetting) return false;
  resetting = true;
  try {
    const tenant = get(db, `SELECT id, created_at <= datetime('now', ?) stale FROM tenants WHERE slug = ?`, `-${flags.demoResetHours} hours`, config.demoTenant);
    if (tenant) {
      const owner = get(db, `SELECT password_hash FROM users WHERE tenant_id = ? AND role = 'owner'`, tenant.id);
      if (!tenant.stale && owner && (await verifyPassword(flags.demoPassword, owner.password_hash))) return false;
      removeDemo(db, tenant.id);
    }
    try {
      await seedDemo(db);
    } catch (err) {
      // A half-seeded workspace would otherwise survive until the next interval.
      for (const t of all(db, 'SELECT id FROM tenants WHERE slug = ?', config.demoTenant)) removeDemo(db, t.id);
      throw err;
    }
    return true;
  } finally {
    resetting = false;
  }
}
