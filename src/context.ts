import type { Db } from './db.ts';
import type { Services } from './chat/service.ts';
import { RateLimiter } from './security.ts';
import type { TelegramBot } from './channels/telegram.ts';

export interface App {
  db: Db;
  svc: Services;
  telegram: TelegramBot | null;
  limits: {
    login: RateLimiter;
    signup: RateLimiter;
    demo: RateLimiter;
    conversation: RateLimiter;
    message: RateLimiter;
    messageIp: RateLimiter;
    lead: RateLimiter;
    admin: RateLimiter;
    callback: RateLimiter;
  };
}

export function makeLimits(scale = 1): App['limits'] {
  const m = 60_000;
  return {
    login: new RateLimiter(10 * scale, 15 * m),
    signup: new RateLimiter(5 * scale, 60 * m),
    demo: new RateLimiter(60 * scale, 60 * m),
    conversation: new RateLimiter(20 * scale, 60 * m),
    message: new RateLimiter(20 * scale, m),
    messageIp: new RateLimiter(120 * scale, m),
    lead: new RateLimiter(5 * scale, 60 * m),
    admin: new RateLimiter(300 * scale, m),
    callback: new RateLimiter(120 * scale, m),
  };
}
