import { randomBytes } from 'node:crypto';

const env = process.env;
// A public demo: visitors sign in with shared accounts, the workspace is re-seeded periodically
// and nothing leaves the server, whatever keys happen to be configured.
const demo = env.DEMO_MODE === 'true';

export const config = {
  production: env.NODE_ENV === 'production',
  port: Number(env.PORT ?? 8790),
  publicUrl: (env.PUBLIC_URL ?? 'http://localhost:8790').replace(/\/$/, ''),
  dataDir: env.DATA_DIR ?? './data',
  demoTenant: env.DEMO_TENANT ?? 'fjordline',
  // An ephemeral secret is fine for development; production must set one.
  appSecret: env.APP_SECRET || (env.NODE_ENV === 'production' ? '' : randomBytes(32).toString('hex')),
  openai: {
    key: demo ? '' : (env.OPENAI_API_KEY ?? ''),
    baseUrl: (env.OPENAI_BASE_URL ?? 'https://api.openai.com/v1').replace(/\/$/, ''),
    chatModel: env.OPENAI_CHAT_MODEL ?? 'gpt-4o-mini',
    embedModel: env.OPENAI_EMBED_MODEL ?? 'text-embedding-3-small',
  },
  anthropic: { key: demo ? '' : (env.ANTHROPIC_API_KEY ?? ''), model: env.ANTHROPIC_MODEL ?? 'claude-sonnet-5-5' },
  telegram: {
    token: demo ? '' : (env.TELEGRAM_BOT_TOKEN ?? ''),
    webhookSecret: env.TELEGRAM_WEBHOOK_SECRET ?? '',
    mode: env.TELEGRAM_MODE ?? 'polling',
  },
  n8n: { url: demo ? '' : (env.N8N_WEBHOOK_URL ?? ''), secret: env.N8N_SHARED_SECRET ?? '' },
};

export function assertProductionConfig(): void {
  if (config.production && config.appSecret.length < 32) {
    throw new Error('APP_SECRET must be set to at least 32 characters in production');
  }
}

export const flags = {
  demoMode: demo,
  demoResetHours: Number(env.DEMO_RESET_HOURS) || 6,
  allowSignup: !demo && (process.env.ALLOW_SIGNUP ? process.env.ALLOW_SIGNUP === 'true' : process.env.NODE_ENV !== 'production'),
  // One-click login to the seeded demo workspace. Never enable on a deployment holding real data.
  publicDemoAdmin: demo || (process.env.PUBLIC_DEMO_ADMIN ? process.env.PUBLIC_DEMO_ADMIN === 'true' : process.env.NODE_ENV !== 'production'),
  demoPassword: process.env.DEMO_PASSWORD ?? 'askbase-demo',
  trustProxy: process.env.TRUST_PROXY === 'true',
};
