import { api, html, mount, fmtDate } from '/shared/ui.js';

export default async function (el) {
  const { entries } = await api('/api/admin/audit');
  mount(el, html`
    <div class="page-head"><div><h1>Audit log</h1><p>Sign-ins, document changes, settings, data deletion and automation failures. Message contents are never logged here.</p></div></div>
    <div class="card">${entries.length ? html`<div class="tablewrap" tabindex="0"><table class="t"><thead><tr><th>Time</th><th>Actor</th><th>Action</th><th>Target</th><th>Detail</th><th>IP</th></tr></thead><tbody>
      ${entries.map((e) => html`<tr><td style="white-space:nowrap">${fmtDate(e.created_at)}</td><td class="mono" style="font-size:12px">${String(e.actor).slice(0, 14)}</td><td><b>${e.action}</b></td><td class="mono" style="font-size:12px">${e.target ? String(e.target).slice(0, 13) : ''}</td><td class="muted" style="font-size:12.5px;max-width:300px">${Object.keys(e.meta).length ? JSON.stringify(e.meta) : ''}</td><td class="muted">${e.ip ?? ''}</td></tr>`)}</tbody></table></div>` : html`<p class="empty">No entries yet.</p>`}</div>`);
}
