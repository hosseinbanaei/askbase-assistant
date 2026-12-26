// The only integration a customer needs is this snippet; the demo site injects it with the demo workspace key.
const cfg = await fetch('/api/public/config').then((r) => r.json());
if (cfg.demoWidgetKey) {
  const s = document.createElement('script');
  s.src = '/widget.js';
  s.dataset.key = cfg.demoWidgetKey;
  s.async = true;
  document.body.append(s);
} else {
  document.querySelector('.help p').textContent = 'The demo workspace has not been seeded yet. Run "npm run seed" and reload.';
}
document.getElementById('open').addEventListener('click', () => window.Askbase?.open());
