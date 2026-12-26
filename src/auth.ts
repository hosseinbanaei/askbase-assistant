import { get, id, run, type Db, type Row } from './db.ts';
import { config } from './config.ts';
import { HttpError, type Ctx } from './http.ts';
import { hashPassword, randomToken, sha256, verifyPassword } from './security.ts';

export type Role = 'owner' | 'admin' | 'operator';
const RANK: Record<Role, number> = { operator: 1, admin: 2, owner: 3 };

export interface Session {
  user: Row;
  tenantId: string;
  role: Role;
}

export const SESSION_COOKIE = 'ab_session';
const SESSION_DAYS = 7;

export function createSession(db: Db, userId: string): string {
  const token = randomToken(32);
  const expires = new Date(Date.now() + SESSION_DAYS * 86_400_000).toISOString().slice(0, 19).replace('T', ' ');
  run(db, 'INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?,?,?)', sha256(token), userId, expires);
  return token;
}

export function sessionCookie(token: string, maxAgeSeconds = SESSION_DAYS * 86_400): string {
  return `${SESSION_COOKIE}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAgeSeconds}${config.production ? '; Secure' : ''}`;
}

function cookieValue(header: string | undefined, name: string): string | null {
  for (const part of (header ?? '').split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return v.join('=');
  }
  return null;
}

export function readSession(db: Db, ctx: Ctx): Session | null {
  const token = cookieValue(ctx.req.headers.cookie, SESSION_COOKIE);
  if (!token) return null;
  const row = get(
    db,
    `SELECT u.id, u.tenant_id, u.email, u.name, u.role, u.active FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = ? AND s.expires_at > datetime('now')`,
    sha256(token),
  );
  if (!row || !row.active) return null;
  return { user: row, tenantId: row.tenant_id, role: row.role };
}

export function endSession(db: Db, ctx: Ctx): void {
  const token = cookieValue(ctx.req.headers.cookie, SESSION_COOKIE);
  if (token) run(db, 'DELETE FROM sessions WHERE token_hash = ?', sha256(token));
}

/**
 * Cookie-authenticated requests that change state must come from this site: a custom header (which
 * browsers will not send cross-site without a CORS preflight, and the admin API never allows one)
 * and, when present, a same-origin Origin header.
 */
export function assertSameSiteRequest(ctx: Ctx): void {
  if (['GET', 'HEAD', 'OPTIONS'].includes(ctx.req.method ?? 'GET')) return;
  if (ctx.req.headers['x-requested-with'] !== 'askbase') throw new HttpError(403, 'Missing request header');
  const origin = ctx.req.headers.origin;
  if (origin && (!URL.canParse(origin) || new URL(origin).host !== ctx.req.headers.host)) throw new HttpError(403, 'Cross-site request refused');
}

export function requireRole(db: Db, ctx: Ctx, min: Role): Session {
  const session = readSession(db, ctx);
  if (!session) throw new HttpError(401, 'Sign in required');
  assertSameSiteRequest(ctx);
  if (RANK[session.role] < RANK[min]) throw new HttpError(403, 'You do not have permission to do that');
  return session;
}

export async function login(db: Db, email: string, password: string): Promise<Row | null> {
  const user = get(db, 'SELECT * FROM users WHERE email = ? AND active = 1', email.toLowerCase());
  // Verify against a dummy hash for unknown users so timing does not reveal which emails exist.
  const ok = await verifyPassword(password, user?.password_hash ?? 'scrypt$AAAAAAAAAAAAAAAAAAAAAA==$' + 'A'.repeat(86) + '==');
  return user && ok ? user : null;
}

export async function addUser(db: Db, tenantId: string, input: { email: string; name: string; role: Role; password?: string }): Promise<{ user: Row; password: string }> {
  if (get(db, 'SELECT 1 FROM users WHERE email = ?', input.email.toLowerCase())) throw new HttpError(409, 'An account with that email already exists');
  const password = input.password ?? randomToken(12);
  const userId = id();
  run(db, 'INSERT INTO users (id, tenant_id, email, name, password_hash, role) VALUES (?,?,?,?,?,?)', userId, tenantId, input.email.toLowerCase(), input.name, await hashPassword(password), input.role);
  return { user: get(db, 'SELECT id, email, name, role, active FROM users WHERE id = ?', userId)!, password };
}
