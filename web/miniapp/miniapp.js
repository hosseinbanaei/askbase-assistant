import { $, $$, api, streamPost, html, mount, esc, on, answerHtml, sourcesHtml, wireCites, ApiError } from '/shared/ui.js';

const inTelegram = /tgWebAppData|tgWebAppVersion/.test(location.hash + location.search) || /Telegram/i.test(navigator.userAgent);
let tg = null;
let token = null;
let cfg;
const log = $('#log');
wireCites(log);

async function loadTelegram() {
  if (!inTelegram) return;
  await new Promise((resolve) => {
    const s = document.createElement('script');
    s.src = 'https://telegram.org/js/telegram-web-app.js';
    s.onload = resolve;
    s.onerror = resolve;
    document.head.append(s);
  });
  tg = window.Telegram?.WebApp ?? null;
  if (tg) { tg.ready(); tg.expand(); }
}

function note(msg) { const n = $('#notice'); n.textContent = msg; n.hidden = !msg; }

function bubble(role, content, opts = {}) {
  const wrap = document.createElement('div');
  wrap.className = `msg ${role === 'user' ? 'user' : ''}`;
  const body = document.createElement('div');
  body.className = 'msg-body';
  const b = document.createElement('div');
  b.className = `bubble ${role}${opts.unsure ? ' unsure' : ''}`;
  if (opts.citations) b.innerHTML = String(answerHtml(content, opts.citations));
  else b.textContent = content;
  body.append(b);
  if (opts.citations?.length) body.insertAdjacentHTML('beforeend', String(sourcesHtml(opts.citations)));
  wrap.append(body);
  if (opts.id) wrap.insertAdjacentHTML('beforeend', `<div class="tools" data-id="${esc(opts.id)}"><button data-fb="1" aria-label="Helpful">👍</button><button data-fb="-1" aria-label="Not helpful">👎</button></div>`);
  log.append(wrap);
  log.scrollTop = log.scrollHeight;
  return { wrap, b };
}

async function connect() {
  let initData = tg?.initData;
  if (!initData) {
    // Outside Telegram: local preview with a throwaway identity, only offered by non-production servers.
    const dev = await fetch('/api/dev/telegram-initdata');
    if (!dev.ok) throw new Error('Open this app from the Telegram bot menu.');
    initData = (await dev.json()).initData;
  }
  const r = await api('/api/miniapp/auth', { method: 'POST', body: { initData } });
  token = r.token;
  $('#preview').hidden = !r.preview;
  if (r.preview) note('Local preview: you are not inside Telegram, so a throwaway test identity is used.');
  return r;
}

async function boot() {
  await loadTelegram();
  const auth = await connect();
  cfg = await api('/api/miniapp/bootstrap', { token });
  $('#name').textContent = cfg.name;
  $('#hello').textContent = `Hello, ${auth.user.name}${cfg.staff ? ' · staff access' : ''}`;
  document.documentElement.style.setProperty('--ember', tg ? 'var(--tg-theme-button-color, #ff6b3d)' : '#ff6b3d');
  bubble('assistant', cfg.brand.welcome);
  if (cfg.brand.suggestions.length) {
    const s = document.createElement('div');
    s.className = 'suggest';
    s.innerHTML = cfg.brand.suggestions.map((q) => `<button type="button">${esc(q)}</button>`).join('');
    log.append(s);
  }
  mount($('#kbdocs'), html`${cfg.documents.map((d) => html`<button type="button" data-kb="${d.title}">${d.title}</button>`)}`);
  $('#human').hidden = !cfg.handoff;
  const prior = await api('/api/miniapp/messages', { token });
  for (const m of prior.messages) {
    if (m.role === 'user') bubble('user', m.content);
    else if (m.role === 'assistant') bubble('assistant', m.content, { citations: m.citations, unsure: !m.grounded, id: m.id });
    else bubble(m.role, m.content);
  }
}

let busy = false;
async function ask(question) {
  if (busy || !question.trim()) return;
  busy = true;
  log.querySelectorAll('.suggest').forEach((n) => n.remove());
  bubble('user', question);
  $('#text').value = '';
  const pending = bubble('assistant', '…');
  let streamed = '';
  try {
    await streamPost('/api/miniapp/messages', { text: question }, {
      token: (d) => { streamed += d.t; pending.b.textContent = streamed; log.scrollTop = log.scrollHeight; },
      reset: () => { streamed = ''; pending.b.textContent = '…'; },
      final: (d) => {
        pending.wrap.remove();
        if (d.message) bubble('assistant', d.message.content, { citations: d.message.citations, unsure: !d.message.grounded, id: d.message.id });
        if (d.handoff) bubble('system', 'A team member has been notified and will reply here.');
        else if (d.offerHandoff && cfg.handoff) bubble('system', 'Not covered by our documents. Open the Contact tab to reach a person.');
        tg?.HapticFeedback?.impactOccurred('light');
      },
      error: (d) => { pending.wrap.remove(); bubble('system', d.error); },
    }, { token });
  } catch (err) { pending.wrap.remove(); bubble('system', err.message); }
  busy = false;
}

on(document, 'click', '.suggest button', (b) => ask(b.textContent));
on(document, 'click', '[data-fb]', async (b) => {
  const box = b.closest('.tools');
  $$('button', box).forEach((x) => x.classList.toggle('on', x === b));
  await api('/api/miniapp/feedback', { method: 'POST', token, body: { messageId: box.dataset.id, value: Number(b.dataset.fb) } }).catch(() => undefined);
});
$('#composer').addEventListener('submit', (e) => { e.preventDefault(); ask($('#text').value); });

on(document, 'click', '.tabs button', (b) => {
  $$('.tabs button').forEach((x) => x.classList.toggle('on', x === b));
  $$('.view').forEach((v) => v.classList.toggle('on', v.id === `v-${b.dataset.v}`));
});

async function kbSearch(q) {
  const r = await api(`/api/miniapp/knowledge?q=${encodeURIComponent(q)}`, { token });
  mount($('#kbres'), r.results.length ? html`${r.results.map((x) => html`<div class="result"><b>${x.title}</b><div class="where">${[x.heading?.split(' > ').slice(1).join(' > '), x.page ? `page ${x.page}` : ''].filter(Boolean).join(' · ')}</div>${x.snippet}</div>`)}` : html`<p class="muted">Nothing found. Try the Ask tab, or contact the team.</p>`);
}
$('#kbform').addEventListener('submit', (e) => { e.preventDefault(); kbSearch($('#kbq').value); });
on(document, 'click', '[data-kb]', (b) => { $('#kbq').value = b.dataset.kb; kbSearch(b.dataset.kb); });

$('#lead').addEventListener('submit', async (e) => {
  e.preventDefault();
  const msg = $('#leadMsg');
  msg.textContent = '';
  try {
    await api('/api/miniapp/lead', { method: 'POST', token, body: Object.fromEntries(new FormData(e.target)) });
    e.target.reset();
    msg.style.color = 'var(--tide)';
    msg.textContent = 'Thank you! We will get back to you.';
    tg?.HapticFeedback?.notificationOccurred('success');
  } catch (err) { msg.style.color = ''; msg.textContent = err.message; }
});
$('#human').addEventListener('click', async () => {
  await api('/api/miniapp/handoff', { method: 'POST', token, body: {} });
  $('#humanMsg').textContent = 'A team member has been notified. Replies appear in the Ask tab.';
  startPolling();
});

let lastSeen = null; let poll;
function startPolling() {
  if (poll) return;
  poll = setInterval(async () => {
    try {
      const r = await api(`/api/miniapp/messages${lastSeen ? `?after=${lastSeen}` : ''}`, { token });
      for (const m of r.messages) { lastSeen = m.id; if (m.role === 'operator') bubble('operator', m.content); }
    } catch { /* retry */ }
  }, 3000);
}

boot().catch((err) => { $('#hello').textContent = 'Unavailable'; note(err instanceof ApiError || err instanceof Error ? err.message : 'Could not start.'); $('#composer').hidden = true; });
