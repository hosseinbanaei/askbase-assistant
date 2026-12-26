import { $, api, streamPost, html, mount, esc, answerHtml, sourcesHtml, wireCites, on, ApiError } from '/shared/ui.js';

const key = new URLSearchParams(location.search).get('key');
const store = `askbase:${key}`;
const log = $('#log');
const text = $('#text');
let token = sessionStorage.getItem(store);
let cfg;
let lastId = null;
let pollTimer = null;
let busy = false;

wireCites(log);

function scroll() { log.scrollTop = log.scrollHeight; }

function addBubble(role, content, { citations = [], grounded, id, unsure } = {}) {
  const wrap = document.createElement('div');
  wrap.className = `msg ${role === 'user' ? 'user' : ''}`;
  const body = document.createElement('div');
  body.className = 'msg-body';
  const bubble = document.createElement('div');
  bubble.className = `bubble ${role}${unsure ? ' unsure' : ''}`;
  if (role === 'assistant') bubble.innerHTML = String(answerHtml(content, citations));
  else bubble.textContent = content;
  body.append(bubble);
  if (role === 'assistant' && citations.length) body.insertAdjacentHTML('beforeend', String(sourcesHtml(citations)));
  wrap.append(body);
  if (role === 'assistant' && id && grounded !== undefined) {
    wrap.insertAdjacentHTML('beforeend', `<div class="tools" data-id="${esc(id)}"><button data-fb="1" aria-label="Helpful">👍</button><button data-fb="-1" aria-label="Not helpful">👎</button></div>`);
  }
  log.append(wrap);
  scroll();
  return { wrap, bubble, body };
}

async function ensureConversation() {
  if (token) return;
  const r = await api('/api/widget/conversations', { method: 'POST', body: { key } });
  token = r.token;
  sessionStorage.setItem(store, token);
}

async function restore() {
  const r = await api('/api/widget/messages', { token });
  for (const m of r.messages) {
    if (m.role === 'user') addBubble('user', m.content);
    else if (m.role === 'assistant') addBubble('assistant', m.content, { citations: m.citations, grounded: m.grounded, id: m.id, unsure: !m.grounded });
    else addBubble(m.role, m.content);
    lastId = m.id;
  }
  if (r.status === 'waiting_operator' || r.status === 'with_operator') startPolling();
}

function startPolling() {
  if (pollTimer) return;
  pollTimer = setInterval(async () => {
    try {
      const r = await api(`/api/widget/messages${lastId ? `?after=${lastId}` : ''}`, { token });
      for (const m of r.messages) {
        lastId = m.id;
        if (m.role === 'operator' || m.role === 'system') addBubble(m.role, m.content);
      }
      if (r.status === 'resolved' || r.status === 'ai') { clearInterval(pollTimer); pollTimer = null; }
    } catch { /* retry on next tick */ }
  }, 3000);
}

function offerActions() {
  const el = document.createElement('div');
  el.className = 'offer';
  el.innerHTML = '<button class="btn small" data-act="human">Talk to a person</button><button class="btn small" data-act="lead">Leave my details</button>';
  log.append(el);
  scroll();
}

async function ask(question) {
  if (busy || !question.trim()) return;
  busy = true;
  $('.send').disabled = true;
  log.querySelectorAll('.suggest, .offer').forEach((n) => n.remove());
  addBubble('user', question);
  text.value = '';
  const typing = addBubble('assistant', '');
  typing.bubble.innerHTML = '<span class="typing"><i></i><i></i><i></i></span>';
  let streamed = '';
  try {
    await ensureConversation();
    await streamPost('/api/widget/messages', { text: question }, {
      token: (d) => { streamed += d.t; typing.bubble.textContent = streamed; scroll(); },
      reset: () => { streamed = ''; typing.bubble.innerHTML = '<span class="typing"><i></i><i></i><i></i></span>'; },
      final: (d) => {
        typing.wrap.remove();
        if (d.message) {
          addBubble('assistant', d.message.content, { citations: d.message.citations, grounded: d.message.grounded, id: d.message.id, unsure: !d.message.grounded });
          lastId = d.message.id;
        }
        if (d.handoff) { addBubble('system', 'A team member has been notified and will reply here.'); startPolling(); }
        else if (d.offerHandoff) offerActions();
      },
      error: (d) => { typing.wrap.remove(); addBubble('system', d.error); },
    }, { token });
  } catch (err) {
    typing.wrap.remove();
    if (err instanceof ApiError && err.status === 401) { sessionStorage.removeItem(store); token = null; addBubble('system', 'Your session expired. Please send your message again.'); }
    else addBubble('system', err.message || 'Something went wrong.');
  } finally {
    busy = false;
    $('.send').disabled = false;
    text.focus();
  }
}

async function boot() {
  cfg = await api(`/api/widget/config?key=${encodeURIComponent(key)}`);
  const b = cfg.brand;
  document.documentElement.style.setProperty('--brand', b.color);
  $('#app').classList.toggle('dark', b.theme === 'dark');
  $('#title').textContent = b.title;
  document.title = b.title;
  $('#demo').hidden = !cfg.demoMode;
  $('[data-act=human]').hidden = !cfg.handoff;
  $('[data-act=lead]').hidden = !cfg.leadCapture;
  if (token) { try { await restore(); } catch { token = null; sessionStorage.removeItem(store); } }
  if (!log.children.length) {
    addBubble('assistant', b.welcome);
    if (b.suggestions.length) {
      const s = document.createElement('div');
      s.className = 'suggest';
      s.innerHTML = b.suggestions.map((q) => `<button type="button">${esc(q)}</button>`).join('');
      log.append(s);
    }
  }
}

on(document, 'click', '.suggest button', (el) => ask(el.textContent));
on(document, 'click', '[data-fb]', async (el) => {
  const box = el.closest('.tools');
  const value = Number(el.dataset.fb);
  box.querySelectorAll('button').forEach((b) => b.classList.toggle('on', b === el));
  try { await api('/api/widget/feedback', { method: 'POST', token, body: { messageId: box.dataset.id, value } }); } catch { /* feedback is best effort */ }
});
on(document, 'click', '[data-act]', async (el) => {
  $('#menuList').hidden = true;
  $('#menu').setAttribute('aria-expanded', 'false');
  const act = el.dataset.act;
  if (act === 'human') {
    try {
      await ensureConversation();
      await api('/api/widget/handoff', { method: 'POST', token });
      addBubble('system', 'A team member has been notified and will reply here.');
      startPolling();
    } catch (e) { addBubble('system', e.message); }
  } else if (act === 'lead') { $('#lead').hidden = false; $('#lead [name=name]').focus(); }
  else if (act === 'reset') { sessionStorage.removeItem(store); location.reload(); }
});
$('#menu').addEventListener('click', () => { const l = $('#menuList'); l.hidden = !l.hidden; $('#menu').setAttribute('aria-expanded', String(!l.hidden)); });
$('#close').addEventListener('click', () => parent.postMessage('askbase:close', '*'));
$('#composer').addEventListener('submit', (e) => { e.preventDefault(); ask(text.value); });
$('#leadCancel').addEventListener('click', () => { $('#lead').hidden = true; });
$('#lead').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = Object.fromEntries(new FormData(e.target));
  $('#leadErr').textContent = '';
  try {
    await ensureConversation();
    await api('/api/widget/lead', { method: 'POST', token, body: f });
    $('#lead').hidden = true;
    e.target.reset();
    addBubble('system', 'Thank you! We have your details and will be in touch.');
  } catch (err) { $('#leadErr').textContent = err.message; }
});

boot().catch((err) => addBubble('system', err.status === 403 ? 'This chat is not available on this site.' : 'The chat is unavailable right now.'));
void html; void mount;
