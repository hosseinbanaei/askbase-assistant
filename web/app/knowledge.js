import { api, html, mount, $, on, fmtBytes, ago, toast, fmtNum } from '/shared/ui.js';

const STATUS_CHIP = { indexed: 'ok', processing: 'warn', uploaded: 'warn', failed: 'bad' };
const ACCESS_LABEL = { public: 'Public', staff: 'Staff only', private: 'Admins only' };

export default async function (el, app) {
  let data;
  let tab = 'documents';

  async function load() { data = await api('/api/admin/documents'); draw(); }

  function drawDocs() {
    const docs = data.documents;
    return html`
      ${app.isAdmin ? html`<div class="drop" id="drop"><b><button type="button">Drop documents here or click to upload</button></b><span class="muted">${data.supported.join(' ')} · up to ${fmtBytes(data.maxBytes)}</span>
        <div class="row" style="justify-content:center;margin-top:10px"><label class="row muted">Visible to <select id="up-access"><option value="public">Everyone (public)</option><option value="staff">Staff only</option><option value="private">Admins only</option></select></label></div>
        <input type="file" id="file" multiple hidden accept="${data.supported.join(',')}"></div>` : ''}
      <div class="card" style="margin-top:16px">${docs.length ? html`<div class="tablewrap" tabindex="0"><table class="t"><thead><tr><th>Document</th><th>Access</th><th>Status</th><th>Sections</th><th>Version</th><th>Updated</th></tr></thead><tbody>
        ${docs.map((d) => html`<tr class="click" data-doc="${d.id}"><td><b>${d.title}</b><div class="muted mono" style="font-size:12px">${d.filename} · ${fmtBytes(d.size)}</div>${d.error ? html`<div style="color:var(--rose-ink);font-size:12.5px;margin-top:3px">${d.error}</div>` : ''}</td>
          <td><span class="chip ${d.access === 'public' ? '' : 'ember'}">${ACCESS_LABEL[d.access]}</span></td><td><span class="chip ${STATUS_CHIP[d.status]}"><span class="dot"></span>${d.status}</span></td>
          <td>${d.chunk_count}${d.flagged_chunks ? html` <span class="chip bad" title="Instruction-like text was found and withheld from answers">${d.flagged_chunks} flagged</span>` : ''}</td><td>v${d.version}</td><td>${ago(d.updated_at)}</td></tr>`)}
      </tbody></table></div>` : html`<div class="empty"><b>No documents yet</b>Upload your policies, manuals and FAQs, or start from the sample knowledge base.${app.isAdmin ? html`<div style="margin-top:14px"><button class="btn ember" id="samples">Load sample documents</button></div>` : ''}</div>`}</div>`;
  }

  function drawInspector() {
    return html`<div class="card"><h3>Retrieval inspector <small>no language model is called</small></h3>
      <form class="row" id="inspect"><input type="search" id="iq" placeholder="Type a customer question" style="flex:1;min-width:220px" required>
        <select id="ic" aria-label="Visibility"><option value="public">As public visitor</option><option value="staff">As employee</option>${app.isAdmin ? html`<option value="private">As administrator</option>` : ''}</select><button class="btn primary" type="submit">Search</button></form>
      <div id="iresult" style="margin-top:14px"><p class="muted">See exactly which passages retrieval returns, how they score, and whether the question clears the relevance gate.</p></div></div>`;
  }

  function draw() {
    mount(el, html`
      <div class="page-head"><div><h1>Knowledge</h1><p>Documents, indexing status and retrieval quality.</p></div>
        <div class="actions">${app.isAdmin ? html`<button class="btn" id="reindex">Re-index all</button>` : ''}</div></div>
      <div class="tabs" role="tablist"><button role="tab" data-tab="documents" class="${tab === 'documents' ? 'on' : ''}">Documents (${data.documents.length})</button><button role="tab" data-tab="inspect" class="${tab === 'inspect' ? 'on' : ''}">Retrieval inspector</button></div>
      ${tab === 'documents' ? drawDocs() : drawInspector()}`);
  }

  async function upload(files) {
    const access = $('#up-access', el)?.value ?? 'public';
    for (const f of files) {
      try {
        const r = await api('/api/admin/documents', { method: 'POST', raw: f, headers: { 'x-filename': encodeURIComponent(f.name), 'x-access': access } });
        toast(`${f.name}: indexed into ${r.document.chunk_count} sections`);
      } catch (err) { toast(`${f.name}: ${err.message}`, 'err'); }
    }
    await load();
  }

  async function openDoc(id) {
    const { document: d, chunks } = await api(`/api/admin/documents/${id}`);
    const bg = document.createElement('div');
    bg.className = 'drawer-bg';
    const dr = document.createElement('aside');
    dr.className = 'drawer';
    dr.setAttribute('role', 'dialog');
    dr.setAttribute('aria-label', d.title);
    const close = () => { bg.remove(); dr.remove(); };
    bg.addEventListener('click', close);
    document.body.append(bg, dr);
    mount(dr, html`
      <div class="row spread"><h2 class="serif" style="font-size:26px;font-weight:500">${d.title}</h2><button class="btn small" data-x>Close</button></div>
      <p class="muted mono" style="font-size:12.5px;margin:6px 0 14px">${d.filename} · ${fmtBytes(d.size)} · v${d.version} · ${d.chunk_count} sections</p>
      ${d.error ? html`<p class="hint bad" style="margin-bottom:12px">${d.error}</p>` : ''}
      ${app.isAdmin ? html`<div class="stack" style="margin-bottom:16px">
        <label class="field" style="margin:0"><span>Title</span><input type="text" id="d-title" value="${d.title}" maxlength="160"></label>
        <label class="field" style="margin:0"><span>Visible to</span><select id="d-access">${['public', 'staff', 'private'].map((a) => html`<option value="${a}" ${a === d.access ? 'selected' : ''}>${ACCESS_LABEL[a]}</option>`)}</select><small>Applies to search immediately.</small></label>
        <div class="row"><button class="btn primary" id="d-save">Save</button><button class="btn" id="d-replace">Upload new version</button><button class="btn danger" id="d-del">Delete</button><input type="file" id="d-file" hidden></div></div>` : ''}
      <h3 style="margin-bottom:8px">Indexed sections</h3>
      ${chunks.map((c) => html`<div class="chunk ${c.suspicious ? 'flag' : ''}"><div class="meta">${c.heading ? html`<span>${c.heading}</span>` : ''}${c.page ? html`<span>page ${c.page}</span>` : ''}<span>${c.tokens} tokens</span>${c.suspicious ? html`<span class="chip bad">withheld: looks like an instruction</span>` : ''}</div>${c.text}</div>`)}`);
    dr.querySelector('[data-x]').addEventListener('click', close);
    $('#d-save', dr)?.addEventListener('click', async () => { await api(`/api/admin/documents/${id}`, { method: 'PATCH', body: { title: $('#d-title', dr).value, access: $('#d-access', dr).value } }); toast('Saved'); close(); load(); });
    $('#d-del', dr)?.addEventListener('click', async () => { if (confirm(`Delete "${d.title}" and all its indexed text?`)) { await api(`/api/admin/documents/${id}`, { method: 'DELETE' }); toast('Deleted'); close(); load(); } });
    $('#d-replace', dr)?.addEventListener('click', () => $('#d-file', dr).click());
    $('#d-file', dr)?.addEventListener('change', async (e) => {
      const f = e.target.files[0];
      if (!f) return;
      try { await api(`/api/admin/documents/${id}`, { method: 'PUT', raw: f, headers: { 'x-filename': encodeURIComponent(f.name), 'x-access': $('#d-access', dr).value, 'x-title': encodeURIComponent($('#d-title', dr).value) } }); toast('New version indexed'); }
      catch (err) { toast(err.message, 'err'); }
      close(); load();
    });
  }

  on(el, 'click', '[data-tab]', (b) => { tab = b.dataset.tab; draw(); });
  on(el, 'click', '[data-doc]', (r) => openDoc(r.dataset.doc));
  on(el, 'click', '#drop', () => $('#file', el).click());
  on(el, 'change', '#file', (i) => upload([...i.files]));
  on(el, 'click', '#reindex', async () => { const r = await api('/api/admin/knowledge/reindex', { method: 'POST', body: {} }); toast(`Re-indexed ${r.ok} document(s), ${r.failed} failed`, r.failed ? 'err' : 'ok'); load(); });
  on(el, 'click', '#samples', async (b) => { b.disabled = true; try { const r = await api('/api/admin/knowledge/samples', { method: 'POST', body: {} }); toast(`Loaded ${r.added} sample documents`); } catch (e) { toast(e.message, 'err'); } load(); });
  el.addEventListener('dragover', (e) => { if ($('#drop', el)) { e.preventDefault(); $('#drop', el).classList.add('over'); } });
  el.addEventListener('dragleave', () => $('#drop', el)?.classList.remove('over'));
  el.addEventListener('drop', (e) => { if ($('#drop', el)) { e.preventDefault(); $('#drop', el).classList.remove('over'); upload([...e.dataTransfer.files]); } });
  el.addEventListener('submit', async (e) => {
    if (e.target.id !== 'inspect') return;
    e.preventDefault();
    const r = await api('/api/admin/retrieval', { method: 'POST', body: { query: $('#iq', el).value, clearance: $('#ic', el).value } });
    mount($('#iresult', el), html`
      <p class="hint ${r.relevant ? 'ok' : 'warn'}" style="margin-bottom:12px">${r.relevant ? 'Relevant: the assistant would answer from these passages.' : 'Below the relevance gate: the assistant would say it does not know and offer a person.'} Best coverage <b>${r.confidence}</b> / threshold <b>${r.threshold}</b>.</p>
      ${r.hits.length ? r.hits.map((h, i) => html`<div class="hit"><div class="row spread"><b>${i + 1}. ${h.title}</b><span class="chip ${h.coverage >= r.threshold ? 'ok' : ''}">coverage ${h.coverage.toFixed(2)}</span></div>
        <div class="muted" style="font-size:12.5px">${[h.heading, h.page ? `page ${h.page}` : ''].filter(Boolean).join(' · ')}</div><div>${h.text}</div><div class="score"><span>rank score ${h.score.toFixed(4)}</span><span>cosine ${h.cosine.toFixed(2)}</span></div></div>`) : html`<p class="empty">No passages matched.</p>`}`);
  });
  await load();
  void fmtNum;
}
