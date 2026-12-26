import { api, html, mount, $, $$, on, toast, ApiError, esc } from '/shared/ui.js';

const ROUTES = [
  { id: 'overview', label: 'Overview', group: 'Insight', load: () => import('/app/overview.js') },
  { id: 'ask', label: 'Ask', group: 'Insight', load: () => import('/app/ask.js') },
  { id: 'conversations', label: 'Conversations', group: 'Inbox', load: () => import('/app/conversations.js') },
  { id: 'escalations', label: 'Escalations', group: 'Inbox', badge: 'open_escalations', load: () => import('/app/escalations.js') },
  { id: 'leads', label: 'Leads', group: 'Inbox', load: () => import('/app/leads.js') },
  { id: 'knowledge', label: 'Knowledge', group: 'Configure', load: () => import('/app/knowledge.js') },
  { id: 'ai', label: 'AI configuration', group: 'Configure', admin: true, load: () => import('/app/ai.js') },
  { id: 'channels', label: 'Channels', group: 'Configure', load: () => import('/app/channels.js') },
  { id: 'integrations', label: 'Integrations', group: 'Configure', badge: 'failed_events', load: () => import('/app/integrations.js') },
  { id: 'team', label: 'Team', group: 'Workspace', admin: true, load: () => import('/app/team.js') },
  { id: 'audit', label: 'Audit log', group: 'Workspace', admin: true, load: () => import('/app/audit.js') },
];

const root = $('#root');
let session = null;
let badges = {};
let teardown = null;

async function boot() {
  try {
    session = await api('/api/admin/me');
  } catch (err) {
    if (!(err instanceof ApiError) || err.status !== 401) throw err;
    return renderLogin();
  }
  renderShell();
  window.addEventListener('hashchange', route);
  route();
  refreshBadges();
}

async function renderLogin() {
  const cfg = await api('/api/public/config').catch(() => ({}));
  mount(root, html`
    <div class="login">
      <section class="login-art"><a class="row" href="/" style="text-decoration:none"><img src="/shared/logo.svg" width="34" height="34" alt=""><b style="font-size:20px">Askbase</b></a>
        <div><h1>Answers your customers can check.</h1><p>Sign in to manage knowledge, conversations, leads and channels.</p></div>
        <p class="fine" style="margin:0">Prototype console · demo data is fictional</p></section>
      <section class="login-form"><form id="login" novalidate>
        <h2>Sign in</h2>
        <label class="field"><span>Email</span><input name="email" type="email" autocomplete="username" required></label>
        <label class="field"><span>Password</span><input name="password" type="password" autocomplete="current-password" required></label>
        <p class="err" id="err" role="alert"></p>
        <div class="row"><button class="btn primary" type="submit">Sign in</button>${cfg.demoAdmin && !cfg.demo ? html`<button class="btn" type="button" data-demo="owner">Open the demo workspace</button>` : ''}</div>
        ${cfg.demo ? html`<div class="hint" style="margin-top:18px"><b>Public demo.</b> Enter with one click:
          <div class="row" style="margin:8px 0">${cfg.demo.accounts.map((a) => html`<button class="btn small" type="button" data-demo="${a.role}">Enter as ${a.role}</button>`)}</div>
          Or sign in with ${cfg.demo.accounts.map((a) => a.email).join(', ')} and password <code>${cfg.demo.password}</code>. Data resets every ${cfg.demo.resetHours} hours; do not enter real personal data.</div>` : ''}
        <p class="fine muted" style="margin-top:18px">${cfg.signup ? html`New here? <a href="/onboarding.html">Create a workspace</a>.` : ''}</p>
      </form></section>
    </div>`);
  $('#login').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = Object.fromEntries(new FormData(e.target));
    try { await api('/api/login', { method: 'POST', body: f }); location.reload(); } catch (err) { $('#err').textContent = err.message; }
  });
  $$('[data-demo]').forEach((b) => b.addEventListener('click', async () => {
    try { await api('/api/demo/session', { method: 'POST', body: { role: b.dataset.demo } }); location.reload(); } catch (err) { $('#err').textContent = err.message; }
  }));
}

function renderShell() {
  const isAdmin = session.user.role !== 'operator';
  const groups = [...new Set(ROUTES.map((r) => r.group))];
  mount(root, html`
    <div class="shell">
      <aside class="side" id="side">
        <a class="brand" href="/"><img src="/shared/logo.svg" width="28" height="28" alt=""> Askbase</a>
        <div class="ws"><span class="muted" style="color:#9a9ca6">Workspace</span><b>${session.tenant.name}</b></div>
        ${groups.map((g) => html`<div class="grp">${g}</div>${ROUTES.filter((r) => r.group === g && (!r.admin || isAdmin)).map((r) => html`<a class="nav" href="#/${r.id}" data-nav="${r.id}">${r.label}<span class="badge" data-badge="${r.badge ?? ''}" hidden></span></a>`)}`)}
        <div class="me"><span>${session.user.name}<br><small style="color:#858a96">${session.user.role}</small></span><button id="logout" type="button">Sign out</button></div>
      </aside>
      <main class="content"><button class="btn small menu-btn" id="menu" type="button" aria-controls="side">☰ Menu</button><div id="view" tabindex="-1"></div></main>
    </div>`);
  $('#logout').addEventListener('click', async () => { await api('/api/logout', { method: 'POST' }); location.reload(); });
  $('#menu').addEventListener('click', () => $('#side').classList.toggle('open'));
}

export async function refreshBadges() {
  try {
    const o = await api('/api/admin/overview?days=7');
    badges = o.totals;
    $$('[data-badge]').forEach((b) => {
      const n = badges[b.dataset.badge];
      b.hidden = !n;
      b.textContent = n || '';
    });
  } catch { /* badges are decoration */ }
}

async function route() {
  const id = (location.hash.replace(/^#\//, '').split(/[/?]/)[0]) || 'overview';
  const r = ROUTES.find((x) => x.id === id) ?? ROUTES[0];
  $$('[data-nav]').forEach((a) => a.classList.toggle('on', a.dataset.nav === r.id));
  $('#side')?.classList.remove('open');
  const view = $('#view');
  teardown?.();
  teardown = null;
  mount(view, html`<p class="muted">Loading…</p>`);
  document.title = `${r.label} · Askbase`;
  try {
    const mod = await r.load();
    const fresh = view.cloneNode(false);
    view.replaceWith(fresh);
    const out = await mod.default(fresh, { session, isAdmin: session.user.role !== 'operator', refreshBadges, params: location.hash.split('/').slice(2) });
    if (typeof out === 'function') teardown = out;
    fresh.focus({ preventScroll: true });
  } catch (err) {
    if (err instanceof ApiError && err.status === 401) return location.reload();
    mount($('#view'), html`<div class="card"><b>Something went wrong</b><p class="muted">${err.message}</p></div>`);
  }
}

export const notify = (m, kind) => toast(m, kind);
void on; void esc;
boot();
