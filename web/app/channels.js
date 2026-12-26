import { api, html, mount, $, on, toast, esc } from '/shared/ui.js';

export default async function (el, app) {
  let { settings: s } = await api('/api/admin/settings');
  const ch = await api('/api/admin/channels');
  let tab = 'widget';

  function preview() {
    const b = readBrand();
    mount($('#pv', el), html`<div class="pv-panel ${b.theme === 'dark' ? 'dark' : ''}"><div class="pv-top">${b.title}</div><div class="pv-body"><div class="bubble assistant">${b.welcome}</div>${b.suggestions.map((q) => html`<span class="chip" style="justify-self:start;border:1px solid var(--line-strong);background:var(--surface)">${q}</span>`)}</div></div>
      <div class="pv-launch" style="background:${b.color};justify-self:${b.position === 'left' ? 'start' : 'end'}">${b.launcherLabel}</div>`);
  }
  const readBrand = () => ({
    title: $('#b-title', el)?.value ?? s.brand.title, welcome: $('#b-welcome', el)?.value ?? s.brand.welcome, color: $('#b-color', el)?.value ?? s.brand.color,
    launcherLabel: $('#b-label', el)?.value ?? s.brand.launcherLabel, position: $('#b-pos', el)?.value ?? s.brand.position, theme: $('#b-theme', el)?.value ?? s.brand.theme,
    suggestions: ($('#b-sug', el)?.value ?? s.brand.suggestions.join('\n')).split('\n').map((x) => x.trim()).filter(Boolean).slice(0, 4),
  });

  function draw() {
    const tg = ch.telegram;
    mount(el, html`
      <div class="page-head"><div><h1>Channels</h1><p>Where visitors reach your assistant.</p></div></div>
      <div class="tabs" role="tablist">${[['widget', 'Website widget'], ['telegram', 'Telegram bot'], ['miniapp', 'Mini App']].map(([id, l]) => html`<button role="tab" data-tab="${id}" class="${tab === id ? 'on' : ''}">${l}</button>`)}</div>
      ${tab === 'widget' ? html`
        <div class="grid g2"><div class="stack">
          <div class="card"><h3>Embed on your website</h3><p class="muted" style="font-size:13.5px;margin-bottom:10px">Paste before the closing body tag. The chat runs in an isolated frame.</p><pre class="code">${ch.snippet}</pre><div class="row" style="margin-top:10px"><button class="btn small" id="copy">Copy snippet</button><a class="btn small" href="/demo/" target="_blank" rel="noopener">See it on the demo storefront</a></div></div>
          <div class="card"><h3>Appearance</h3>
            <label class="field"><span>Title</span><input type="text" id="b-title" value="${s.brand.title}" maxlength="80" ${app.isAdmin ? '' : 'disabled'}></label>
            <label class="field"><span>Welcome message</span><textarea id="b-welcome" maxlength="400" ${app.isAdmin ? '' : 'disabled'}>${s.brand.welcome}</textarea></label>
            <label class="field"><span>Suggested questions (one per line, up to 4)</span><textarea id="b-sug" rows="4" ${app.isAdmin ? '' : 'disabled'}>${s.brand.suggestions.join('\n')}</textarea></label>
            <div class="row"><label class="field"><span>Color</span><input type="color" id="b-color" value="${s.brand.color}" ${app.isAdmin ? '' : 'disabled'}></label>
              <label class="field"><span>Button label</span><input type="text" id="b-label" value="${s.brand.launcherLabel}" maxlength="20" ${app.isAdmin ? '' : 'disabled'}></label>
              <label class="field"><span>Position</span><select id="b-pos" ${app.isAdmin ? '' : 'disabled'}><option value="right" ${s.brand.position === 'right' ? 'selected' : ''}>Right</option><option value="left" ${s.brand.position === 'left' ? 'selected' : ''}>Left</option></select></label>
              <label class="field"><span>Theme</span><select id="b-theme" ${app.isAdmin ? '' : 'disabled'}><option value="light" ${s.brand.theme === 'light' ? 'selected' : ''}>Light</option><option value="dark" ${s.brand.theme === 'dark' ? 'selected' : ''}>Dark</option></select></label></div>
            <label class="toggle"><input type="checkbox" id="w-on" ${s.channels.widget.enabled ? 'checked' : ''} ${app.isAdmin ? '' : 'disabled'}> Widget enabled</label>
            <label class="field" style="margin-top:8px"><span>Allowed websites (one origin per line)</span><textarea id="w-origins" rows="3" placeholder="https://www.example.com" ${app.isAdmin ? '' : 'disabled'}>${s.channels.widget.allowedOrigins.join('\n')}</textarea><small>Empty allows any site. Listed sites are also the only ones allowed to frame the chat.</small></label>
            <label class="toggle"><input type="checkbox" id="h-on" ${s.handoff.enabled ? 'checked' : ''} ${app.isAdmin ? '' : 'disabled'}> Offer human handoff</label>
            <label class="toggle"><input type="checkbox" id="h-lead" ${s.handoff.offerLeadCapture ? 'checked' : ''} ${app.isAdmin ? '' : 'disabled'}> Offer lead capture form</label>
            ${app.isAdmin ? html`<button class="btn primary" id="save-w" style="margin-top:10px">Save widget settings</button>` : ''}</div></div>
          <div><div class="preview" id="pv" aria-label="Widget preview"></div></div></div>` : ''}
      ${tab === 'telegram' ? html`<div class="grid g2">
        <div class="card"><h3>Telegram bot ${tg.botConfigured ? html`<span class="chip ok">connected</span>` : html`<span class="chip warn">not configured</span>`}</h3>
          ${tg.botConfigured ? html`<p>The bot runs in <b>${tg.mode}</b> mode and serves this workspace.</p>${tg.mode === 'webhook' ? html`<p class="muted" style="font-size:13.5px;margin-top:8px">Webhook URL: <span class="mono">${tg.webhookUrl}</span> (secret header ${tg.webhookSecretSet ? 'set' : 'MISSING'}).</p>` : ''}` : html`<p class="hint">No bot token is configured on the server, so the bot is off. Nothing was sent to Telegram.</p>`}
          <label class="toggle" style="margin-top:10px"><input type="checkbox" id="t-on" ${s.channels.telegram.enabled ? 'checked' : ''} ${app.isAdmin ? '' : 'disabled'}> Bot answers messages</label>
          <label class="field"><span>/start message</span><textarea id="t-welcome" maxlength="400" ${app.isAdmin ? '' : 'disabled'}>${s.channels.telegram.welcome}</textarea></label>
          ${app.isAdmin ? html`<button class="btn primary" id="save-t">Save</button>` : ''}</div>
        <div class="card"><h3>Set up</h3><ol style="padding-left:18px;display:grid;gap:8px;margin:0;color:var(--ink-2);font-size:14px">
          <li>Create a bot with <b>@BotFather</b> and copy the token.</li><li>Set <span class="mono">TELEGRAM_BOT_TOKEN</span> (and for webhooks <span class="mono">TELEGRAM_WEBHOOK_SECRET</span>, <span class="mono">TELEGRAM_MODE=webhook</span>) on the server, then restart.</li>
          <li>Webhook mode: register <span class="mono">${tg.webhookUrl}</span> with <span class="mono">setWebhook</span> and the same secret. Polling mode needs no public URL.</li><li>Use /setmenubutton in BotFather to open the Mini App at <span class="mono">${ch.miniappUrl}</span> (HTTPS required).</li></ol>
          ${app.isAdmin ? html`<h3 style="margin-top:18px">Employee access</h3><p class="muted" style="font-size:13.5px;margin-bottom:8px">Employees send <span class="mono">/link CODE</span> to the bot to include staff-only documents in their answers.</p><button class="btn" id="code">Generate a 15 minute code</button><div id="codeOut" style="margin-top:10px"></div>` : ''}</div></div>` : ''}
      ${tab === 'miniapp' ? html`<div class="grid g2"><div class="card"><h3>Telegram Mini App</h3><p>Opens inside Telegram: chat, knowledge search, callback request and human handoff.</p>
        <p style="margin-top:10px">URL: <span class="mono">${ch.miniappUrl}</span></p>
        <label class="toggle" style="margin-top:10px"><input type="checkbox" id="m-on" ${s.channels.miniapp.enabled ? 'checked' : ''} ${app.isAdmin ? '' : 'disabled'}> Mini App enabled</label>
        ${app.isAdmin ? html`<button class="btn primary" id="save-m" style="margin-top:8px">Save</button>` : ''}
        <p class="hint" style="margin-top:14px">Sessions are created from Telegram's signed launch data, validated on the server with the bot token. Without a bot token, the page runs in a clearly labelled local preview.</p></div>
        <div class="card"><h3>Try it</h3><p class="muted" style="font-size:13.5px;margin-bottom:12px">Open the Mini App in a browser tab (preview mode outside Telegram).</p><a class="btn ember" href="/miniapp/" target="_blank" rel="noopener">Open Mini App preview</a></div></div>` : ''}`);
    if (tab === 'widget') preview();
  }

  const save = async (patch, msg = 'Saved') => { try { const r = await api('/api/admin/settings', { method: 'PUT', body: patch }); s = r.settings; toast(msg); } catch (e) { toast(e.message, 'err'); } };
  on(el, 'click', '[data-tab]', (b) => { tab = b.dataset.tab; draw(); });
  on(el, 'input', '#b-title, #b-welcome, #b-sug, #b-color, #b-label, #b-pos, #b-theme', preview);
  on(el, 'change', '#b-pos, #b-theme', preview);
  on(el, 'click', '#copy', async () => { await navigator.clipboard.writeText(ch.snippet); toast('Snippet copied'); });
  on(el, 'click', '#save-w', () => save({ brand: readBrand(), channels: { widget: { enabled: $('#w-on', el).checked, allowedOrigins: $('#w-origins', el).value.split('\n').map((x) => x.trim()).filter(Boolean) } }, handoff: { enabled: $('#h-on', el).checked, offerLeadCapture: $('#h-lead', el).checked } }));
  on(el, 'click', '#save-t', () => save({ channels: { telegram: { enabled: $('#t-on', el).checked, welcome: $('#t-welcome', el).value } } }));
  on(el, 'click', '#save-m', () => save({ channels: { miniapp: { enabled: $('#m-on', el).checked } } }));
  on(el, 'click', '#code', async () => { const r = await api('/api/admin/channels/telegram-link-code', { method: 'POST', body: {} }); mount($('#codeOut', el), html`<pre class="code">/link ${r.code}</pre><p class="muted" style="font-size:12.5px">Valid for ${r.expiresInMinutes} minutes. Treat it like a password.</p>`); });
  draw();
  void esc;
}
