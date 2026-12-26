import { api, $, $$ } from '/shared/ui.js';

const form = $('#form');
const cfg = await api('/api/public/config').catch(() => ({ signup: false }));
if (!cfg.signup) $('#err').textContent = 'Workspace creation is disabled on this deployment. Ask the administrator for an invitation.';

function show(step) {
  $$('.stepbox[data-step]').forEach((b) => { b.hidden = b.dataset.step !== String(step); });
  $$('.steps li').forEach((li, i) => li.classList.toggle('on', i < step));
}
const slugify = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
form.company.addEventListener('input', () => { if (!form.slug.dataset.touched) form.slug.value = slugify(form.company.value); });
form.slug.addEventListener('input', () => { form.slug.dataset.touched = '1'; });

$('[data-next]').addEventListener('click', () => {
  $('#err').textContent = '';
  for (const f of ['company', 'slug', 'ownerName', 'email', 'password']) {
    if (!form[f].checkValidity()) { form[f].reportValidity(); return; }
  }
  show(2);
});
$('[data-back]').addEventListener('click', () => show(1));
form.addEventListener('submit', async (e) => {
  e.preventDefault();
  const v = Object.fromEntries(new FormData(form));
  $('#err').textContent = '';
  const btn = form.querySelector('[type=submit]');
  btn.disabled = true;
  btn.textContent = 'Setting up…';
  try {
    await api('/api/signup', { method: 'POST', body: { ...v, sampleData: v.sampleData === 'true' } });
    form.hidden = true;
    $('#done').hidden = false;
    $$('.steps li').forEach((li) => li.classList.add('on'));
  } catch (err) {
    $('#err').textContent = err.message;
    btn.disabled = false;
    btn.textContent = 'Create workspace';
  }
});
