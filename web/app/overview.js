import { api, html, mount, fmtNum, $, on } from '/shared/ui.js';
import { barChart, hbars } from '/app/charts.js';

const pct = (a, b) => (b ? Math.round((a / b) * 100) : 0);

export default async function (el, app) {
  let days = 14;
  async function draw() {
    const o = await api(`/api/admin/overview?days=${days}`);
    const t = o.totals;
    const answered = t.grounded + t.unanswered;
    const rows = o.perDay.map((d) => ({ label: d.day, a: d.questions, b: d.grounded }));
    const tokens = o.usage.reduce((a, u) => ({ p: a.p + u.prompt_tokens, c: a.c + u.completion_tokens }), { p: 0, c: 0 });
    const checklist = [
      ['Add documents to the knowledge base', t.documents > 0, '#/knowledge'],
      ['Embed the widget on your website', t.conversations > 0, '#/channels'],
      ['Connect a language model provider (optional)', false, '#/ai'],
      ['Connect n8n for CRM and Sheets (optional)', false, '#/integrations'],
    ];
    mount(el, html`
      <div class="page-head"><div><h1>Overview</h1><p>What your customers asked and how the knowledge base held up.</p></div>
        <div class="actions"><select id="days" aria-label="Period"><option value="7">Last 7 days</option><option value="14">Last 14 days</option><option value="30">Last 30 days</option><option value="90">Last 90 days</option></select></div></div>
      ${t.failed_documents ? html`<p class="hint bad" style="margin-bottom:14px">${t.failed_documents} document(s) failed to index. <a href="#/knowledge">Review them</a>.</p>` : ''}
      ${t.failed_events ? html`<p class="hint bad" style="margin-bottom:14px">${t.failed_events} automation event(s) failed. <a href="#/integrations">Review them</a>.</p>` : ''}
      <div class="grid g4">
        <div class="card kpi"><div class="v">${fmtNum(t.questions)}</div><div class="l">Questions</div><div class="d muted">${fmtNum(t.conversations)} conversations</div></div>
        <div class="card kpi"><div class="v">${pct(t.grounded, answered)}%</div><div class="l">Answered from sources</div><div class="d muted">${t.unanswered} could not be answered</div></div>
        <div class="card kpi"><div class="v">${fmtNum(t.leads)}</div><div class="l">Leads captured</div><div class="d muted">${t.escalations} escalations, ${t.open_escalations} open</div></div>
        <div class="card kpi"><div class="v">${t.avg_latency_ms ? (t.avg_latency_ms / 1000).toFixed(1) + ' s' : '–'}</div><div class="l">Avg. answer time</div><div class="d muted">👍 ${t.thumbs_up} · 👎 ${t.thumbs_down}</div></div>
      </div>
      <div class="grid g21" style="margin-top:16px">
        <div class="card"><h3>Questions per day <small>${o.days} days</small></h3>${barChart(rows)}</div>
        <div class="card"><h3>Where people ask</h3>${hbars(o.byChannel.map((c) => ({ label: c.channel, n: c.n })))}</div>
      </div>
      <div class="grid g3" style="margin-top:16px">
        <div class="card"><h3>Knowledge gaps <small>asked, not answered</small></h3>
          ${o.gaps.length ? html`<div class="list-bars">${o.gaps.map((g) => html`<div class="lb"><span><span>${g.question}</span><span class="chip warn">${g.n}×</span></span></div>`)}</div><p class="fine muted" style="margin-top:10px">Write or upload a document that covers these.</p>` : html`<p class="empty">No unanswered questions. Nice.</p>`}</div>
        <div class="card"><h3>Most cited documents</h3>${hbars(o.topDocs.map((d) => ({ label: d.title, n: d.n })))}</div>
        <div class="card"><h3>Usage <small>tokens</small></h3>
          <p><b>${fmtNum(tokens.p)}</b> prompt · <b>${fmtNum(tokens.c)}</b> completion</p>
          <div class="tablewrap" tabindex="0"><table class="t"><thead><tr><th>Provider</th><th>Kind</th><th>Calls</th></tr></thead><tbody>
            ${Object.values(o.usage.reduce((m, u) => { const k = u.provider + u.kind; m[k] ??= { ...u, calls: 0 }; m[k].calls += u.calls; return m; }, {})).map((u) => html`<tr><td>${u.provider}</td><td>${u.kind}</td><td>${u.calls}</td></tr>`)}
          </tbody></table></div></div>
      </div>
      ${checklist.some((c) => !c[1]) && app.isAdmin ? html`<div class="card" style="margin-top:16px"><h3>Setup checklist</h3><ul class="steps-check">${checklist.map(([label, done, href]) => html`<li class="${done ? 'done' : ''}"><span class="tick">${done ? '✓' : ''}</span><a href="${href}">${label}</a></li>`)}</ul></div>` : ''}`);
    $('#days', el).value = String(days);
  }
  on(el, 'change', '#days', (s) => { days = Number(s.value); draw(); });
  await draw();
}
