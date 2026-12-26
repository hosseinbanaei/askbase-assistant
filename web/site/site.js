import { api, $, $$ } from '/shared/ui.js';

const cfg = await api('/api/public/config').catch(() => ({}));
const host = $('#frameHost');

if (cfg.demoWidgetKey) {
  const frame = document.createElement('iframe');
  frame.title = 'Askbase live demo chat';
  frame.src = `/widget/frame.html?key=${encodeURIComponent(cfg.demoWidgetKey)}`;
  host.replaceChildren(frame);
  // Clicking a suggested question types it into the live chat.
  $$('.tries li').forEach((li) => li.addEventListener('click', () => {
    const doc = frame.contentDocument;
    const input = doc?.getElementById('text');
    if (!input) return;
    input.value = li.textContent;
    doc.getElementById('composer').requestSubmit();
    frame.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }));
} else {
  host.innerHTML = '<p class="muted">The demo workspace has not been seeded. Run <code>npm run seed</code> and reload.</p>';
}

if (cfg.demoAdmin) {
  const btn = $('#enterDemo');
  btn.hidden = false;
  btn.addEventListener('click', async () => {
    await api('/api/demo/session', { method: 'POST' });
    location.href = '/app/';
  });
}
const note = $('#demoNote');
note.textContent = cfg.llmProviders?.length
  ? `Language model providers configured: ${cfg.llmProviders.join(', ')}.`
  : 'Running in demo mode: answers are assembled from your documents by a deterministic extractive adapter. Connect a provider in the console for fluent language-model answers.';
