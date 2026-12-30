// Carbon Proxy dashboard. Four pages in one document, switched by the URL hash.
// Each page fetches only what it shows; live power and the balance are shared.

// -- Settings --
const LIVE_MS = 1000;
const DATA_MS = 30000;
const FULL_RELOAD_MS = 3600000;     // see loadDaily
const POWER_SPAN_MS = 180000;      // time across the live graph
const FRAME_MS = 33;
const PAGE_SIZE = 50;
const HEATMAP_WEEKS = 53;
const WEEKLY_AFTER_DAYS = 92;      // longer periods are drawn as weekly bars
const IDLE_DAYS = 30;
const NEW_KEY_HOURS = 24;
const SEARCH_ABOVE = 8;             // keys before the search box appears
const KEYS_PER_PAGE = 8;
const ADMIN_KEY = 'offset_api_key'; // localStorage name, kept from earlier versions

// Checked for color-blind separation on the card color. Any further sources
// share OTHER_COLOR rather than getting a hue that looks like one of these.
const SOURCE_COLORS = ['#3987e5', '#c98500', '#9085e9', '#e76624', '#00a888'];
const OTHER_COLOR = '#8a8a8a';
const OTHER = 'Other';
const CARD = '#212121';
const LIME = '#bffb4f';
const MUTED = '#a3a3a3';
const TEXT = '#ececec';

const RANGES = [['today', 'Today'], ['7d', '7D'], ['30d', '30D'], ['all', 'All']];
const RANGE_DAYS = { today: 1, '7d': 7, '30d': 30 };
const METRICS = {
  co2: { name: 'CO2', of: (r) => r.co2_kg * 1000, text: (v) => mass(v) },
  tokens: { name: 'Tokens', of: (r) => r.total_tokens, text: (v) => count(v) },
  requests: { name: 'Requests', of: (r) => r.requests, text: (v) => v.toLocaleString() },
};
// Everyday comparisons for the chosen period; one is shown at a time.
const COMPARISONS = [
  ['km_driven', 'Same as driving', 'km'], ['coffee_cups', 'Same as making', 'coffees'],
  ['smartphone_charges', 'Same as', 'phone charges'], ['streaming_hours', 'Same as streaming', 'hours'],
  ['kettle_boils', 'Same as', 'kettle boils'], ['google_searches', 'Same as', 'web searches'],
  ['laundry_loads', 'Same as', 'laundry loads'], ['beef_burgers', 'Same as', 'beef burgers'],
  ['flights_la_nyc', 'Same as', 'LA-NYC flights'], ['trees_to_offset_yearly', 'A year of growth for', 'trees'],
];

// -- State --
const state = {
  view: '', range: 'today', source: '', model: '', page: 0, metric: 'co2', daily: 'chart',
  sources: [], keyless: new Set(), colors: new Map(), models: [], rows: [], rowsAt: 0, today: null, history: [], balance: null, auto: null,
  keys: [], keyDetail: null, keyId: null, keyScope: 'active', keyPage: 0, newKeyId: null, renaming: false, tick: 0,
};
const power = [];
const charts = {};

// -- Small helpers --
const $ = (id) => document.getElementById(id);
const all = (sel) => [...document.querySelectorAll(sel)];
const put = (attr, text) => all(`[data-${attr}]`).forEach((el) => { el.textContent = text; });
function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}
function safeUrl(u) {
  try { const x = new URL(u); return /^https?:$/.test(x.protocol) ? x.href : ''; } catch (e) { return ''; }
}
function stored(name, allowed, fallback) {
  const v = localStorage.getItem(name);
  return allowed.includes(v) ? v : fallback;
}
const dot = (color) => `<i class="dot" style="background:${color}"></i>`;

// -- Formatting --
const compact = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 });
const count = (n) => compact.format(n || 0);
function massParts(g) {
  const a = Math.abs(g || 0);
  if (a >= 999500) return [(a / 1e6).toFixed(1), 't'];
  if (a >= 999.5) return [(a / 1000).toFixed(a >= 99950 ? 0 : a < 9995 ? 2 : 1), 'kg'];
  if (a >= 9.95 || a === 0) return [a.toFixed(0), 'g'];
  return [a >= 0.995 ? a.toFixed(1) : a < 0.005 ? '<0.01' : a.toFixed(2), 'g'];
}
const mass = (g) => massParts(g).join(' ');
// One request is often a few milligrams, so tables of requests keep 3 decimals.
const requestMass = (g) => (g >= 100 ? mass(g) : g > 0 && g < 0.0005 ? '<0.001 g' : `${g.toFixed(3)} g`);
// For round amounts: "2 kg", not "2.00 kg".
const tidy = (s) => s.replace(/(\.\d*?)0+(?= |$)/, '$1').replace(/\.(?= |$)/, '');
function energyParts(kwh) {
  if (kwh >= 0.1) return [kwh >= 99.95 ? kwh.toFixed(0) : kwh.toFixed(kwh < 1 ? 2 : 1), 'kWh'];
  return [(kwh * 1000).toFixed(kwh * 1000 >= 9.95 || !kwh ? 0 : 1), 'Wh'];
}
const seconds = (ms) => (ms < 1000 ? `${Math.round(ms)} ms` : ms < 60000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.floor(ms / 60000)}m ${Math.round((ms % 60000) / 1000)}s`);
const money = (cents, currency = 'USD') => new Intl.NumberFormat('en-US', { style: 'currency', currency }).format((cents || 0) / 100);
const plural = (n, one, many = one + 's') => `${n.toLocaleString()} ${n === 1 ? one : many}`;
function clock(iso) {
  const d = new Date(iso);
  const time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  if (d.toDateString() === new Date().toDateString()) return time;
  return `${d.toLocaleDateString([], { month: 'short', day: 'numeric' })}, ${d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
}
const daysSince = (iso) => (iso ? (Date.now() - new Date(iso).getTime()) / 86400000 : Infinity);
function ago(iso) {
  if (!iso) return 'Never';
  const s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 60) return 'Just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} hr ago`;
  return `${plural(Math.floor(s / 86400), 'day')} ago`;
}

// -- Dates. Day keys are YYYY-MM-DD in the server's report timezone. --
const dayKey = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const fromKey = (k) => { const [y, m, d] = k.split('-').map(Number); return new Date(y, m - 1, d); };
const shiftDay = (k, n) => { const d = fromKey(k); d.setDate(d.getDate() + n); return dayKey(d); };
const todayKey = () => (state.today ? state.today.date : dayKey(new Date()));
const shortDay = (k) => fromKey(k).toLocaleDateString('en', { month: 'short', day: 'numeric' });
function dayList(first, last) {
  const out = [];
  for (let k = first; k <= last; k = shiftDay(k, 1)) out.push(k);
  return out;
}

// -- Fetching --
let failures = 0;
async function getJson(path, params = {}) {
  const qs = new URLSearchParams(Object.entries(params).filter(([, v]) => v !== '' && v != null));
  const r = await fetch(`/carbon/${path}${qs.size ? `?${qs}` : ''}`);
  if (!r.ok) throw new Error(`${path}: ${r.status}`);
  return r.json();
}

// The start of the chosen period: local midnight, so bars are whole days.
function rangeStart() {
  const days = RANGE_DAYS[state.range];
  if (!days) return null;
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - (days - 1));
  return d;
}
function filters(extra = {}) {
  const start = rangeStart();
  return { since: start ? start.toISOString() : '', source: state.source, ...extra };
}

// The stored admin key, or null. Background loads use this and never prompt.
const storedKey = () => (localStorage.getItem(ADMIN_KEY) || '').trim() || null;

async function askAdminKey() {
  const key = storedKey();
  if (key) return key;
  $('adminInput').value = '';
  if (await openDialog('adminDialog') !== 'save') return null;
  const entered = $('adminInput').value.trim();
  $('adminInput').value = '';
  if (entered) localStorage.setItem(ADMIN_KEY, entered);
  return entered || null;
}

// Call a management endpoint. Returns {ok, data, error}, or null if the user
// declined to give a key. A 401 means the stored key is wrong, so forget it.
async function admin(path, method = 'GET', body, { ask = true } = {}) {
  const key = ask ? await askAdminKey() : storedKey();
  if (!key) return null;
  const headers = { Authorization: `Bearer ${key}` };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  try {
    const r = await fetch(`/carbon/${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const data = await r.json().catch(() => ({}));
    if (r.status === 401) {
      localStorage.removeItem(ADMIN_KEY);
      return { ok: false, status: 401, error: 'That admin key was not accepted. Try again to enter a new one.' };
    }
    return { ok: r.ok, status: r.status, data, error: r.ok ? '' : (data.detail || data.message || `The server answered ${r.status}.`) };
  } catch (e) {
    return { ok: false, status: 0, error: 'Could not reach the server.' };
  }
}

// -- Messages and dialogs --
let toastTimer;
function toast(text, bad = false) {
  const el = $('toast');
  el.textContent = text;
  el.classList.toggle('bad', bad);
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, bad ? 7000 : 4000);
}
// Resolves with the dialog's return value ('' when cancelled or closed).
function openDialog(id) {
  const el = $(id);
  el.returnValue = '';
  el.showModal();
  return new Promise((resolve) => el.addEventListener('close', () => resolve(el.returnValue), { once: true }));
}
async function confirmAction(title, text, yes) {
  $('confirmTitle').textContent = title;
  $('confirmText').textContent = text;
  $('confirmYes').textContent = yes;
  return await openDialog('confirmDialog') === 'yes';
}
async function copyText(text, button, from) {
  try {
    await navigator.clipboard.writeText(text);
    const label = button.textContent;
    if (label === 'Copied') return;
    button.textContent = 'Copied';
    setTimeout(() => { button.textContent = label; }, 1500);
  } catch (e) {
    // No clipboard access: select it so the user can copy by hand.
    getSelection().selectAllChildren(from);
  }
}

// -- Source colors --
// The sources with the most CO2 over 90 days get a color. The choice is saved,
// so a source keeps its color for as long as it stays in that group.
function assignColors() {
  const since = shiftDay(todayKey(), -90);
  const totals = {};
  state.rows.filter((r) => r.date >= since).forEach((r) => { totals[r.source] = (totals[r.source] || 0) + r.co2_kg; });
  const top = Object.keys(totals).sort((a, b) => totals[b] - totals[a]).slice(0, SOURCE_COLORS.length);
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem('sourceColors')) || {}; } catch (e) { /* start over */ }
  const next = new Map();
  const free = new Set(SOURCE_COLORS);
  top.forEach((s) => { if (free.has(saved[s])) { next.set(s, saved[s]); free.delete(saved[s]); } });
  top.forEach((s) => { if (!next.has(s)) { const c = [...free][0]; next.set(s, c); free.delete(c); } });
  localStorage.setItem('sourceColors', JSON.stringify(Object.fromEntries(next)));
  // Fixed drawing order, so stacks do not reshuffle either.
  state.colors = new Map([...next].sort((a, b) => SOURCE_COLORS.indexOf(a[1]) - SOURCE_COLORS.indexOf(b[1])));
}
const noKeyTag = (source) => (state.keyless.has(source) ? '<span class="tag">No key</span>' : '');
const colorOf = (source) => state.colors.get(source) || OTHER_COLOR;

function legend(id, items, shape = 'dot') {
  $(id).innerHTML = items.map(([name, color]) => `<span><i class="${shape}" style="background:${color}"></i>${esc(name)}</span>`).join('');
}

// -- Charts --
const GRID = { color: '#2b2b2b', drawTicks: false };
const TICK_FONT = { size: 13 };
function chartOptions(text, stacked) {
  return {
    responsive: true, maintainAspectRatio: false, animation: false,
    interaction: { mode: 'index', intersect: false },
    plugins: {
      legend: { display: false },
      tooltip: {
        backgroundColor: '#101010', borderColor: '#454545', borderWidth: 1, padding: 12, boxPadding: 5, usePointStyle: true,
        filter: (item) => item.parsed.y > 0,
        itemSort: (a, b) => b.datasetIndex - a.datasetIndex,
        callbacks: {
          label: (item) => ` ${item.dataset.label}: ${text(item.parsed.y)}`,
          footer: (items) => (stacked && items.length > 1 ? `Total: ${text(items.reduce((n, i) => n + i.parsed.y, 0))}` : ''),
        },
      },
    },
    scales: {
      x: { stacked, grid: { display: false }, border: { color: '#333333' }, ticks: { color: MUTED, font: TICK_FONT, maxRotation: 0, autoSkipPadding: 14 } },
      y: { stacked, beginAtZero: true, grid: GRID, border: { display: false }, ticks: { color: MUTED, font: TICK_FONT, padding: 8, maxTicksLimit: 5, callback: (v) => (v === 0 ? '0' : tidy(text(v))) } },
    },
  };
}
function drawChart(id, type, labels, datasets, options) {
  if (charts[id]) {
    Object.assign(charts[id], { options });
    charts[id].data = { labels, datasets };
    charts[id].update();
  } else {
    charts[id] = new Chart($(id), { type, data: { labels, datasets }, options });
  }
}

// Stacked bars: one dataset per source, a gap between segments, and rounded
// corners on whichever segment ends up on top of each bar.
function stackedBars(id, days, rows, metric, { weekly = false } = {}) {
  const map = state.colors;
  const buckets = weekly ? [...new Set(days.map(weekStart))] : days;
  const at = new Map(buckets.map((k, i) => [k, i]));
  const series = new Map([...map.keys(), OTHER].map((s) => [s, Array(buckets.length).fill(0)]));
  for (const r of rows) {
    const i = at.get(weekly ? weekStart(r.date) : r.date);
    if (i !== undefined) series.get(map.has(r.source) ? r.source : OTHER)[i] += metric.of(r);
  }
  const used = [...series].filter(([, data]) => data.some((v) => v > 0));
  const top = buckets.map((_, i) => used.reduce((t, [, data], n) => (data[i] > 0 ? n : t), -1));
  const datasets = used.map(([label, data], n) => ({
    label, data, backgroundColor: colorOf(label), borderColor: CARD, borderSkipped: false,
    borderWidth: (c) => ({ top: top[c.dataIndex] > n ? 2 : 0, right: 0, bottom: 0, left: 0 }),
    borderRadius: (c) => (top[c.dataIndex] === n ? { topLeft: 4, topRight: 4 } : 0),
    categoryPercentage: 0.94, barPercentage: 0.86, maxBarThickness: 64,
  }));
  const options = chartOptions(metric.text, true);
  options.plugins.tooltip.callbacks.title = (items) => {
    if (!items.length) return '';
    const k = buckets[items[0].dataIndex];
    return weekly ? `Week of ${shortDay(k)}` : fromKey(k).toLocaleDateString('en', { weekday: 'short', month: 'short', day: 'numeric' });
  };
  const last = buckets.length - 1;
  options.scales.x.ticks.color = (c) => (c.index === last ? TEXT : MUTED);
  options.scales.x.ticks.callback = (_, i) => {
    if (weekly || i === 0 || buckets[i].endsWith('-01')) return shortDay(buckets[i]);
    return String(fromKey(buckets[i]).getDate());
  };
  drawChart(id, 'bar', buckets, datasets, options);
  return used.map(([s]) => [s, colorOf(s)]);
}
const weekStart = (k) => shiftDay(k, -((fromKey(k).getDay() + 6) % 7));

function renderHeatmap(rows, metric) {
  const CELL = 11; const GAP = 3; const LEFT = 30; const TOP = 16;
  const totals = {};
  rows.forEach((r) => { totals[r.date] = (totals[r.date] || 0) + metric.of(r); });
  const today = todayKey();
  // Columns are weeks from Sunday; the last column holds today.
  const start = shiftDay(today, -fromKey(today).getDay() - 7 * (HEATMAP_WEEKS - 1));
  const days = dayList(start, today);
  const max = Math.max(0, ...days.map((k) => totals[k] || 0));
  // Square root scale, so quiet days still show next to busy ones.
  const level = (v) => (v <= 0 ? 0 : Math.ceil(4 * Math.sqrt(v / max)));
  let svg = '';
  let labelX = -Infinity;
  let month = fromKey(start).getMonth();
  days.forEach((k, i) => {
    const x = LEFT + Math.floor(i / 7) * (CELL + GAP);
    const y = TOP + (i % 7) * (CELL + GAP);
    const v = totals[k] || 0;
    svg += `<rect x="${x}" y="${y}" width="${CELL}" height="${CELL}" rx="2" class="h${level(v)}"><title>${shortDay(k)}: ${metric.text(v)}</title></rect>`;
    const m = fromKey(k).getMonth();
    if (i % 7 === 0 && m !== month) {
      month = m;
      if (x - labelX >= 30) { svg += `<text x="${x}" y="11">${fromKey(k).toLocaleDateString('en', { month: 'short' })}</text>`; labelX = x; }
    }
  });
  ['Mon', 'Wed', 'Fri'].forEach((d, i) => { svg += `<text x="0" y="${TOP + (1 + 2 * i) * (CELL + GAP) + 9}">${d}</text>`; });
  const box = $('heatmap');
  const first = !box.firstChild;
  box.innerHTML = `<svg viewBox="0 0 ${LEFT + HEATMAP_WEEKS * (CELL + GAP)} ${TOP + 7 * (CELL + GAP)}" role="img" aria-label="${metric.name} per day over the past year">${svg}</svg>`;
  if (first) box.scrollLeft = box.scrollWidth;   // newest weeks first on a phone
}

// -- Shared pieces --
function kpis(id, items) {
  $(id).innerHTML = items.map(([label, value, unit, note]) => `<div class="kpi"><div class="label">${esc(label)}</div>
    <div class="value" title="${esc(value)}">${esc(value)}${unit ? `<small>${esc(unit)}</small>` : ''}</div><div class="note">${esc(note)}</div></div>`).join('');
}
function barList(id, items, metric, limit = 4) {
  items = items.filter((i) => i.value > 0).sort((a, b) => b.value - a.value);
  if (items.length > limit + 1) {
    const rest = items.slice(limit);
    items = [...items.slice(0, limit), { name: `${rest.length} more`, value: rest.reduce((n, i) => n + i.value, 0), color: items[0].color && OTHER_COLOR }];
  }
  const max = Math.max(...items.map((i) => i.value), 0);
  $(id).innerHTML = items.length ? items.map((i) => `<div><div class="name">${i.color ? dot(i.color) : ''}<span title="${esc(i.name)}">${esc(i.name)}${i.tag || ''}</span><span>${metric.text(i.value)}</span></div>
    <div class="track"><i style="width:${(i.value / max) * 100}%;background:${i.color || OTHER_COLOR}"></i></div></div>`).join('') : '<div class="muted">No requests in this period</div>';
}
const REQUEST_COLUMNS = '<tr><th>Time</th><th>Source</th><th class="wide">Model</th><th class="num wide">In</th><th class="num wide">Cached</th><th class="num wide">Out</th><th class="num wide">Duration</th><th class="num wide">Energy</th><th class="num">CO2</th></tr>';
function requestRows(rows) {
  if (!rows.length) return '<tr><td class="none" colspan="9">No requests in this period</td></tr>';
  return rows.map((r) => `<tr><td title="${esc(new Date(r.timestamp).toLocaleString())}">${clock(r.timestamp)}</td>
    <td>${dot(colorOf(r.source))}${esc(r.source)}${noKeyTag(r.source)}<span class="sub">${esc(r.model)}, ${seconds(r.duration_ms)}</span></td><td class="wide">${esc(r.model || '--')}</td>
    <td class="num wide">${r.tokens_in.toLocaleString()}</td><td class="num wide">${r.cached_tokens ? r.cached_tokens.toLocaleString() : '--'}</td><td class="num wide">${r.tokens_out.toLocaleString()}</td>
    <td class="num wide">${seconds(r.duration_ms)}</td><td class="num wide" title="Power: ${esc(r.power_source)}">${r.power_source === 'measured' ? '' : '<span class="tag before">Estimated</span>'}${(r.energy_joules / 1000).toFixed(2)} kJ</td><td class="num">${requestMass(r.co2_grams)}</td></tr>`).join('');
}

// -- Sidebar --
let liveBusy = false;
async function loadLive() {
  if (document.hidden || liveBusy) return;
  liveBusy = true;
  let live;
  try { live = await getJson('live'); } catch (e) { return; } finally { liveBusy = false; }
  const now = performance.now();
  power.push({ t: now, w: live.total_watts || 0 });
  // Keep one point beyond the left edge, so the line does not end early.
  while (power.length > 2 && power[1].t < now - POWER_SPAN_MS - 2 * LIVE_MS) power.shift();
  put('cpu', `CPU ${Math.round(live.cpu_watts || 0)} W`);
  // An integrated GPU's power is part of the CPU package reading, not separate.
  put('gpu', live.gpu_method === 'in_cpu_package' ? 'includes GPU' : `GPU ${Math.round(live.gpu_watts || 0)} W`);
  const n = live.active_requests || 0;
  all('[data-active-requests]').forEach((el) => {
    el.innerHTML = `<i class="live-dot" style="background:${n ? LIME : '#6a6a6a'}"></i>${n ? `${n} active` : 'Idle'}`;
  });
  const estimated = /tdp|estimat|none/i.test(`${live.power_source} ${live.cpu_method}`);
  all('[data-power-note]').forEach((el) => { el.hidden = !estimated; el.textContent = 'Estimated from chip specs'; });
  all('[data-power-card]').forEach((el) => { el.title = `Source: ${live.power_source} (CPU ${live.cpu_method}, GPU ${live.gpu_method})`; });
  if (calm.matches) drawPower(now);
}

// The graph slides with time instead of jumping at each reading. It runs a
// little behind, so the next reading is usually there before it is needed.
const calm = matchMedia('(prefers-reduced-motion: reduce)');
const shown = { watts: null, max: null, at: 0 };
function animatePower(now) {
  requestAnimationFrame(animatePower);
  if (!calm.matches && now - shown.at >= FRAME_MS) drawPower(now);
}
function drawPower(now) {
  if (!power.length) return;
  const last = power[power.length - 1];
  const max = Math.max(...power.map((p) => p.w), 10) * 1.1;
  // Ease the number and the scale towards their targets, at any frame rate.
  const ease = shown.watts === null || calm.matches ? 1 : 1 - Math.exp(-(now - shown.at) / 350);
  shown.watts = shown.watts === null ? last.w : shown.watts + (last.w - shown.watts) * ease;
  shown.max = shown.max === null ? max : shown.max + (max - shown.max) * ease;
  shown.at = now;
  put('watts', Math.round(shown.watts));

  const edge = calm.matches ? last.t : now - 1.5 * LIVE_MS;
  const points = power.map((p) => [200 - ((edge - p.t) / POWER_SPAN_MS) * 200, 51 - (p.w / shown.max) * 48]);
  // A late reading: hold the last value rather than leave a gap.
  if (last.t < edge) points.push([200, points[points.length - 1][1]]);
  const line = smoothPath(points);
  all('[data-power-line]').forEach((el) => {
    if (!el.firstChild) el.innerHTML = '<path class="area"/><path class="line"/>';
    el.firstChild.setAttribute('d', `${line}V52H${points[0][0].toFixed(2)}Z`);
    el.lastChild.setAttribute('d', line);
  });
}
// A curve through every point that never swings past a reading.
function smoothPath(p) {
  const slope = p.slice(1).map((q, i) => (q[1] - p[i][1]) / ((q[0] - p[i][0]) || 1));
  const tangent = p.map((_, i) => {
    const a = slope[i - 1]; const b = slope[i];
    return a === undefined || b === undefined || a * b <= 0 ? 0 : (2 * a * b) / (a + b);
  });
  return p.slice(1).reduce((d, [x, y], i) => {
    const [x0, y0] = p[i];
    const third = (x - x0) / 3;
    const c = [x0 + third, y0 + tangent[i] * third, x - third, y - tangent[i + 1] * third, x, y];
    return `${d}C${c.map((v) => v.toFixed(2)).join(' ')}`;
  }, `M${p[0][0].toFixed(2)} ${p[0][1].toFixed(2)}`);
}

function renderBalance() {
  const b = state.balance;
  if (!b) return;
  const debt = b.balance_grams || 0;
  const [value, unit] = massParts(debt);
  all('[data-balance-status]').forEach((el) => {
    el.textContent = debt < 0 ? 'Carbon negative' : debt > 0 ? 'Carbon deficit' : 'Net zero';
    el.classList.toggle('debt', debt > 0);
  });
  put('balance-value', value);
  put('balance-caption', `${unit} ${debt < 0 ? 'ahead' : 'to offset'}`);
  put('offset-mass', mass(b.total_offset_grams));
  put('emitted-mass', mass(b.total_co2_grams));
  const max = Math.max(b.total_offset_grams, b.total_co2_grams) || 1;
  all('[data-offset-bar]').forEach((el) => { el.style.width = `${(b.total_offset_grams / max) * 100}%`; });
  all('[data-emitted-bar]').forEach((el) => { el.style.width = `${(b.total_co2_grams / max) * 100}%`; });
  const a = state.auto;
  if (a) {
    put('auto-note', a.enabled ? 'Auto-offset on' : 'Auto-offset off');
    $('capBanner').hidden = !a.cap_exceeded;
    $('capText').textContent = `Auto-offset reached its ${money(a.daily_cap_cents)} limit for today. ${mass(a.pending_grams)} is left to offset.`;
  }
}

function fillFilters() {
  const withKey = state.sources.filter((s) => !state.keyless.has(s));
  all('[data-filter="source"]').forEach((el) => fillSelect(el, 'All sources', [['API keys', withKey], ['No key', [...state.keyless]]], state.source));
  all('[data-filter="model"]').forEach((el) => fillSelect(el, 'All models', [['', state.models.map((m) => m.model).filter(Boolean).sort()]], state.model));
}
function fillSelect(el, none, groups, current) {
  groups = groups.filter(([, values]) => values.length);
  if (current && !groups.some(([, values]) => values.includes(current))) groups.push(['', [current]]);
  const options = (values) => values.map((v) => `<option value="${esc(v)}">${esc(v)}</option>`).join('');
  const html = `<option value="">${none}</option>${groups.map(([name, values]) => (name && groups.length > 1 ? `<optgroup label="${name}">${options(values)}</optgroup>` : options(values))).join('')}`;
  if (el.dataset.html !== html) { el.innerHTML = html; el.dataset.html = html; }
  el.value = current;
}

// -- Loading --
// Fills state.rows: totals per day and source, for all time. Past days do not
// change, so after the first load only yesterday and today are fetched. A full
// reload each hour picks up what does change them: a key renamed elsewhere.
let dailyLoad = null;                // shared by loads that overlap
function loadDaily() {
  dailyLoad = dailyLoad || fetchDaily().finally(() => { dailyLoad = null; });
  return dailyLoad;
}
async function fetchDaily() {
  const full = !state.rows.length || Date.now() - state.rowsAt > FULL_RELOAD_MS;
  if (full) {
    const at = Date.now();
    state.rows = await getJson('daily');
    state.rowsAt = at;
    return;
  }
  // Three days back covers all of yesterday in any timezone.
  const fresh = await getJson('daily', { since: new Date(Date.now() - 3 * 86400000).toISOString() });
  const from = shiftDay(todayKey(), -1);
  state.rows = [...state.rows.filter((r) => r.date < from), ...fresh.filter((r) => r.date >= from)];
}

// Only the newest load may draw: a slow answer for old filters is dropped.
let loadId = 0;
let redraw = () => {};               // draws the page again from loaded data
async function load() {
  const id = ++loadId;
  const view = state.view;
  try {
    const [balance, auto, today, sources, keyless] = await Promise.all([
      getJson('balance'), getJson('auto_offset'), getJson('today', { source: state.source }), getJson('sources'), getJson('sources/keyless'),
      loadDaily(),
    ]);
    if (id !== loadId) return;
    Object.assign(state, { balance, auto, today, sources, keyless: new Set(keyless) });
    weekCache.clear();
    assignColors();
    renderBalance();
    const draw = await VIEWS[view].load();
    if (id !== loadId) return;
    fillFilters();
    draw();
    redraw = draw;
    failures = 0;
  } catch (e) {
    console.error(e);
    if (id === loadId) failures += 1;
  }
  $('offline').hidden = failures === 0;
}

// -- Overview --
async function loadOverview() {
  const start = rangeStart();
  const previous = async () => {
    if (!start || state.range === 'today') return null;
    // The same stretch of time, one period earlier.
    const back = (d) => { const p = new Date(d); p.setDate(p.getDate() - RANGE_DAYS[state.range]); return p; };
    const first = state.rows.reduce((m, r) => (r.date < m ? r.date : m), '9999');
    if (first > dayKey(back(start))) return null;
    return getJson('summary', { since: back(start).toISOString(), until: back(new Date()).toISOString(), source: state.source });
  };
  const [summary, before, models, recent] = await Promise.all([
    getJson('summary', filters()), previous(), getJson('models', filters()), getJson('requests', filters({ limit: 6 })),
  ]);
  return () => drawOverview(summary, before, models, recent);
}
function drawOverview(summary, before, models, recent) {
  state.models = state.model ? state.models : models;
  const today = todayKey();
  const rows = state.source ? state.rows.filter((r) => r.source === state.source) : state.rows;
  const usual = state.today.usual_by_now;
  const isToday = state.range === 'today';
  const grams = summary.total_co2_grams;
  const days = RANGE_DAYS[state.range];

  let note = '';
  if (before && before.total_co2_grams > 0) {
    const change = Math.round((grams / before.total_co2_grams - 1) * 100);
    note = change === 0 ? `same as the ${days} days before` : change > 300 ? `up from ${mass(before.total_co2_grams)}` : `${Math.abs(change)}% ${change > 0 ? 'more' : 'less'} than before`;
  }
  const weekGrams = rows.filter((r) => r.date > shiftDay(today, -7)).reduce((n, r) => n + r.co2_kg * 1000, 0);
  const requestsToday = rows.filter((r) => r.date === today).reduce((n, r) => n + r.requests, 0);
  const inOut = summary.total_tokens ? Math.round((summary.total_tokens_in / summary.total_tokens) * 100) : null;
  kpis('ovKpis', [
    ['Today', ...massParts(state.today.co2_grams), usual == null ? '' : `usually ${mass(usual)} by now`],
    isToday ? ['CO2, 7 days', ...massParts(weekGrams), '']
      : [days ? `CO2, ${days} days` : 'CO2, all time', ...massParts(grams), note],
    ['Energy', ...energyParts(summary.total_energy_kwh), summary.total_energy_kwh ? `${Math.round(grams / summary.total_energy_kwh)} g CO2 per kWh` : ''],
    ['Requests', count(summary.total_requests), '', isToday ? (summary.total_requests ? `${requestMass(grams / summary.total_requests)} each` : '') : `${requestsToday.toLocaleString()} today`],
    ['Tokens', count(summary.total_tokens), '', inOut == null ? '' : `${inOut}% in, ${100 - inOut}% out`],
  ]);

  // Daily chart. "Today" alone would be a single bar, so it gets the week.
  const metric = METRICS[state.metric];
  const heat = state.daily === 'heatmap';
  const first = state.range === 'all' ? rows.reduce((m, r) => (r.date && r.date < m ? r.date : m), today) : shiftDay(today, -((days === 1 ? 7 : days) - 1));
  const list = dayList(first, today);
  const weekly = list.length > WEEKLY_AFTER_DAYS;
  $('dailyTitle').textContent = heat ? `${metric.name}, past year` : `${metric.name} per ${weekly ? 'week' : 'day'}${isToday ? ', last 7 days' : ''}`;
  $('dailyBox').hidden = heat;
  $('heatBox').hidden = !heat;
  $('dailyLegend').hidden = heat;
  if (heat) renderHeatmap(rows, metric);
  else legend('dailyLegend', stackedBars('dailyChart', list, rows, metric, { weekly }));

  const from = isToday ? today : first;
  const bySource = {};
  rows.filter((r) => r.date >= from).forEach((r) => { bySource[r.source] = (bySource[r.source] || 0) + metric.of(r); });
  barList('bySource', Object.entries(bySource).map(([name, value]) => ({ name, value, color: colorOf(name), tag: noKeyTag(name) })), metric);
  barList('byModel', models.map((m) => ({ name: m.model || 'Unknown', value: metric.of({ ...m, co2_kg: m.co2_grams / 1000 }) })), metric, 3);

  const fits = COMPARISONS.filter(([k]) => { const v = (summary.equivalents || {})[k]; return v >= 1 && v < 100000; });
  if (fits.length) {
    const [k, label, unit] = fits[state.tick % fits.length];
    const v = summary.equivalents[k];
    $('equivLabel').textContent = label;
    $('equivValue').textContent = `${v < 10 ? v.toFixed(1) : count(v)} ${unit}`;
  } else { $('equivLabel').textContent = ''; $('equivValue').textContent = ''; }
  $('recentRows').innerHTML = requestRows(recent);
}

// -- Requests --
async function loadRequests() {
  const [summary, models, rows] = await Promise.all([
    getJson('summary', filters({ model: state.model })), getJson('models', filters()),
    getJson('requests', filters({ model: state.model, limit: PAGE_SIZE, offset: state.page * PAGE_SIZE })),
  ]);
  return () => {
    state.models = models;
    const n = summary.total_requests;
    const prompt = summary.total_tokens_in + summary.total_cached_tokens;
    kpis('reqKpis', [
      ['Requests', count(n), '', n && RANGE_DAYS[state.range] > 1 ? `${count(n / RANGE_DAYS[state.range])} a day` : ''],
      ['Average CO2', ...requestMass(n ? summary.total_co2_grams / n : 0).split(' '), 'per request'],
      ['Average time', ...(n ? seconds(summary.avg_duration_ms) : '0 s').split(/ (?=m?s$)/), 'per request'],
      ['Tokens out', count(summary.total_tokens_out), '', `${count(summary.total_tokens_in)} in`],
      ['From cache', prompt ? `${Math.round((summary.total_cached_tokens / prompt) * 100)}%` : '--', '', prompt ? `${count(summary.total_cached_tokens)} prompt tokens` : ''],
    ]);
    $('reqRows').innerHTML = requestRows(rows);
    const start = state.page * PAGE_SIZE;
    $('pageInfo').textContent = rows.length ? `${(start + 1).toLocaleString()} to ${(start + rows.length).toLocaleString()} of ${n.toLocaleString()}` : '';
    document.querySelector('[data-action="page-prev"]').disabled = state.page === 0;
    document.querySelector('[data-action="page-next"]').disabled = start + rows.length >= n;
  };
}

// -- Offsets --
async function loadOffsets() {
  const [history, offsets] = await Promise.all([getJson('history'), getJson('offsets', { limit: 1000 })]);
  return () => {
    state.history = history;
    const b = state.balance;
    const debt = b.balance_grams;
    // Pace: the last 30 full days, or as many as there are.
    const full = history.slice(0, -1);
    const span = Math.min(30, full.length);
    const at = full.length - 1 - span;
    const pace = span ? (full[full.length - 1].emitted_grams - (at >= 0 ? full[at].emitted_grams : 0)) / span : 0;
    const last = offsets[0];
    const paid = offsets.filter((o) => o.cost_cents > 0);
    const spent = paid.reduce((n, o) => n + o.cost_cents, 0);
    const paidKg = paid.reduce((n, o) => n + o.co2_grams_offset, 0) / 1000;
    const currency = paid.length ? paid[0].currency : 'USD';
    kpis('offKpis', [
      last ? ['Last purchase', ...massParts(last.co2_grams_offset), `${shortDay(dayKey(new Date(last.timestamp)))}, ${providerName(last.provider)}`] : ['Last purchase', 'None', '', ''],
      debt < 0 ? ['Covers you for', pace > 0 ? count(Math.floor(-debt / pace)) : '--', pace > 0 ? 'days' : '', pace > 0 ? `at ${mass(pace)} a day` : 'no recent use']
        : ['Left to offset', ...massParts(debt), pace > 0 ? `growing ${mass(pace)} a day` : ''],
      ['Total offset', ...massParts(b.total_offset_grams), plural(offsets.length, 'purchase')],
      ['Total spent', money(spent, currency), '', paidKg ? `${money(spent / paidKg, currency)} per kg` : ''],
    ]);
    legend('histLegend', [[`Offset ${mass(b.total_offset_grams)}`, LIME], [`Emitted ${mass(b.total_co2_grams)}`, MUTED]], 'line');
    drawHistory(history);
    drawPurchases(offsets);
    drawAuto();
    if (!$('buyAmount').value) setAmount(debt > 0 ? Math.max(1, Math.ceil(debt / 1000)) : 1);
  };
}
const providerName = (p) => ({ cnaught: 'CNaught', 'tree-nation': 'Tree-Nation' })[p] || p;
function drawHistory(history) {
  const line = (label, key, color, extra) => ({ label, data: history.map((h) => h[key]), borderColor: color, borderWidth: 2, pointRadius: 0, pointHoverRadius: 4, pointHoverBackgroundColor: color, ...extra });
  const options = chartOptions(mass, false);
  options.scales.x.ticks.callback = (_, i) => shortDay(history[i].date);
  options.scales.x.ticks.maxTicksLimit = 8;
  options.plugins.tooltip.callbacks.title = (items) => (items.length ? shortDay(history[items[0].dataIndex].date) : '');
  drawChart('histChart', 'line', history.map((h) => h.date), [
    line('Emitted', 'emitted_grams', MUTED),
    line('Offset', 'offset_grams', LIME, { stepped: 'before', fill: { target: 0, above: 'rgba(191,251,79,0.09)', below: 'rgba(255,138,138,0.12)' } }),
  ], options);
}
function drawPurchases(offsets) {
  const trees = offsets.some((o) => o.tree_count);
  $('offHead').innerHTML = `<tr><th>Date</th><th>Provider</th><th class="num">CO2</th>${trees ? '<th class="num wide">Trees</th>' : ''}<th class="num">Cost</th><th class="num wide">Certificate</th></tr>`;
  $('offRows').innerHTML = offsets.length ? offsets.map((o) => {
    const url = safeUrl(o.certificate_url);
    const link = url ? `<a class="link" href="${esc(url)}" target="_blank" rel="noopener">View</a>` : '';
    return `<tr><td>${new Date(o.timestamp).toLocaleDateString('en', { month: 'short', day: 'numeric', year: 'numeric' })}</td>
      <td>${esc(providerName(o.provider))}${o.is_auto ? '<span class="tag">Auto</span>' : ''}${link ? `<span class="sub">${link.replace('View', 'Certificate')}</span>` : ''}</td>
      <td class="num">${mass(o.co2_grams_offset)}</td>${trees ? `<td class="num wide">${o.tree_count || '--'}</td>` : ''}
      <td class="num">${o.cost_cents ? money(o.cost_cents, o.currency) : 'Pre-funded'}</td><td class="num wide">${link || '--'}</td></tr>`;
  }).join('') : `<tr><td class="none" colspan="6">No offsets bought yet</td></tr>`;
}
function drawAuto() {
  const a = state.auto;
  if (!a) return;
  $('autoSwitch').setAttribute('aria-checked', a.enabled);
  $('autoCap').textContent = money(a.daily_cap_cents);
  $('autoSpent').textContent = money(a.today_spent_cents);
  const hours = Math.round(a.check_interval_s / 3600);
  $('autoHelp').textContent = `Checks ${hours === 24 ? 'once a day' : `every ${plural(Math.max(1, hours), 'hour')}`} and buys once you are at least ${tidy(mass(a.min_purchase_grams))} behind, up to the daily limit.`;
}

let quote = null;
let quoteTimer;
let quoteId = 0;
function setAmount(kg) { $('buyAmount').value = kg; amountChanged(); }
function amountChanged() {
  const kg = parseFloat($('buyAmount').value);
  all('#buyPresets button').forEach((b) => b.setAttribute('aria-pressed', Number(b.dataset.kg) === kg));
  quote = null;
  quoteId += 1;
  $('buyBtn').disabled = true;
  $('buyBtn').textContent = 'Buy';
  clearTimeout(quoteTimer);
  if (!(kg > 0)) { $('quoteBox').innerHTML = '<span class="muted">Enter an amount to see the price</span>'; return; }
  $('quoteBox').innerHTML = '<span class="muted">Getting the price...</span>';
  quoteTimer = setTimeout(() => fetchQuote(kg), 350);
}
async function fetchQuote(kg) {
  const id = quoteId;
  let quotes = [];
  try { quotes = (await getJson('quote', { co2_grams: kg * 1000 })).quotes || []; } catch (e) { /* shown below */ }
  if (id !== quoteId) return;
  if (!quotes.length) {
    $('quoteBox').innerHTML = '<span class="error">No price available. Check the offset provider settings on the server.</span>';
    return;
  }
  const grams = quotes.reduce((n, q) => n + q.co2_grams, 0);
  const cents = quotes.reduce((n, q) => n + q.cost_cents, 0);
  const cost = cents ? money(cents, quotes.find((q) => q.cost_cents).currency) : 'Pre-funded';
  quote = { kg, grams, cost, cents };
  const after = (state.balance ? state.balance.balance_grams : 0) - grams;
  const fact = (a, b) => `<div class="row"><span class="muted">${a}</span><span>${esc(b)}</span></div>`;
  $('quoteBox').innerHTML = fact('Provider', quotes.map((q) => providerName(q.provider)).join(' + '))
    + (Math.round(grams) !== Math.round(kg * 1000) ? fact('You get', tidy(mass(grams))) : '')
    + fact('Estimated cost', cost) + fact('Balance after', `${mass(after)} ${after < 0 ? 'ahead' : 'to offset'}`);
  $('buyBtn').textContent = cents ? `Buy ${tidy(mass(grams))} for ${cost}` : `Offset ${tidy(mass(grams))}`;
  $('buyBtn').disabled = false;
}
async function buyOffset() {
  if (!quote) return;
  const q = quote;
  if (!await askAdminKey()) return;
  if (!await confirmAction(`${q.cents ? 'Buy' : 'Offset'} ${tidy(mass(q.grams))}?`, q.cents ? `This charges about ${q.cost} to your offset provider account. It cannot be undone.` : 'This uses your pre-funded provider credit. It cannot be undone.', q.cents ? `Buy for ${q.cost}` : 'Offset')) return;
  $('buyBtn').disabled = true;
  $('buyBtn').textContent = 'Buying...';
  const r = await admin(`offset?co2_grams=${q.kg * 1000}`, 'POST');
  if (r && r.ok) {
    const done = r.data.results || [];
    toast(`Offset ${tidy(mass(done.reduce((n, x) => n + x.co2_grams, 0)))} for ${money(done.reduce((n, x) => n + x.cost_cents, 0))}`);
    $('buyAmount').value = '';
    load();
  } else {
    // An order can go through even when its answer is lost.
    toast(r ? (r.status === 0 ? 'No answer from the server. Check the purchase history before trying again.' : r.error) : 'Nothing was bought.', true);
    amountChanged();
  }
}
async function toggleAuto() {
  const on = $('autoSwitch').getAttribute('aria-checked') !== 'true';
  if (on && !await confirmAction('Turn on auto-offset?', `The server will buy offsets by itself whenever you fall behind, up to ${money(state.auto ? state.auto.daily_cap_cents : 0)} a day. If you are behind now, it buys right away.`, 'Turn on')) return;
  const r = await admin('auto_offset/toggle', 'POST', { enabled: on });
  if (!r) return;
  if (!r.ok) { toast(r.error, true); return; }
  state.auto = r.data;
  drawAuto();
  renderBalance();
  toast(on ? 'Auto-offset is on' : 'Auto-offset is off');
}

// -- API keys --
const KEY_SCOPES = { active: 'Active', revoked: 'Revoked' };
function keyStatus(k) {
  if (k.revoked_at) return ['Revoked', '#6a6a6a', false];
  const idle = daysSince(k.last_used_at || k.created_at);
  if (!k.last_used_at) return idle * 24 < NEW_KEY_HOURS ? ['New', SOURCE_COLORS[0], false] : ['Unused', '#ffb432', idle > IDLE_DAYS];
  return idle > IDLE_DAYS ? ['Idle', '#ffb432', true] : ['Active', LIME, false];
}
const statusText = (k) => { const [name, color] = keyStatus(k); return `<i class="live-dot" style="background:${color}"></i>${name}`; };

async function loadKeys() {
  const locked = (text, action, label) => () => {
    state.keys = [];
    $('keysBody').hidden = true;
    $('keyActions').hidden = action === 'unlock';
    $('keysMessage').hidden = false;
    $('keysMessage').innerHTML = `<p>${esc(text)}</p>${action ? `<button class="btn primary" type="button" data-action="${action}">${label}</button>` : ''}`;
  };
  const r = await admin('api_keys?include_revoked=true', 'GET', undefined, { ask: false });
  if (!r) return locked('Enter the admin key to see and manage API keys.', 'unlock', 'Unlock');
  if (r.status === 401) return locked('That admin key was not accepted.', 'unlock', 'Try again');
  if (r.status === 403) return locked(r.error);
  if (!r.ok) throw new Error(r.error);
  const keys = r.data;
  if (!keys.length) return locked('No API keys yet.', 'new-key', 'Create the first key');
  // Usage by name comes from the daily totals; only the open key needs a call.
  const wanted = pickKey(keys);
  const detail = wanted && await fetchKeyDetail(wanted);
  return () => {
    state.keys = keys;
    state.keyDetail = detail;
    $('keysMessage').hidden = true;
    $('keyActions').hidden = false;
    $('keysBody').hidden = false;
    drawKeys();
  };
}
// The keys of the chosen list, or, while searching, every key that matches.
function listKeys(keys) {
  const scopeOf = (k) => (k.revoked_at ? 'revoked' : 'active');
  const search = $('keySearch');
  search.hidden = keys.length <= SEARCH_ABOVE;
  const text = search.hidden ? '' : search.value.trim().toLowerCase();
  const list = keys.filter((k) => (text ? `${k.label} ${k.notes}`.toLowerCase().includes(text) : scopeOf(k) === state.keyScope)).sort(byUse);
  state.keyPage = Math.max(0, Math.min(state.keyPage, Math.ceil(list.length / KEYS_PER_PAGE) - 1));
  const start = state.keyPage * KEYS_PER_PAGE;
  const n = (scope) => keys.filter((k) => scopeOf(k) === scope).length;
  return { list, start, page: list.slice(start, start + KEYS_PER_PAGE), searching: Boolean(text), counts: { active: n('active'), revoked: n('revoked') } };
}
// Keep the open key while it is on the page shown; otherwise open the first.
function pickKey(keys) {
  if (state.newKeyId) {
    const at = listKeys(keys).list.findIndex((k) => k.id === state.newKeyId);
    if (at >= 0) { state.keyPage = Math.floor(at / KEYS_PER_PAGE); state.keyId = state.newKeyId; }
    state.newKeyId = null;
  }
  const { page } = listKeys(keys);
  if (!page.some((k) => k.id === state.keyId)) {
    state.keyId = page.length ? page[0].id : null;
    state.renaming = false;
    $('keysBody').classList.remove('detail-open');
  }
  return state.keyId;
}
async function fetchKeyDetail(id) {
  const r = await admin(`api_keys/${id}/stats`, 'GET', undefined, { ask: false });
  return r && r.ok ? { id, ...r.data } : null;
}
// The last 7 days of one source, whole days, zero-filled.
const weekCache = new Map();
function weekOf(source) {
  if (!weekCache.has(source)) weekCache.set(source, sumWeek(source));
  return weekCache.get(source);
}
function sumWeek(source) {
  const days = dayList(shiftDay(todayKey(), -6), todayKey()).map((date) => ({ date, grams: 0 }));
  const total = { days, requests: 0, tokens: 0, kwh: 0, grams: 0 };
  state.rows.forEach((r) => {
    const day = r.source === source && days.find((d) => d.date === r.date);
    if (!day) return;
    day.grams += r.co2_kg * 1000;
    total.requests += r.requests; total.tokens += r.total_tokens; total.kwh += r.energy_kwh; total.grams += r.co2_kg * 1000;
  });
  return total;
}
// Most used first; keys unused for IDLE_DAYS come last, so they fill later pages.
function byUse(a, b) {
  return Boolean(a.revoked_at) - Boolean(b.revoked_at) || keyStatus(a)[2] - keyStatus(b)[2] || weekOf(b.label).grams - weekOf(a.label).grams
    || (b.last_used_at || '').localeCompare(a.last_used_at || '') || b.id - a.id;
}
function keyRow(k, created) {
  const w = weekOf(k.label);
  const color = colorOf(k.label);
  const max = Math.max(...w.days.map((d) => d.grams));
  const spark = max > 0 ? `<div class="spark">${w.days.map((d) => `<i style="height:${Math.round((d.grams / max) * 24)}px;background:${color}"></i>`).join('')}</div>` : '<span class="muted">No use</span>';
  return `<tr data-key="${k.id}" class="${k.id === state.keyId ? 'selected' : ''} ${k.revoked_at ? 'revoked' : ''}">
    <td><div class="key-name">${dot(color)}<div><button type="button" aria-pressed="${k.id === state.keyId}">${esc(k.label)}</button><div class="small muted">${esc(k.notes)}</div></div></div></td>
    <td>${statusText(k)}</td><td class="wide muted">${ago(k.last_used_at)}</td><td class="wide">${created ? `<span class="muted">${ago(k.created_at)}</span>` : spark}</td>
    <td class="num wide">${w.requests.toLocaleString()}</td><td class="num wide">${count(w.tokens)}</td><td class="num">${mass(w.grams)}</td></tr>`;
}
function drawKeys() {
  const working = state.keys.filter((k) => !k.revoked_at);
  const quiet = working.filter((k) => keyStatus(k)[2]);
  // Usage is recorded by name, so keys that share a name share their numbers.
  const labels = new Set(working.map((k) => k.label));
  const weeks = [...new Set(working.map((k) => k.label))].map((name) => ({ name, ...weekOf(name) })).sort((a, b) => b.grams - a.grams);
  const grams = weeks.reduce((n, w) => n + w.grams, 0);
  const keyless = [...state.keyless].map((name) => ({ name, ...weekOf(name) })).filter((w) => w.requests).sort((a, b) => b.grams - a.grams || b.requests - a.requests);
  const keylessCount = keyless.reduce((n, w) => n + w.requests, 0);
  kpis('keyKpis', [
    ['Working keys', String(working.length), '', quiet.length ? `${quiet.length} idle for ${IDLE_DAYS} days` : 'all in use'],
    ['Requests, 7 days', count(weeks.reduce((n, w) => n + w.requests, 0)), '', keylessCount ? `and ${count(keylessCount)} without a key` : 'all keys'],
    ['CO2, 7 days', ...massParts(grams), 'all keys'],
    grams > 0 ? ['Most used', weeks[0].name, '', `${Math.round((weeks[0].grams / grams) * 100)}% of CO2`] : ['Most used', '--', '', 'no requests this week'],
  ]);

  const { list, start, page, searching, counts } = listKeys(state.keys);
  const scopes = Object.entries(KEY_SCOPES).map(([value, name]) => `<option value="${value}">${name} (${counts[value]})</option>`).join('');
  if ($('keyScope').dataset.html !== scopes) { $('keyScope').innerHTML = scopes; $('keyScope').dataset.html = scopes; }
  $('keyScope').value = state.keyScope;
  const created = !searching && state.keyScope === 'revoked';
  $('keyUseHead').textContent = created ? 'Created' : '7 days';
  $('keyRows').innerHTML = page.map((k) => keyRow(k, created)).join('')
    || `<tr><td class="none" colspan="7">${searching ? 'No key matches' : `No ${state.keyScope} keys`}</td></tr>`;
  $('keyPager').hidden = list.length <= KEYS_PER_PAGE;
  $('keyPageInfo').textContent = `${start + 1} to ${start + page.length} of ${list.length}`;
  document.querySelector('[data-action="keys-prev"]').disabled = start === 0;
  document.querySelector('[data-action="keys-next"]').disabled = start + page.length >= list.length;
  drawKeyDetail();

  $('keyChartCard').hidden = state.keyScope !== 'active';
  $('keylessCard').hidden = !keyless.length || state.keyScope !== 'active';
  $('keylessRows').innerHTML = keyless.map((w) => `<tr><td>${dot(colorOf(w.name))}<button class="link plain" type="button" data-source="${esc(w.name)}">${esc(w.name)}</button></td>
    <td class="num">${w.requests.toLocaleString()}</td><td class="num wide">${count(w.tokens)}</td><td class="num">${mass(w.grams)}</td></tr>`).join('');

  if (state.keyScope !== 'active') return;
  const today = todayKey();
  legend('keyLegend', stackedBars('keyChart', dayList(shiftDay(today, -13), today), state.rows.filter((r) => labels.has(r.source)), METRICS.co2));
}
function drawKeyDetail() {
  const k = state.keys.find((x) => x.id === state.keyId);
  $('keyDetail').hidden = !k;
  if (!k || state.renaming) return;
  const s = state.keyDetail && state.keyDetail.id === k.id ? state.keyDetail : null;
  const w = weekOf(k.label);
  const color = colorOf(k.label);
  const stat = ([label, value, unit]) => `<div class="kpi"><div class="label">${label}</div><div class="value">${esc(value)}${unit ? `<small>${unit}</small>` : ''}</div></div>`;
  const max = Math.max(...w.days.map((d) => d.grams));
  const inKg = max >= 999.5;
  const barText = (g) => (inKg ? (g / 1000).toFixed(1) : g === 0 || g >= 9.95 ? g.toFixed(0) : g < 0.05 ? '<0.1' : g.toFixed(1));
  const week = w.days.map((d) => `<div><span>${barText(d.grams)}</span><i style="height:${max ? Math.round((d.grams / max) * 72) : 0}px;background:${color}"></i><span>${fromKey(d.date).toLocaleDateString('en', { weekday: 'narrow' })}</span></div>`).join('');
  const recent = s ? s.recent_requests.slice(0, 4).map((r) => `<tr><td>${clock(r.timestamp)}</td><td class="num">${count(r.tokens_in)}</td><td class="num">${count(r.tokens_out)}</td><td class="num">${requestMass(r.co2_grams)}</td></tr>`).join('') : '';
  const usage = w.requests ? `<div class="key-stats kpis">${[['Requests', w.requests.toLocaleString()], ['CO2', ...massParts(w.grams)], ['Tokens', count(w.tokens)], ['Energy', ...energyParts(w.kwh)]].map(stat).join('')}</div>
      <hr><h3>CO2, last 7 days (${inKg ? 'kg' : 'g'})</h3><div class="week">${week}</div>` : '<p class="muted">No requests in the last 7 days.</p>';
  const body = `${usage}
      ${s && s.primary_model ? `<hr><div class="row"><span class="muted">Main model</span><span>${esc(s.primary_model)}</span></div>` : ''}
      ${recent ? `<table class="table"><thead><tr><th>Recent</th><th class="num">In</th><th class="num">Out</th><th class="num">CO2</th></tr></thead><tbody>${recent}</tbody></table>` : ''}`;
  $('keyDetail').innerHTML = `<button class="btn back" type="button" data-action="key-back">Back to keys</button>
    <div><div class="title">${dot(color)}<span id="detailName">${esc(k.label)}</span><span class="state">${statusText(k)}</span></div>
    <div class="muted">${k.notes ? `${esc(k.notes)}, created` : 'Created'} ${ago(k.created_at).toLowerCase()}</div></div>
    ${body}
    ${k.revoked_at ? `<p class="muted">Revoked ${ago(k.revoked_at).toLowerCase()}. It can no longer be used.</p>` : `<div class="actions">
      <button class="btn" type="button" data-action="key-rename">Rename</button><button class="btn" type="button" data-action="key-regenerate">Regenerate</button><button class="btn danger" type="button" data-action="key-revoke">Revoke</button></div>`}`;
}
// After a page turn or a search: show the list, then the first key's details.
async function browseKeys() {
  const id = pickKey(state.keys);
  drawKeys();
  if (id) await showKeyDetail(id);
}
async function showKeyDetail(id) {
  if (state.keyDetail && state.keyDetail.id === id) return;
  const detail = await fetchKeyDetail(id);
  if (detail && detail.id === state.keyId) { state.keyDetail = detail; drawKeyDetail(); }
}
async function selectKey(id) {
  state.keyId = Number(id);
  state.renaming = false;
  $('keysBody').classList.add('detail-open');   // only matters on a phone
  drawKeys();
  if (matchMedia('(max-width: 820px)').matches) scrollTo(0, 0);
  await showKeyDetail(state.keyId);
}
function renameKey() {
  const k = state.keys.find((x) => x.id === state.keyId);
  const box = $('detailName');
  state.renaming = true;                         // polling must not replace the field
  box.innerHTML = '<input class="input" maxlength="64" aria-label="Key name">';
  const input = box.firstElementChild;
  input.value = k.label;
  input.select();
  let done = false;
  const finish = async (save) => {
    if (done) return;
    done = true;
    const label = input.value.trim();
    if (save && label && label !== k.label) {
      const r = await admin(`api_keys/${k.id}`, 'PATCH', { label });
      if (r && !r.ok) toast(r.error, true);
      if (r && r.ok) {
        toast(`Renamed to ${label}`);
        await Promise.resolve(dailyLoad).catch(() => {});   // it may still read the old name
        state.rowsAt = 0;                        // past days carry the old name
      }
    }
    state.renaming = false;
    drawKeyDetail();
    load();
  };
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') finish(true);
    if (e.key === 'Escape') finish(false);
  });
  input.addEventListener('blur', () => finish(true));
}
async function revokeKey() {
  const k = state.keys.find((x) => x.id === state.keyId);
  if (!await confirmAction(`Revoke ${k.label}?`, 'Anything using this key stops working within about a minute. This cannot be undone.', 'Revoke')) return;
  const r = await admin(`api_keys/${k.id}`, 'DELETE');
  if (!r) return;
  if (!r.ok) { toast(r.error, true); return; }
  toast(r.data.warning ? `${k.label} is revoked here, but: ${r.data.warning}` : `${k.label} is revoked`, Boolean(r.data.warning));
  $('keysBody').classList.remove('detail-open');
  load();
}
async function regenerateKey() {
  const k = state.keys.find((x) => x.id === state.keyId);
  if (!await confirmAction(`Regenerate ${k.label}?`, 'You get a new key, and the current one stops working within about a minute. Update every client that uses it.', 'Regenerate')) return;
  const r = await admin(`api_keys/${k.id}/regenerate`, 'POST');
  if (!r) return;
  if (!r.ok) { toast(r.error, true); return; }
  if (r.data.kv_warning) toast(r.data.kv_warning, true);
  showToken('Key regenerated', r.data.label, r.data.token);
}
async function createKey() {
  const label = $('newKeyLabel').value.trim();
  if (!label) { $('newKeyError').textContent = 'Enter a name.'; return; }
  const button = $('newKeyCreate');
  button.disabled = true;
  $('newKeyError').textContent = '';
  const r = await admin('api_keys', 'POST', { label, notes: $('newKeyNotes').value.trim() });
  button.disabled = false;
  if (!r) return;
  if (!r.ok) { $('newKeyError').textContent = r.error; return; }
  $('newKeyDialog').close();
  state.newKeyId = r.data.id;
  $('keySearch').value = '';
  location.hash = 'keys';
  showToken('Key created', r.data.label, r.data.token);
}

// The token lives only while its dialog is open.
let token = null;
async function showToken(title, label, value) {
  let base = location.origin;
  let model = 'your-model';
  try {
    const [config, models] = await Promise.all([getJson('api_keys/_client_config'), getJson('models')]);
    base = config.public_api_url || base;
    model = (models.find((m) => m.model) || {}).model || model;
  } catch (e) { /* the defaults still make a usable example */ }
  token = { label, value, base, model };
  $('tokenTitle').textContent = title;
  $('tokenLabel').textContent = label;
  $('tokenText').textContent = value;
  drawSnippet('curl');
  await openDialog('tokenDialog');
  token = null;
  $('tokenText').textContent = '';
  $('snippetText').textContent = '';
  load();
}
const SNIPPETS = {
  curl: (t) => `curl ${t.base}/v1/chat/completions \\
  -H "Content-Type: application/json" \\
  -H "Authorization: Bearer ${t.value}" \\
  -d '{
    "model": "${t.model}",
    "messages": [{"role": "user", "content": "hello"}]
  }'`,
  python: (t) => `# pip install openai
from openai import OpenAI

client = OpenAI(
    base_url="${t.base}/v1",
    api_key="${t.value}",
)

resp = client.chat.completions.create(
    model="${t.model}",
    messages=[{"role": "user", "content": "hello"}],
)
print(resp.choices[0].message.content)`,
  openwebui: (t) => `# Settings > Connections > Add OpenAI API connection

API base URL:  ${t.base}/v1
API key:       ${t.value}
Prefix ID:     ${t.label}  (optional)

# Then choose "Verify connection". The models appear by themselves.`,
  claudecode: (t) => `# For the current shell:
export ANTHROPIC_BASE_URL="${t.base}"
export ANTHROPIC_AUTH_TOKEN="${t.value}"
claude

# Or permanently, in ~/.claude/settings.json:
{
  "env": {
    "ANTHROPIC_BASE_URL": "${t.base}",
    "ANTHROPIC_AUTH_TOKEN": "${t.value}"
  }
}`,
};
function drawSnippet(name) {
  if (!token) return;
  all('#snippetTabs button').forEach((b) => b.setAttribute('aria-pressed', b.dataset.snippet === name));
  $('snippetText').textContent = SNIPPETS[name](token);
}

// -- Pages --
const VIEWS = {
  overview: { title: 'Overview', load: loadOverview },
  requests: { title: 'Requests', load: loadRequests },
  offsets: { title: 'Offsets', load: loadOffsets },
  keys: { title: 'API keys', load: loadKeys },
};
function showView() {
  const [page, scope = 'active'] = location.hash.slice(1).split('/');
  const name = VIEWS[page] ? page : 'overview';
  const keyScope = KEY_SCOPES[scope] ? scope : 'active';
  if (name === state.view && (name !== 'keys' || keyScope === state.keyScope)) return;
  if (name === 'keys' && keyScope !== state.keyScope) { state.keyPage = 0; $('keySearch').value = ''; }
  state.keyScope = keyScope;
  state.view = name;
  state.renaming = false;
  $('keysBody').classList.remove('detail-open');
  Object.keys(VIEWS).forEach((v) => { $(`view-${v}`).hidden = v !== name; });
  all('.nav a, .tabbar a').forEach((a) => {
    if (a.getAttribute('href') === `#${name}`) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
  });
  document.title = `${VIEWS[name].title} - Carbon Proxy`;
  redraw = () => {};
  scrollTo(0, 0);
  load();
}
function showControls() {
  all('[data-ranges] button').forEach((b) => b.setAttribute('aria-pressed', b.dataset.range === state.range));
  all('#dailyView button').forEach((b) => b.setAttribute('aria-pressed', b.dataset.view === state.daily));
  $('dailyMetric').value = state.metric;
}

// -- Events --
const ACTIONS = {
  'offset-now': () => { location.hash = 'offsets'; setTimeout(() => $('buyAmount').focus(), 50); },
  'page-prev': () => { state.page = Math.max(0, state.page - 1); load(); scrollTo(0, 0); },
  'page-next': () => { state.page += 1; load(); scrollTo(0, 0); },
  unlock: async () => { if (await askAdminKey()) load(); },
  'new-key': () => { $('newKeyForm').reset(); $('newKeyError').textContent = ''; openDialog('newKeyDialog'); $('newKeyLabel').focus(); },
  'keys-prev': () => { state.keyPage -= 1; browseKeys(); },
  'keys-next': () => { state.keyPage += 1; browseKeys(); },
  'key-back': () => { $('keysBody').classList.remove('detail-open'); },
  'key-rename': renameKey, 'key-regenerate': regenerateKey, 'key-revoke': revokeKey,
  'close-dialog': (el) => el.closest('dialog').close(),
  'copy-token': (el) => token && copyText(token.value, el, $('tokenText')),
  'copy-snippet': (el) => copyText($('snippetText').textContent, el, $('snippetText')),
};
document.addEventListener('click', (e) => {
  const el = e.target.closest('[data-action], [data-range], [data-view], [data-kg], [data-snippet], [data-source], tr[data-key]');
  if (!el) return;
  const d = el.dataset;
  if (d.action) ACTIONS[d.action](el);
  else if (d.range) { state.range = d.range; state.page = 0; localStorage.setItem('range', d.range); showControls(); load(); }
  else if (d.view) { state.daily = d.view; localStorage.setItem('dailyView', d.view); showControls(); redraw(); }
  else if (d.kg) setAmount(d.kg);
  else if (d.snippet) drawSnippet(d.snippet);
  else if (d.source) { state.source = d.source; state.model = ''; state.page = 0; location.hash = 'requests'; }
  else if (d.key) selectKey(d.key);
});
document.addEventListener('change', (e) => {
  const el = e.target;
  if (el.dataset.filter) { state[el.dataset.filter] = el.value; state.page = 0; fillFilters(); load(); }
  else if (el.id === 'dailyMetric') { state.metric = el.value; localStorage.setItem('heatmapMetric', el.value); redraw(); }
  else if (el.id === 'keyScope') location.hash = el.value === 'active' ? 'keys' : `keys/${el.value}`;
});
$('keySearch').addEventListener('input', () => { state.keyPage = 0; browseKeys(); });
$('buyAmount').addEventListener('input', amountChanged);
$('buyForm').addEventListener('submit', (e) => { e.preventDefault(); buyOffset(); });
$('newKeyForm').addEventListener('submit', (e) => { e.preventDefault(); createKey(); });
$('autoSwitch').addEventListener('click', toggleAuto);
addEventListener('hashchange', showView);
document.addEventListener('visibilitychange', () => { if (!document.hidden) { loadLive(); load(); } });

// -- Start --
all('[data-ranges]').forEach((el) => { el.innerHTML = RANGES.map(([k, name]) => `<button type="button" data-range="${k}">${name}</button>`).join(''); });
all('[data-req-head]').forEach((el) => { el.innerHTML = REQUEST_COLUMNS; });
state.range = stored('range', RANGES.map(([k]) => k), '30d');
state.metric = stored('heatmapMetric', Object.keys(METRICS), 'co2');
state.daily = stored('dailyView', ['chart', 'heatmap'], 'chart');
showControls();
showView();
loadLive();
setInterval(loadLive, LIVE_MS);
requestAnimationFrame(animatePower);
setInterval(() => { if (!document.hidden) { state.tick += 1; load(); } }, DATA_MS);
