import { api, html, mount, $, on, ago, fmtDate, answerHtml, sourcesHtml, wireCites, toast } from '/shared/ui.js';

const STATUS = { ai: ['AI', ''], waiting_operator: ['Waiting for operator', 'warn'], with_operator: ['With operator', 'ok'], resolved: ['Resolved', 'dark'] };
export const statusChip = (s) => html`<span class="chip ${STATUS[s]?.[1] ?? ''}">${STATUS[s]?.[0] ?? s}</span>`;

export default async function (el, app) {
  let filter = { status: '', channel: '', q: '' };
  let selected = app.params[0] || null;
  let timer;

  async function list() {
    const qs = new URLSearchParams(Object.entries(filter).filter(([, v]) => v)).toString();
    const { conversations } = await api(`/api/admin/conversations?${qs}`);
    mount($('#list', el), conversations.length ? html`${conversations.map((c) => html`
      <div class="conv ${c.id === selected ? 'on' : ''}" data-id="${c.id}" tabindex="0" role="button">
        <div class="q">${c.first_question ?? '(no messages)'}</div>
        <div class="m">${statusChip(c.status)}<span>${c.channel}</span><span>${c.questions} q</span>${c.unanswered ? html`<span class="chip warn">${c.unanswered} unanswered</span>` : ''}${c.leads ? html`<span class="chip ember">lead</span>` : ''}<span>${ago(c.updated_at)}</span></div></div>`)}`
      : html`<p class="empty"><b>No conversations</b>Visitors' chats appear here.</p>`);
  }

  async function thread(id) {
    selected = id;
    const box = $('#thread', el);
    if (!id) return mount(box, html`<p class="empty"><b>Select a conversation</b>Read the full exchange, sources included.</p>`);
    const d = await api(`/api/admin/conversations/${id}`);
    const c = d.conversation;
    const human = c.status === 'waiting_operator' || c.status === 'with_operator';
    mount(box, html`
      <div class="thread-head"><div><b>${c.channel} conversation</b> ${statusChip(c.status)}<div class="muted" style="font-size:12.5px">Started ${fmtDate(c.created_at)} · ${c.visitor.name ?? c.visitor.username ?? 'anonymous visitor'} · clearance ${c.clearance}</div></div>
        <div class="actions">
          ${!human && c.status !== 'resolved' ? html`<button class="btn small" data-act="escalate">Escalate</button>` : ''}
          ${c.status === 'waiting_operator' ? html`<button class="btn small primary" data-act="claim">Take over</button>` : ''}
          ${human ? html`<button class="btn small" data-act="toai">Return to AI</button>` : ''}
          ${c.status !== 'resolved' ? html`<button class="btn small" data-act="resolve">Resolve</button>` : ''}
          ${app.isAdmin ? html`<button class="btn small danger" data-act="delete">Delete</button>` : ''}</div></div>
      ${d.leads.length ? html`<div class="hint ok" style="margin:12px 18px 0">Lead: ${d.leads.map((l) => `${l.name} (${l.email ?? l.phone})`).join(', ')}</div>` : ''}
      <div class="thread-log" id="tlog">${d.messages.map((m) => html`
        <div class="msg ${m.role === 'user' ? 'user' : ''}"><div class="msg-body"><div class="bubble ${m.role} ${m.role === 'assistant' && m.grounded === 0 ? 'unsure' : ''}">${m.role === 'assistant' ? answerHtml(m.content, m.citations) : m.content}</div>${sourcesHtml(m.citations)}</div>
          <div class="meta-line">${m.role === 'operator' ? 'team member · ' : ''}${fmtDate(m.created_at)}${m.provider ? ` · ${m.provider} · ${m.latency_ms} ms · ${m.prompt_tokens + m.completion_tokens} tokens` : ''}${m.feedback ? (m.feedback === 1 ? ' · 👍' : ' · 👎') : ''}${m.role === 'assistant' && m.grounded === 0 ? ' · not answered from sources' : ''}</div></div>`)}</div>
      ${c.status !== 'resolved' ? html`<form class="thread-reply" id="reply"><input type="text" id="rtext" placeholder="${c.channel === 'telegram' ? 'Reply (sent to the visitor in Telegram)' : 'Reply to the visitor'}" maxlength="2000" required><button class="btn primary" type="submit">Send</button></form>` : ''}`);
    wireCites($('#tlog', el));
    const log = $('#tlog', el);
    log.scrollTop = log.scrollHeight;
    $('#reply', el)?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const text = $('#rtext', el).value;
      const r = await api(`/api/admin/conversations/${id}/reply`, { method: 'POST', body: { text } });
      if (!r.delivered) toast('Saved, but it could not be delivered to Telegram (is the bot configured?)', 'err');
      thread(id); list(); app.refreshBadges();
    });
  }

  mount(el, html`
    <div class="page-head"><div><h1>Conversations</h1><p>Every chat from the widget, Telegram and the Mini App.</p></div>
      <div class="actions"><input type="search" id="q" placeholder="Search messages" style="width:200px"><select id="fs" aria-label="Status"><option value="">All statuses</option><option value="waiting_operator">Waiting</option><option value="with_operator">With operator</option><option value="ai">AI</option><option value="resolved">Resolved</option></select>
        <select id="fc" aria-label="Channel"><option value="">All channels</option><option value="widget">Widget</option><option value="telegram">Telegram</option><option value="miniapp">Mini App</option></select></div></div>
    <div class="split"><div class="card convlist" id="list"></div><div class="card thread" id="thread"></div></div>`);
  on(el, 'click', '.conv', (c) => { location.hash = `#/conversations/${c.dataset.id}`; thread(c.dataset.id); $$conv(c); });
  const $$conv = (c) => el.querySelectorAll('.conv').forEach((x) => x.classList.toggle('on', x === c));
  on(el, 'keydown', '.conv', (c, e) => { if (e.key === 'Enter') c.click(); });
  const refilter = () => { filter = { status: $('#fs', el).value, channel: $('#fc', el).value, q: $('#q', el).value }; list(); };
  on(el, 'change', '#fs, #fc', refilter);
  let deb;
  on(el, 'input', '#q', () => { clearTimeout(deb); deb = setTimeout(refilter, 250); });
  on(el, 'click', '[data-act]', async (b) => {
    const act = b.dataset.act;
    const id = selected;
    if (act === 'delete' && !confirm('Delete this conversation permanently?')) return;
    const calls = { claim: ['claim', {}], resolve: ['resolve', {}], toai: ['resolve', { backToAi: true }], escalate: ['escalate', {}] };
    if (act === 'delete') await api(`/api/admin/conversations/${id}`, { method: 'DELETE' });
    else await api(`/api/admin/conversations/${id}/${calls[act][0]}`, { method: 'POST', body: calls[act][1] });
    if (act === 'delete') { selected = null; location.hash = '#/conversations'; }
    await Promise.all([list(), thread(selected)]);
    app.refreshBadges();
  });
  await list();
  await thread(selected);
  timer = setInterval(() => { list(); if (selected && !document.activeElement?.matches('#rtext')) thread(selected); }, 8000);
  return () => clearInterval(timer);
}
