import { html, mount, $, on, streamPost, answerHtml, sourcesHtml, wireCites, esc } from '/shared/ui.js';

export default async function (el, app) {
  const max = app.isAdmin ? 'private' : 'staff';
  let conversationId = null;
  mount(el, html`
    <div class="page-head"><div><h1>Ask</h1><p>Chat with your knowledge base exactly as a visitor would, with the technical detail visible.</p></div>
      <div class="actions"><label class="row"><span class="muted">Answer as</span><select id="clr"><option value="public">Public visitor</option><option value="staff">Employee</option>${app.isAdmin ? html`<option value="private" selected>Administrator</option>` : ''}</select></label><button class="btn" id="new" type="button">New chat</button></div></div>
    <div class="chatwrap">
      <div class="card chatbox"><div class="chatlog" id="log" aria-live="polite"><p class="empty"><b>Ask something</b>Try: "How long is the warranty on tents?" or "Do you ship to Mars?"</p></div>
        <form class="chatform" id="form"><input id="q" type="text" placeholder="Ask a question…" maxlength="1000" autocomplete="off" required><button class="btn primary" type="submit">Send</button></form></div>
      <div class="card"><h3>What you are seeing</h3><p class="muted" style="font-size:13.5px">Each answer lists provider, model, latency, tokens and retrieval confidence. Switching "Answer as" shows how document access levels change what can be retrieved.</p>
        <p class="muted" style="font-size:13.5px;margin-top:10px">Dashed answers mean the knowledge base did not support an answer.</p></div>
    </div>`);
  $('#clr', el).value = max;
  const log = $('#log', el);
  wireCites(log);
  const add = (role, content, opts = {}) => {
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
    if (opts.meta) wrap.insertAdjacentHTML('beforeend', `<div class="meta-line">${esc(opts.meta)}</div>`);
    log.append(wrap);
    log.scrollTop = log.scrollHeight;
    return { wrap, b };
  };
  on(el, 'click', '#new', () => { conversationId = null; log.innerHTML = ''; });
  $('#form', el).addEventListener('submit', async (e) => {
    e.preventDefault();
    const q = $('#q', el);
    const text = q.value.trim();
    if (!text) return;
    q.value = '';
    log.querySelector('.empty')?.remove();
    add('user', text);
    const pending = add('assistant', '…');
    let streamed = '';
    try {
      await streamPost('/api/admin/chat', { text, conversationId, clearance: $('#clr', el).value }, {
        token: (d) => { streamed += d.t; pending.b.textContent = streamed; log.scrollTop = log.scrollHeight; },
        reset: () => { streamed = ''; pending.b.textContent = '…'; },
        final: (d) => {
          pending.wrap.remove();
          conversationId = d.conversationId;
          if (!d.message) return add('system', 'A human conversation is in progress.');
          const m = d.message;
          add('assistant', m.content, { citations: m.citations, unsure: !m.grounded, meta: `${m.provider ?? 'no model call'}${m.model ? ' · ' + m.model : ''} · ${m.latency_ms ?? 0} ms · ${m.prompt_tokens}+${m.completion_tokens} tokens · confidence ${m.confidence ?? 0}` });
        },
        error: (d) => { pending.wrap.remove(); add('system', d.error); },
      });
    } catch (err) { pending.wrap.remove(); add('system', err.message); }
  });
}
