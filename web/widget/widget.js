/* Askbase widget loader. Usage:
   <script src="https://YOUR-HOST/widget.js" data-key="pk_..." async></script>
   The chat itself runs in an iframe served by Askbase, so host-page CSS and scripts cannot reach it. */
(() => {
  const script = document.currentScript;
  const key = script?.dataset.key;
  if (!key || window.Askbase) return;
  const base = new URL(script.src).origin;

  fetch(`${base}/api/widget/config?key=${encodeURIComponent(key)}`)
    .then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
    .then((cfg) => start(cfg))
    .catch((err) => console.warn('Askbase widget not started:', err.message));

  function start(cfg) {
    const { color, position, launcherLabel } = cfg.brand;
    const host = document.createElement('div');
    host.setAttribute('data-askbase', '');
    const root = host.attachShadow({ mode: 'closed' });
    const side = position === 'left' ? 'left' : 'right';
    root.innerHTML = `
      <style>
        :host { all: initial; }
        .wrap { position: fixed; ${side}: 20px; bottom: 20px; z-index: 2147483000; font-family: ui-sans-serif, system-ui, sans-serif; }
        button.launch { display: flex; align-items: center; gap: 9px; border: 0; cursor: pointer; background: ${color}; color: #1a0a04; font: 600 15px/1 inherit; padding: 14px 18px; border-radius: 999px; box-shadow: 0 10px 30px -8px rgba(0,0,0,.35); }
        button.launch:focus-visible { outline: 3px solid #14161c; outline-offset: 3px; }
        button.launch svg { width: 20px; height: 20px; }
        .panel { position: absolute; ${side}: 0; bottom: 64px; width: 384px; height: min(640px, calc(100vh - 110px)); border-radius: 18px; overflow: hidden; box-shadow: 0 24px 60px -12px rgba(0,0,0,.4); border: 1px solid rgba(0,0,0,.08); background: #fff; display: none; }
        .panel.open { display: block; }
        iframe { width: 100%; height: 100%; border: 0; display: block; }
        @media (max-width: 520px) { .panel { position: fixed; inset: 0; width: 100%; height: 100%; border-radius: 0; } .wrap.open button.launch { display: none; } }
      </style>
      <div class="wrap">
        <div class="panel" role="dialog" aria-label="${escapeAttr(cfg.brand.title)}"></div>
        <button class="launch" type="button" aria-expanded="false">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.6A8 8 0 1 1 21 12Z"/></svg>
          <span>${escapeText(launcherLabel)}</span>
        </button>
      </div>`;
    const wrap = root.querySelector('.wrap');
    const panel = root.querySelector('.panel');
    const btn = root.querySelector('button.launch');
    let frame;

    const toggle = (open) => {
      const next = open ?? !panel.classList.contains('open');
      if (next && !frame) {
        frame = document.createElement('iframe');
        frame.title = cfg.brand.title;
        frame.src = `${base}/widget/frame.html?key=${encodeURIComponent(key)}`;
        frame.allow = 'clipboard-write';
        panel.append(frame);
      }
      panel.classList.toggle('open', next);
      wrap.classList.toggle('open', next);
      btn.setAttribute('aria-expanded', String(next));
    };
    btn.addEventListener('click', () => toggle());
    addEventListener('message', (e) => { if (e.origin === base && e.data === 'askbase:close') toggle(false); });
    addEventListener('keydown', (e) => { if (e.key === 'Escape' && panel.classList.contains('open')) { toggle(false); btn.focus(); } });
    document.body.append(host);
    window.Askbase = { open: () => toggle(true), close: () => toggle(false) };
  }

  function escapeText(s) { return String(s).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]); }
  function escapeAttr(s) { return escapeText(s).replace(/"/g, '&quot;'); }
})();
