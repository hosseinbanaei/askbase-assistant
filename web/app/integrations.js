import { api, html, mount, on, fmtDate, ago, toast } from '/shared/ui.js';

const CHIP = { delivered: 'ok', recorded_local: 'warn', pending: '', failed: 'bad', dead: 'bad' };
const LABEL = { delivered: 'delivered to n8n', recorded_local: 'recorded locally only', pending: 'pending', failed: 'failed, will retry', dead: 'failed permanently' };
const KIND = { crm: 'Local demo CRM', sheet: 'Local sheet (not Google Sheets)', notification: 'Console notification', followup: 'Follow-up reminder' };

export default async function (el, app) {
  async function draw() {
    const d = await api('/api/admin/integrations');
    mount(el, html`
      <div class="page-head"><div><h1>Integrations</h1><p>Automation through n8n, and an honest record of what reached where.</p></div>
        <div class="actions">${app.isAdmin ? html`<button class="btn" id="test">Send a test event</button>` : ''}</div></div>
      <div class="grid g2">
        <div class="card"><h3>n8n ${d.n8n.connected ? html`<span class="chip ok">connected</span>` : html`<span class="chip warn">not connected</span>`}</h3>
          ${d.n8n.connected ? html`<p>Events are sent as signed webhooks. A failed delivery is retried with backoff (1 min, 5 min, 30 min, 2 h) and then marked failed permanently.</p>`
            : html`<p class="hint">Not connected. Leads and escalations are <b>stored in this app only</b> (see "Local records") and marked "recorded locally only". No CRM, spreadsheet or notification was updated.</p>
            <p class="muted" style="font-size:13.5px;margin-top:10px">Set <span class="mono">N8N_WEBHOOK_URL</span>${d.n8n.urlSet ? ' (set)' : ''} and <span class="mono">N8N_SHARED_SECRET</span>${d.n8n.secretSet ? ' (set)' : ''}, import the workflows from <span class="mono">n8n/</span>, and restart.</p>`}
          <h3 style="margin-top:18px">Events by status</h3><div class="row">${d.counts.length ? d.counts.map((c) => html`<span class="chip ${CHIP[c.status]}">${LABEL[c.status] ?? c.status}: ${c.n}</span>`) : html`<span class="muted">No events yet</span>`}</div></div>
        <div class="card"><h3>Local records <small>what the local adapter keeps instead</small></h3>
          ${d.local.length ? html`<div class="tablewrap" style="max-height:260px;overflow:auto" tabindex="0" role="region" aria-label="Local records"><table class="t"><tbody>${d.local.slice(0, 12).map((r) => html`<tr><td style="white-space:nowrap">${KIND[r.kind]}</td><td>${r.data.note ?? ''}<div class="muted" style="font-size:12.5px">${r.data.contact ?? r.data.subject ?? ''}</div></td><td class="muted" style="white-space:nowrap">${ago(r.created_at)}</td></tr>`)}</tbody></table></div>` : html`<p class="empty">Nothing recorded locally.</p>`}</div>
      </div>
      <div class="card" style="margin-top:16px"><h3>Event log <small>latest 60</small></h3>
        ${d.events.length ? html`<div class="tablewrap" tabindex="0"><table class="t"><thead><tr><th>Time</th><th>Event</th><th>Status</th><th>Attempts</th><th>Detail</th><th></th></tr></thead><tbody>
          ${d.events.map((e) => html`<tr><td>${fmtDate(e.created_at)}</td><td class="mono">${e.event}</td><td><span class="chip ${CHIP[e.status]}">${LABEL[e.status] ?? e.status}</span></td><td>${e.attempts}</td><td style="max-width:300px;color:var(--rose-ink);font-size:13px">${e.last_error ?? ''}${e.next_attempt_at ? html`<span class="muted"> next try ${fmtDate(e.next_attempt_at)}</span>` : ''}</td>
            <td>${app.isAdmin && ['failed', 'dead'].includes(e.status) ? html`<button class="btn small" data-retry="${e.id}">Retry now</button>` : ''}</td></tr>`)}</tbody></table></div>` : html`<p class="empty"><b>No events</b>Leads and escalations create events.</p>`}</div>
      <div class="card" style="margin-top:16px"><h3>Workflows included</h3><ul style="margin:0;padding-left:18px;color:var(--ink-2);display:grid;gap:6px;font-size:14px">
        <li><b>askbase-lead-intake.json</b>: verifies the signature, creates a CRM contact, appends a Google Sheets row, notifies the team, answers Askbase, then waits and sends a follow-up reminder. A failing step makes n8n answer with an error, so Askbase marks the event failed and retries it.</li>
        <li><b>askbase-escalation-alert.json</b>: alerts the on-call operator channel for new escalations.</li>
        <li><b>askbase-error-handler.json</b>: n8n error workflow that alerts your operators when any of the above fails.</li></ul></div>`);
  }
  on(el, 'click', '#test', async () => { const r = await api('/api/admin/integrations/test', { method: 'POST', body: {} }); toast(`Test event: ${LABEL[r.event.status] ?? r.event.status}${r.event.last_error ? ' (' + r.event.last_error + ')' : ''}`, ['failed', 'dead'].includes(r.event.status) ? 'err' : 'ok'); draw(); app.refreshBadges(); });
  on(el, 'click', '[data-retry]', async (b) => { const r = await api(`/api/admin/integrations/events/${b.dataset.retry}/retry`, { method: 'POST', body: {} }); toast(`Retry: ${LABEL[r.event.status]}`); draw(); app.refreshBadges(); });
  await draw();
}
