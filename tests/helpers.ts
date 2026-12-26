import { openDb, type Db } from '../src/db.ts';
import { Automation } from '../src/automation/outbox.ts';
import { defaultProviders } from '../src/llm/chain.ts';
import { createTenant, loadSampleKnowledge, applyDemoBranding } from '../src/tenants.ts';
import type { Services } from '../src/chat/service.ts';

export interface World {
  db: Db;
  svc: Services;
  tenantId: string;
}

export async function makeWorld(slug = 'fjordline', opts: { sample?: boolean; n8nUrl?: string; fetchImpl?: typeof fetch } = {}): Promise<World> {
  const db = openDb(':memory:');
  const { tenant } = await createTenant(db, { slug, name: 'Fjordline Outdoor', ownerEmail: `owner@${slug}.example`, ownerName: 'Owner', password: 'correct-horse-battery' });
  if (opts.sample !== false) {
    await loadSampleKnowledge(db, tenant.id);
    applyDemoBranding(db, tenant.id);
  }
  const automation = new Automation(db, { url: opts.n8nUrl ?? '', secret: opts.n8nUrl ? 'test-secret' : '', fetchImpl: opts.fetchImpl });
  return { db, svc: { db, providers: defaultProviders(), automation }, tenantId: tenant.id };
}
