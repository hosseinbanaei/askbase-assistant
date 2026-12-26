// Tiny UI toolkit shared by the admin app, the marketing site and the Mini App. No framework, no build step.

const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ESC[c]);

class Safe { constructor(s) { this.s = s; } toString() { return this.s; } }
export const raw = (s) => new Safe(s);
/** Tagged template: interpolated values are HTML-escaped unless wrapped with raw() or produced by html``. */
export function html(strings, ...values) {
  let out = strings[0];
  values.forEach((v, i) => {
    const part = Array.isArray(v) ? v.map((x) => (x instanceof Safe ? x.s : esc(x))).join('') : v instanceof Safe ? v.s : esc(v);
    out += part + strings[i + 1];
  });
  return new Safe(out);
}
export const mount = (el, safe) => { el.innerHTML = String(safe); return el; };
export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

/** Delegated event handling: on(root, 'click', '[data-act]', (el, ev) => ...) */
export function on(root, type, selector, fn) {
  root.addEventListener(type, (ev) => {
    const el = ev.target.closest(selector);
    if (el && root.contains(el)) fn(el, ev);
  });
}

export class ApiError extends Error { constructor(status, message) { super(message); this.status = status; } }

export async function api(path, { method = 'GET', body, raw: rawBody, headers = {}, token } = {}) {
  const h = { 'x-requested-with': 'askbase', ...headers };
  if (token) h.authorization = `Bearer ${token}`;
  let payload;
  if (rawBody !== undefined) payload = rawBody;
  else if (body !== undefined) { h['content-type'] = 'application/json'; payload = JSON.stringify(body); }
  const res = await fetch(path, { method, headers: h, body: payload, credentials: 'same-origin' });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { /* non-JSON */ }
  if (!res.ok) throw new ApiError(res.status, data?.error || `Request failed (${res.status})`);
  return data;
}

/** POST and read a text/event-stream response, calling handlers[event](data) for each event. */
export async function streamPost(path, body, handlers, { token } = {}) {
  const headers = { 'content-type': 'application/json', accept: 'text/event-stream', 'x-requested-with': 'askbase' };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(path, { method: 'POST', headers, body: JSON.stringify(body), credentials: 'same-origin' });
  if (!res.ok || !res.body) {
    const data = await res.json().catch(() => ({}));
    throw new ApiError(res.status, data.error || `Request failed (${res.status})`);
  }
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf('\n\n')) >= 0) {
      const block = buf.slice(0, i);
      buf = buf.slice(i + 2);
      const ev = /^event: (.+)$/m.exec(block)?.[1];
      const data = /^data: (.+)$/m.exec(block)?.[1];
      if (ev && handlers[ev]) handlers[ev](data ? JSON.parse(data) : {});
    }
  }
}

export function toast(message, kind = 'ok') {
  let host = $('#toasts');
  if (!host) { host = document.createElement('div'); host.id = 'toasts'; host.setAttribute('role', 'status'); host.setAttribute('aria-live', 'polite'); document.body.append(host); }
  const t = document.createElement('div');
  t.className = `toast ${kind}`;
  t.textContent = message;
  host.append(t);
  setTimeout(() => t.remove(), 4200);
}

const sqlDate = (s) => new Date(String(s).replace(' ', 'T') + 'Z');
export const fmtDate = (s) => (s ? sqlDate(s).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : '');
export function ago(s) {
  const sec = Math.max(0, (Date.now() - sqlDate(s).getTime()) / 1000);
  if (sec < 60) return 'just now';
  if (sec < 3600) return `${Math.floor(sec / 60)} min ago`;
  if (sec < 86400) return `${Math.floor(sec / 3600)} h ago`;
  return `${Math.floor(sec / 86400)} d ago`;
}
export const fmtBytes = (n) => (n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(1)} MB`);
export const fmtNum = (n) => new Intl.NumberFormat().format(n ?? 0);

/** Render answer text: escape everything, then turn [n] markers into source chips. */
export function answerHtml(text, citations = []) {
  const ok = new Set(citations.map((c) => c.n));
  return raw(esc(text).replace(/\[(\d{1,3})\]/g, (m, d) => (ok.has(Number(d)) ? `<button type="button" class="cite" data-cite="${d}" aria-label="Source ${d}">${d}</button>` : '')));
}
export function sourcesHtml(citations = []) {
  if (!citations.length) return raw('');
  return html`<div class="sources">${citations.map((c) => html`
    <div class="source" data-source="${c.n}"><span class="cite">${c.n}</span>
      <div><b>${c.title}</b><div class="where">${[c.heading ? c.heading.split(' > ').slice(1).join(' > ') || c.heading : '', c.page ? `page ${c.page}` : ''].filter(Boolean).join(' · ')}</div><q>${c.snippet}</q></div></div>`)}</div>`;
}
/** Clicking a [n] chip highlights its source card. */
export function wireCites(root) {
  on(root, 'click', '[data-cite]', (el) => {
    const box = el.closest('.msg-body') || root;
    box.querySelectorAll('.source').forEach((s) => s.classList.toggle('hot', s.dataset.source === el.dataset.cite));
    box.querySelector(`.source[data-source="${el.dataset.cite}"]`)?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  });
}
