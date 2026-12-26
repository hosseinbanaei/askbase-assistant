import { html, raw, esc } from '/shared/ui.js';

/** Grouped bar chart as inline SVG. rows: [{label, a, b}] where b is drawn in front of a. */
export function barChart(rows, { aLabel = 'Questions', bLabel = 'Answered from sources' } = {}) {
  if (!rows.length) return html`<p class="empty">No activity in this period yet.</p>`;
  const W = 640, H = 190, pad = { l: 30, b: 22, t: 8 };
  const max = Math.max(1, ...rows.map((r) => r.a));
  const bw = (W - pad.l) / rows.length;
  const y = (v) => pad.t + (H - pad.t - pad.b) * (1 - v / max);
  const grid = [0, 0.5, 1].map((t) => `<line x1="${pad.l}" x2="${W}" y1="${y(max * t)}" y2="${y(max * t)}" stroke="#e0d9ca"/><text x="0" y="${y(max * t) + 4}">${Math.round(max * t)}</text>`).join('');
  const bars = rows.map((r, i) => {
    const x = pad.l + i * bw + bw * 0.18, w = bw * 0.64;
    return `<g><title>${esc(r.label)}: ${r.a} questions, ${r.b} answered from sources</title>
      <rect x="${x}" y="${y(r.a)}" width="${w}" height="${H - pad.b - y(r.a)}" rx="3" fill="#14161c"/>
      <rect x="${x}" y="${y(r.b)}" width="${w}" height="${H - pad.b - y(r.b)}" rx="3" fill="#ff6b3d"/>
      ${rows.length <= 16 || i % 3 === 0 ? `<text x="${x + w / 2}" y="${H - 6}" text-anchor="middle">${esc(r.label.slice(5))}</text>` : ''}</g>`;
  }).join('');
  return html`<svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="${aLabel} and ${bLabel} per day">${raw(grid + bars)}</svg>
    <div class="legend"><span><i style="background:#14161c"></i>${aLabel}</span><span><i style="background:#ff6b3d"></i>${bLabel}</span></div>`;
}

export function hbars(items, { total } = {}) {
  const max = total ?? Math.max(1, ...items.map((i) => i.n));
  if (!items.length) return html`<p class="empty">Nothing yet.</p>`;
  return html`<div class="list-bars">${items.map((i) => html`<div class="lb"><span><span>${i.label}</span><b>${i.n}</b></span><div class="meter"><i style="width:${Math.round((i.n / max) * 100)}%"></i></div></div>`)}</div>`;
}
