import { api, html, mount, fmtDate, on, toast, $ } from '/shared/ui.js';

const STATUSES = ['new', 'contacted', 'qualified', 'won', 'lost'];

export default async function (el, app) {
  let status = '';
  async function draw() {
    const { leads } = await api(`/api/admin/leads${status ? `?status=${status}` : ''}`);
    mount(el, html`
      <div class="page-head"><div><h1>Leads</h1><p>Contacts captured by the widget, Telegram and the Mini App.</p></div>
        <div class="actions"><select id="st" aria-label="Status filter"><option value="">All</option>${STATUSES.map((s) => html`<option value="${s}" ${s === status ? 'selected' : ''}>${s}</option>`)}</select>
          ${app.isAdmin ? html`<a class="btn" href="/api/admin/leads.csv" download>Export CSV</a>` : ''}</div></div>
      <div class="card">${leads.length ? html`<div class="tablewrap" tabindex="0"><table class="t"><thead><tr><th>Received</th><th>Name</th><th>Contact</th><th>Source</th><th>Message</th><th>Status</th><th></th></tr></thead><tbody>
        ${leads.map((l) => html`<tr><td>${fmtDate(l.created_at)}</td><td><b>${l.name}</b>${l.company ? html`<div class="muted">${l.company}</div>` : ''}</td><td>${l.email ?? ''}<div class="muted">${l.phone ?? ''}</div></td><td><span class="chip">${l.source}</span></td><td style="max-width:240px">${l.message ?? ''}</td>
          <td><select data-lead="${l.id}" aria-label="Status of ${l.name}">${STATUSES.map((s) => html`<option ${s === l.status ? 'selected' : ''}>${s}</option>`)}</select></td>
          <td>${l.conversation_id ? html`<a class="btn small" href="#/conversations/${l.conversation_id}">Chat</a>` : ''}${app.isAdmin ? html` <button class="btn small danger" data-del="${l.id}">Delete</button>` : ''}</td></tr>`)}
      </tbody></table></div>` : html`<p class="empty"><b>No leads yet</b>Leads appear when visitors leave their details.</p>`}</div>
      ${app.isAdmin ? html`<div class="card" style="margin-top:16px"><h3>Erase a person's data</h3><p class="muted" style="font-size:13.5px;margin-bottom:12px">Deletes their leads, linked conversations and local copies in this app. Data already forwarded to n8n, a CRM or a spreadsheet must be removed there too.</p>
        <form class="row" id="erase"><input type="email" id="email" placeholder="person@example.com" required style="max-width:300px"><button class="btn danger" type="submit">Erase</button></form></div>` : ''}`);
  }
  on(el, 'change', '#st', (s) => { status = s.value; draw(); });
  on(el, 'change', '[data-lead]', async (s) => { await api(`/api/admin/leads/${s.dataset.lead}`, { method: 'PATCH', body: { status: s.value } }); toast('Status updated'); });
  on(el, 'click', '[data-del]', async (b) => { if (confirm('Delete this lead?')) { await api(`/api/admin/leads/${b.dataset.del}`, { method: 'DELETE' }); draw(); } });
  el.addEventListener('submit', async (e) => {
    if (e.target.id !== 'erase') return;
    e.preventDefault();
    if (!confirm('Erase all data for this email address? This cannot be undone.')) return;
    const r = await api('/api/admin/privacy/erase', { method: 'POST', body: { email: $('#email', el).value } });
    toast(`Erased ${r.leads} lead(s), ${r.localRecords} local record(s), ${r.events} event payload(s). ${r.note}`);
    draw();
  });
  await draw();
}
