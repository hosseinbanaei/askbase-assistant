import { get, run, type Db } from './db.ts';
import { cleanText } from './security.ts';
import { HttpError } from './http.ts';

export interface TenantSettings {
  brand: { title: string; color: string; welcome: string; position: 'right' | 'left'; launcherLabel: string; suggestions: string[]; theme: 'light' | 'dark' };
  ai: {
    providers: string[];
    embeddings: 'local' | 'openai';
    persona: string;
    temperature: number;
    topK: number;
    maxContextTokens: number;
    historyTurns: number;
    minCoverage: number;
  };
  channels: {
    widget: { enabled: boolean; allowedOrigins: string[] };
    telegram: { enabled: boolean; welcome: string };
    miniapp: { enabled: boolean };
  };
  handoff: { enabled: boolean; offerLeadCapture: boolean; message: string };
  automation: { followupHours: number };
}

export const DEFAULT_SETTINGS: TenantSettings = {
  brand: {
    title: 'Ask us anything',
    color: '#ff6b3d',
    welcome: 'Hi! I answer from our knowledge base and show where each answer comes from. What can I help with?',
    position: 'right',
    launcherLabel: 'Ask',
    suggestions: [],
    theme: 'light',
  },
  ai: {
    providers: ['demo'],
    embeddings: 'local',
    persona: 'You are a concise, friendly support assistant for this business.',
    temperature: 0.2,
    topK: 5,
    maxContextTokens: 2500,
    historyTurns: 6,
    minCoverage: 0.5,
  },
  channels: {
    widget: { enabled: true, allowedOrigins: [] },
    telegram: { enabled: true, welcome: 'Hello! Ask me anything about our products and policies.' },
    miniapp: { enabled: true },
  },
  handoff: { enabled: true, offerLeadCapture: true, message: 'A team member will pick this up as soon as they are available.' },
  automation: { followupHours: 24 },
};

export const KNOWN_PROVIDERS = ['openai', 'anthropic', 'demo'];

function merge<T>(base: T, patch: unknown): T {
  if (Array.isArray(base) || typeof base !== 'object' || base === null) return (patch === undefined ? base : patch) as T;
  const out: Record<string, unknown> = { ...(base as Record<string, unknown>) };
  if (typeof patch === 'object' && patch !== null) {
    for (const key of Object.keys(base as object)) {
      if (key in patch) out[key] = merge((base as Record<string, unknown>)[key], (patch as Record<string, unknown>)[key]);
    }
  }
  return out as T;
}

export function getSettings(db: Db, tenantId: string): TenantSettings {
  const row = get(db, 'SELECT settings FROM tenants WHERE id = ?', tenantId);
  return merge(DEFAULT_SETTINGS, row ? JSON.parse(row.settings) : {});
}

const num = (v: unknown, min: number, max: number, name: string): number => {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < min || v > max) throw new HttpError(400, `${name} must be a number between ${min} and ${max}`);
  return v;
};

/** Validate a partial settings update against the schema above; unknown keys are ignored. */
export function updateSettings(db: Db, tenantId: string, patch: unknown): TenantSettings {
  const next = merge(getSettings(db, tenantId), patch);
  next.brand.title = cleanText(next.brand.title, 80) || DEFAULT_SETTINGS.brand.title;
  next.brand.welcome = cleanText(next.brand.welcome, 400);
  next.brand.launcherLabel = cleanText(next.brand.launcherLabel, 20) || 'Ask';
  if (!/^#[0-9a-f]{6}$/i.test(next.brand.color)) throw new HttpError(400, 'brand.color must be a hex color like #ff6b3d');
  if (!['left', 'right'].includes(next.brand.position)) throw new HttpError(400, 'brand.position must be left or right');
  if (!['light', 'dark'].includes(next.brand.theme)) throw new HttpError(400, 'brand.theme must be light or dark');
  next.brand.suggestions = (Array.isArray(next.brand.suggestions) ? next.brand.suggestions : []).map((s) => cleanText(s, 120)).filter(Boolean).slice(0, 4);
  if (!Array.isArray(next.ai.providers) || !next.ai.providers.length || next.ai.providers.some((p) => !KNOWN_PROVIDERS.includes(p))) {
    throw new HttpError(400, `ai.providers must be a non-empty list of: ${KNOWN_PROVIDERS.join(', ')}`);
  }
  if (!['local', 'openai'].includes(next.ai.embeddings)) throw new HttpError(400, 'ai.embeddings must be local or openai');
  next.ai.persona = cleanText(next.ai.persona, 600);
  next.ai.temperature = num(next.ai.temperature, 0, 1, 'ai.temperature');
  next.ai.topK = Math.round(num(next.ai.topK, 1, 10, 'ai.topK'));
  next.ai.maxContextTokens = Math.round(num(next.ai.maxContextTokens, 500, 8000, 'ai.maxContextTokens'));
  next.ai.historyTurns = Math.round(num(next.ai.historyTurns, 0, 20, 'ai.historyTurns'));
  next.ai.minCoverage = num(next.ai.minCoverage, 0.2, 1, 'ai.minCoverage');
  next.channels.widget.allowedOrigins = (Array.isArray(next.channels.widget.allowedOrigins) ? next.channels.widget.allowedOrigins : [])
    .map((o) => cleanText(o, 200))
    .filter((o) => /^https?:\/\/[^/\s;,'"]+$/.test(o))
    .slice(0, 20);
  next.channels.telegram.welcome = cleanText(next.channels.telegram.welcome, 400);
  next.handoff.message = cleanText(next.handoff.message, 300);
  next.automation.followupHours = Math.round(num(next.automation.followupHours, 1, 720, 'automation.followupHours'));
  for (const flag of [next.channels.widget.enabled, next.channels.telegram.enabled, next.channels.miniapp.enabled, next.handoff.enabled, next.handoff.offerLeadCapture]) {
    if (typeof flag !== 'boolean') throw new HttpError(400, 'Channel and handoff switches must be booleans');
  }
  run(db, 'UPDATE tenants SET settings = ? WHERE id = ?', JSON.stringify(next), tenantId);
  return next;
}
