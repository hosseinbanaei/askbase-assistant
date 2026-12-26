// Imported first by API tests: config.ts reads the environment once, at import time.
process.env.APP_SECRET = 'test-secret-test-secret-test-secret-0123456789';
process.env.N8N_WEBHOOK_URL = 'http://n8n.test/webhook/askbase';
process.env.N8N_SHARED_SECRET = 'n8n-shared-secret';
process.env.TELEGRAM_BOT_TOKEN = '123456:TEST-TOKEN';
process.env.TELEGRAM_WEBHOOK_SECRET = 'hook-secret';
process.env.PUBLIC_DEMO_ADMIN = 'true';
process.env.ALLOW_SIGNUP = 'true';
