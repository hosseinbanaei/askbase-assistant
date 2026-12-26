import { join } from 'node:path';
import { assertProductionConfig, config, flags } from './config.ts';
import { resetDemoIfStale } from './demo.ts';
import { openDb } from './db.ts';
import { buildApp } from './app.ts';

assertProductionConfig();
const db = openDb(join(config.dataDir, 'askbase.db'));
const { server, stop } = buildApp({ db, streamDelayMs: 12, startBackground: true });

if (flags.demoMode) {
  const reset = () => resetDemoIfStale(db).catch((err) => console.error('demo reset failed:', (err as Error).message));
  // Before listening, so no visitor sees an empty workspace.
  await reset();
  setInterval(reset, 10 * 60_000).unref();
}

server.listen(config.port, () => {
  console.log(`Askbase listening on ${config.publicUrl} (port ${config.port})`);
  if (!process.env.APP_SECRET) console.warn('APP_SECRET is not set: sessions and widget tokens are invalidated on every restart.');
});

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => {
    stop();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  });
}
