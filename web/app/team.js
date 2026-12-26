import { api, html, mount, on, fmtDate, toast, $ } from '/shared/ui.js';

export default async function (el, app) {
  const isOwner = app.session.user.role === 'owner';
  async function draw() {
    const { users } = await api('/api/admin/team');
    mount(el, html`
      <div class="page-head"><div><h1>Team</h1><p>Operators answer escalated chats and manage leads. Administrators also manage knowledge, channels and settings.</p></div></div>
      <div class="grid g21"><div class="card"><div class="tablewrap" tabindex="0"><table class="t"><thead><tr><th>Name</th><th>Role</th><th>Status</th><th>Added</th><th></th></tr></thead><tbody>
        ${users.map((u) => html`<tr><td><b>${u.name}</b><div class="muted">${u.email}</div></td>
          <td>${u.role === 'owner' || u.id === app.session.user.id ? html`<span class="chip dark">${u.role}</span>` : html`<select data-role="${u.id}" aria-label="Role of ${u.name}" ${u.role === 'admin' && !isOwner ? 'disabled' : ''}><option value="operator" ${u.role === 'operator' ? 'selected' : ''}>operator</option>${isOwner || u.role === 'admin' ? html`<option value="admin" ${u.role === 'admin' ? 'selected' : ''}>admin</option>` : ''}</select>`}</td>
          <td>${u.active ? html`<span class="chip ok">active</span>` : html`<span class="chip">deactivated</span>`}</td><td>${fmtDate(u.created_at)}</td>
          <td>${u.role !== 'owner' && u.id !== app.session.user.id && (isOwner || u.role !== 'admin') ? html`<button class="btn small" data-active="${u.id}" data-to="${u.active ? 0 : 1}">${u.active ? 'Deactivate' : 'Reactivate'}</button>` : ''}</td></tr>`)}
      </tbody></table></div></div>
      <div class="card"><h3>Add a teammate</h3><form id="add"><label class="field"><span>Name</span><input name="name" type="text" required maxlength="80"></label><label class="field"><span>Email</span><input name="email" type="email" required></label>
        <label class="field"><span>Role</span><select name="role"><option value="operator">Operator</option>${isOwner ? html`<option value="admin">Administrator</option>` : ''}</select></label>
        <button class="btn primary" type="submit">Create account</button><div id="pw" style="margin-top:12px"></div></form></div></div>`);
  }
  on(el, 'change', '[data-role]', async (s) => { try { await api(`/api/admin/team/${s.dataset.role}`, { method: 'PATCH', body: { role: s.value } }); toast('Role updated'); } catch (e) { toast(e.message, 'err'); draw(); } });
  on(el, 'click', '[data-active]', async (b) => { await api(`/api/admin/team/${b.dataset.active}`, { method: 'PATCH', body: { active: b.dataset.to === '1' } }); draw(); });
  el.addEventListener('submit', async (e) => {
    if (e.target.id !== 'add') return;
    e.preventDefault();
    try {
      const r = await api('/api/admin/team', { method: 'POST', body: Object.fromEntries(new FormData(e.target)) });
      await draw();
      mount($('#pw', el), html`<p class="hint ok">Account created. Share this temporary password once, over a secure channel:</p><pre class="code">${r.temporaryPassword}</pre>`);
    } catch (err) { toast(err.message, 'err'); }
  });
  await draw();
}
