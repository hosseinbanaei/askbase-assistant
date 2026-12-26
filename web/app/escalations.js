import { api, html, mount, ago, on } from '/shared/ui.js';

export default async function (el, app) {
  async function draw() {
    const { escalations } = await api('/api/admin/escalations');
    const open = escalations.filter((e) => e.status !== 'resolved');
    mount(el, html`
      <div class="page-head"><div><h1>Escalation queue</h1><p>Visitors who asked for a person, or whom the assistant could not help.</p></div></div>
      <div class="card">${escalations.length ? html`<div class="tablewrap" tabindex="0"><table class="t"><thead><tr><th>Waiting</th><th>Channel</th><th>Reason</th><th>Last question</th><th>Status</th><th></th></tr></thead><tbody>
        ${escalations.map((e) => html`<tr><td>${ago(e.created_at)}</td><td>${e.channel}</td><td>${e.reason}</td><td style="max-width:280px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${e.last_question ?? ''}</td>
          <td>${e.status === 'open' ? html`<span class="chip warn">open</span>` : e.status === 'claimed' ? html`<span class="chip ok">${e.assignee ?? 'claimed'}</span>` : html`<span class="chip dark">resolved</span>`}</td>
          <td><div class="row">${e.status === 'open' ? html`<button class="btn small primary" data-claim="${e.conversation_id}">Take over</button>` : ''}<a class="btn small" href="#/conversations/${e.conversation_id}">Open</a></div></td></tr>`)}
      </tbody></table></div>` : html`<p class="empty"><b>Queue is empty</b>Nobody is waiting for a person.</p>`}</div>
      ${open.length ? '' : ''}`);
  }
  on(el, 'click', '[data-claim]', async (b) => {
    await api(`/api/admin/conversations/${b.dataset.claim}/claim`, { method: 'POST', body: {} });
    location.hash = `#/conversations/${b.dataset.claim}`;
    app.refreshBadges();
  });
  await draw();
  const t = setInterval(draw, 10000);
  return () => clearInterval(t);
}
