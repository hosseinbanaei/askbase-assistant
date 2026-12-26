import { join } from 'node:path';
import { all, get, openDb } from './db.ts';
import { config, flags } from './config.ts';
import { DEMO_ACCOUNTS, seedDemo } from './demo.ts';

const db = openDb(join(config.dataDir, 'askbase.db'));
if (get(db, 'SELECT 1 FROM tenants WHERE slug = ?', config.demoTenant)) {
  console.log(`Demo workspace "${config.demoTenant}" already exists. Delete ${config.dataDir}/askbase.db to start over.`);
  process.exit(0);
}
if (config.production && process.env.SEED_DEMO !== 'true') {
  console.error('Refusing to seed demo data in production. Set SEED_DEMO=true to override.');
  process.exit(1);
}

await seedDemo(db);
console.log(`Seeded ${all(db, 'SELECT id FROM documents').length} sample documents and ${all(db, 'SELECT id FROM conversations').length} conversations.`);
console.log(`\nDemo logins (password: ${flags.demoPassword})\n${DEMO_ACCOUNTS.map((a) => `  ${a.email}`).join('\n')}`);
