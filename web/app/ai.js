import { api, html, mount, $, on, toast } from '/shared/ui.js';

export default async function (el) {
  let { settings: s, providers, embedder } = await api('/api/admin/settings');
  let chain = [...s.ai.providers];
  const DESC = { demo: 'Built-in deterministic extractive adapter. Always available, no key, limited fluency.', openai: 'OpenAI-compatible endpoint (OpenAI, Azure, OpenRouter, Ollama, vLLM). Key from OPENAI_API_KEY.', anthropic: 'Anthropic Messages API. Key from ANTHROPIC_API_KEY.' };

  function draw() {
    const rest = providers.filter((p) => !chain.includes(p.id));
    mount(el, html`
      <div class="page-head"><div><h1>AI configuration</h1><p>Providers, retrieval and answer behaviour. API keys are read from server environment variables and never shown here.</p></div><div class="actions"><button class="btn primary" id="save">Save changes</button></div></div>
      <div class="grid g2">
        <div class="card"><h3>Provider chain <small>first one that works answers</small></h3>
          <div class="chain">${chain.map((id, i) => { const p = providers.find((x) => x.id === id); return html`<div class="chain-item"><span class="n">${i + 1}</span><div style="flex:1"><b>${id}</b> ${p.configured ? html`<span class="chip ok">configured</span>` : html`<span class="chip bad">no key set</span>`}<div class="muted" style="font-size:12.5px">${DESC[id]}${p.model ? ` · model ${p.model}` : ''}</div></div>
            <button class="btn small ghost" data-up="${i}" ${i === 0 ? 'disabled' : ''} aria-label="Move up">↑</button><button class="btn small ghost" data-down="${i}" ${i === chain.length - 1 ? 'disabled' : ''} aria-label="Move down">↓</button><button class="btn small ghost" data-rm="${i}" ${chain.length === 1 ? 'disabled' : ''} aria-label="Remove">✕</button></div>`; })}</div>
          ${rest.length ? html`<div class="row" style="margin-top:12px"><span class="muted">Add:</span>${rest.map((p) => html`<button class="btn small" data-add="${p.id}">${p.id}</button>`)}</div>` : ''}
          ${chain.every((id) => id === 'demo') ? html`<p class="hint" style="margin-top:12px">Demo mode: answers are extracted from your documents, not written by a language model. Set OPENAI_API_KEY or ANTHROPIC_API_KEY on the server and add that provider above for fluent answers. If a provider fails, the next one in the chain answers.</p>` : ''}</div>
        <div class="card"><h3>Embeddings</h3>
          <label class="field"><span>Embedding model</span><select id="emb"><option value="local" ${s.ai.embeddings === 'local' ? 'selected' : ''}>Local hashed features (offline, lexical)</option><option value="openai" ${s.ai.embeddings === 'openai' ? 'selected' : ''}>OpenAI-compatible embeddings (semantic)</option></select><small>Active model: <span class="mono">${embedder}</span>. After changing it, re-index from the Knowledge page; until then search finds nothing.</small></label>
          <h3 style="margin-top:18px">Persona</h3>
          <label class="field"><span>System instruction</span><textarea id="persona" maxlength="600" rows="4">${s.ai.persona}</textarea><small>Tone and role only. Grounding and safety rules are fixed and cannot be removed here.</small></label></div>
        <div class="card"><h3>Retrieval</h3>
          ${[['topK', 'Passages retrieved', 1, 10, 1], ['maxContextTokens', 'Context limit (tokens)', 500, 8000, 100], ['historyTurns', 'Conversation turns remembered', 0, 20, 1], ['minCoverage', 'Relevance strictness', 0.2, 1, 0.05]].map(([k, label, min, max, step]) => html`
            <div class="field"><span>${label}</span><div class="range"><input type="range" id="r-${k}" aria-label="${label}" min="${min}" max="${max}" step="${step}" value="${s.ai[k]}"><b id="v-${k}">${s.ai[k]}</b></div>${k === 'minCoverage' ? html`<small>Higher means the assistant declines more often instead of risking an unsupported answer.</small>` : ''}</div>`)}
          <div class="field"><span>Temperature</span><div class="range"><input type="range" id="r-temperature" aria-label="Temperature" min="0" max="1" step="0.05" value="${s.ai.temperature}"><b id="v-temperature">${s.ai.temperature}</b></div></div></div>
        <div class="card"><h3>Fixed safeguards</h3><ul style="margin:0;padding-left:18px;color:var(--ink-2);display:grid;gap:6px;font-size:14px"><li>Answers must cite sources; citations are rebuilt server-side and uncited answers are rejected.</li><li>Nothing is sent to a model when retrieval finds no relevant passage.</li><li>Documents and questions are treated as untrusted data; instruction-like passages are withheld.</li><li>Links not present in the sources are removed from answers.</li><li>Document access levels are enforced before search.</li></ul></div>
      </div>`);
  }
  on(el, 'click', '[data-up]', (b) => { const i = Number(b.dataset.up); [chain[i - 1], chain[i]] = [chain[i], chain[i - 1]]; draw(); });
  on(el, 'click', '[data-down]', (b) => { const i = Number(b.dataset.down); [chain[i + 1], chain[i]] = [chain[i], chain[i + 1]]; draw(); });
  on(el, 'click', '[data-rm]', (b) => { chain.splice(Number(b.dataset.rm), 1); draw(); });
  on(el, 'click', '[data-add]', (b) => { chain.push(b.dataset.add); draw(); });
  on(el, 'input', 'input[type=range]', (r) => { $(`#v-${r.id.slice(2)}`, el).textContent = r.value; });
  on(el, 'click', '#save', async () => {
    const num = (k) => Number($(`#r-${k}`, el).value);
    try {
      const r = await api('/api/admin/settings', { method: 'PUT', body: { ai: { providers: chain, embeddings: $('#emb', el).value, persona: $('#persona', el).value, topK: num('topK'), maxContextTokens: num('maxContextTokens'), historyTurns: num('historyTurns'), minCoverage: num('minCoverage'), temperature: num('temperature') } } });
      s = r.settings;
      toast(r.reindexNeeded ? 'Saved. Embedding model changed: re-index on the Knowledge page.' : 'Saved', r.reindexNeeded ? 'err' : 'ok');
    } catch (e) { toast(e.message, 'err'); }
  });
  draw();
}
