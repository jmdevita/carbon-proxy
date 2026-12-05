const CIRC = 2 * Math.PI * 62;
const MAX_POWER_POINTS = 120; // 2 minutes at 1s intervals

// -- State --
let activeRange = 'today';
let activeSource = '';
let liveChartEnabled = true;

// -- Helpers --
function esc(s) { const e = document.createElement('span'); e.textContent = s; return e.innerHTML; }
function safeUrl(u) { try { const x = new URL(u); return (x.protocol==='https:'||x.protocol==='http:') ? x.href : ''; } catch(e) { return ''; } }
function fmt(n, d=2) { return n == null || isNaN(n) ? '0' : Number(n).toFixed(d); }
const _compact = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 });
function fmtShort(n) { if (n < 0.01 && n > 0) return n.toExponential(1); return n < 1000 ? fmt(n, n < 1 ? 4 : 1) : _compact.format(n); }
function fmtTime(iso) { if (!iso) return '--'; return new Date(iso).toLocaleTimeString([], {hour:'2-digit',minute:'2-digit',second:'2-digit'}); }
function fmtDur(ms) { return ms < 1000 ? ms+'ms' : (ms/1000).toFixed(1)+'s'; }
function srcTag(s) { return `<span class="tag tag-${s||'none'}">${s||'none'}</span>`; }

function setGauge(id, pct) {
  const offset = CIRC * (1 - Math.min(1, pct));
  document.getElementById(id).setAttribute('stroke-dashoffset', offset);
}

function logPct(val, base) { return val <= 0 ? 0 : Math.min(1, Math.log(1+val) / Math.log(1+base)); }

function toggleSection(id) {
  const el = document.getElementById(id);
  const arrow = document.getElementById(id + '-arrow');
  el.classList.toggle('collapsed');
  arrow.style.transform = el.classList.contains('collapsed') ? 'rotate(-90deg)' : '';
}

// -- Filters --
function getTimeRange() {
  const now = new Date();
  if (activeRange === 'today') {
    const start = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    return { since: start.toISOString(), until: null };
  } else if (activeRange === '7d') {
    const start = new Date(now.getTime() - 7*24*60*60*1000);
    return { since: start.toISOString(), until: null };
  } else if (activeRange === '30d') {
    const start = new Date(now.getTime() - 30*24*60*60*1000);
    return { since: start.toISOString(), until: null };
  }
  return { since: null, until: null };
}

function buildQuery(extra={}) {
  const range = getTimeRange();
  const params = new URLSearchParams();
  if (range.since) params.set('since', range.since);
  if (range.until) params.set('until', range.until);
  if (activeSource) params.set('source', activeSource);
  for (const [k,v] of Object.entries(extra)) {
    if (v != null) params.set(k, v);
  }
  const qs = params.toString();
  return qs ? '?' + qs : '';
}

// Filter event listeners
document.getElementById('timeFilter').addEventListener('click', (e) => {
  const btn = e.target.closest('.filter-btn');
  if (!btn) return;
  document.querySelectorAll('#timeFilter .filter-btn').forEach(b => b.classList.remove('active'));
  btn.classList.add('active');
  activeRange = btn.dataset.range;
  refreshAll();
});

document.getElementById('sourceFilter').addEventListener('change', (e) => {
  activeSource = e.target.value;
  refreshAll();
});

// -- Charts --
const chartDefaults = {
  responsive: true,
  maintainAspectRatio: false,
  animation: { duration: 300 },
  plugins: { legend: { labels: { color: '#888', boxWidth: 12, padding: 16, font: { size: 11 } } } },
  scales: {
    x: { ticks: { color: '#888', font: { size: 10 } }, grid: { color: '#2e2e2e' } },
    y: { ticks: { color: '#888', font: { size: 10 } }, grid: { color: '#2e2e2e' }, beginAtZero: true },
  },
};

// Power chart
const powerCtx = document.getElementById('powerChart').getContext('2d');
const powerChart = new Chart(powerCtx, {
  type: 'line',
  data: {
    labels: [],
    datasets: [
      { label: 'CPU (W)', data: [], borderColor: '#6bb3ff', backgroundColor: 'rgba(107,179,255,0.1)', borderWidth: 1.5, pointRadius: 0, fill: true, tension: 0.3 },
      { label: 'GPU (W)', data: [], borderColor: '#bffb4f', backgroundColor: 'rgba(191,251,79,0.1)', borderWidth: 1.5, pointRadius: 0, fill: true, tension: 0.3 },
      { label: 'Total (W)', data: [], borderColor: '#ff6b6b', backgroundColor: 'rgba(255,107,107,0.05)', borderWidth: 1.5, pointRadius: 0, fill: false, tension: 0.3, borderDash: [4,2] },
    ],
  },
  options: {
    ...chartDefaults,
    plugins: { ...chartDefaults.plugins, title: { display: false } },
    scales: {
      ...chartDefaults.scales,
      x: { ...chartDefaults.scales.x, display: true, ticks: { ...chartDefaults.scales.x.ticks, maxTicksLimit: 8 } },
      y: { ...chartDefaults.scales.y, title: { display: true, text: 'Watts', color: '#888', font: { size: 10 } } },
    },
  },
});

// Daily chart
const dailyCtx = document.getElementById('dailyChart').getContext('2d');
const dailyChart = new Chart(dailyCtx, {
  type: 'bar',
  data: { labels: [], datasets: [] },
  options: {
    ...chartDefaults,
    animation: false,
    plugins: { ...chartDefaults.plugins, title: { display: false } },
    scales: {
      ...chartDefaults.scales,
      x: { ...chartDefaults.scales.x, stacked: true },
      y: { ...chartDefaults.scales.y, stacked: true, title: { display: true, text: 'g CO2', color: '#888', font: { size: 10 } } },
    },
  },
});

const SOURCE_COLORS = [
  '#bffb4f', '#6bb3ff', '#ff6b6b', '#ffb432', '#c084fc',
  '#34d399', '#f472b6', '#fbbf24', '#67e8f9', '#a78bfa',
];

function getSourceColor(index) {
  return SOURCE_COLORS[index % SOURCE_COLORS.length];
}

// -- Data refresh --
async function loadSources() {
  try {
    const sources = await fetch('/carbon/sources').then(r => r.json());
    const select = document.getElementById('sourceFilter');
    const current = select.value;
    select.innerHTML = '<option value="">All Sources</option>';
    sources.forEach(s => {
      const opt = document.createElement('option');
      opt.value = s;
      opt.textContent = s;
      if (s === current) opt.selected = true;
      select.appendChild(opt);
    });
  } catch(e) {}
}

function toggleLiveChart() {
  liveChartEnabled = !liveChartEnabled;
  const btn = document.getElementById('liveToggle');
  btn.textContent = liveChartEnabled ? 'Pause' : 'Resume';
  btn.style.borderColor = liveChartEnabled ? '' : 'var(--primary)';
  btn.style.color = liveChartEnabled ? '' : 'var(--primary)';
}

function updatePowerChart(live) {
  if (!liveChartEnabled) return;

  const now = new Date().toLocaleTimeString([], {hour:'2-digit',minute:'2-digit',second:'2-digit'});
  const cpu = live.cpu_watts || 0;
  const gpu = live.gpu_watts || 0;
  const total = live.total_watts || 0;

  powerChart.data.labels.push(now);
  powerChart.data.datasets[0].data.push(cpu);
  powerChart.data.datasets[1].data.push(gpu);
  powerChart.data.datasets[2].data.push(total);

  // Trim to max points
  if (powerChart.data.labels.length > MAX_POWER_POINTS) {
    powerChart.data.labels.shift();
    powerChart.data.datasets.forEach(ds => ds.data.shift());
  }

  powerChart.update('none');
}

// -- Daily breakdown: bar chart + heatmap --
let _latestDaily = [];
let _latestHeatmap = [];

// Build query for heatmap: ignore time range, keep source filter only
function buildHeatmapQuery() {
  const params = new URLSearchParams();
  // The grid draws 53 weeks; two extra days cover timezone edges.
  const since = new Date(Date.now() - (HEATMAP_WEEKS * HEATMAP_DAYS + 2) * 86400000);
  params.set('since', since.toISOString());
  if (activeSource) params.set('source', activeSource);
  const qs = params.toString();
  return qs ? '?' + qs : '';
}

function getDailyView() { return localStorage.getItem('dailyView') === 'heatmap' ? 'heatmap' : 'chart'; }
function getHeatmapMetric() { return localStorage.getItem('heatmapMetric') || 'co2'; }

function applyDailyViewUI() {
  const view = getDailyView();
  document.getElementById('dailyChartCard').style.display = view === 'chart' ? '' : 'none';
  document.getElementById('heatmapCard').style.display = view === 'heatmap' ? '' : 'none';
  document.getElementById('dailyViewToggle').textContent = view === 'chart' ? 'Heatmap' : 'Bar chart';
  document.getElementById('heatmapMetric').style.display = view === 'heatmap' ? '' : 'none';
  document.getElementById('heatmapMetric').value = getHeatmapMetric();
}

function toggleDailyView() {
  localStorage.setItem('dailyView', getDailyView() === 'chart' ? 'heatmap' : 'chart');
  applyDailyViewUI();
  renderDaily();
}

function updateDailyView() {
  localStorage.setItem('heatmapMetric', document.getElementById('heatmapMetric').value);
  renderDaily();
}

function renderDaily() {
  if (getDailyView() === 'heatmap') renderHeatmap(_latestHeatmap, getHeatmapMetric());
  else renderDailyBarChart(_latestDaily);
}

function renderDailyBarChart(dailyData) {
  // Group by date, split by source
  const dateMap = {};
  const sourceSet = new Set();

  dailyData.forEach(row => {
    const date = row.date || 'unknown';
    const source = row.source || 'unknown';
    sourceSet.add(source);
    if (!dateMap[date]) dateMap[date] = {};
    dateMap[date][source] = (row.co2_kg || 0) * 1000; // convert to grams
  });

  const dates = Object.keys(dateMap).sort();
  const sources = Array.from(sourceSet).sort();

  dailyChart.data.labels = dates;
  dailyChart.data.datasets = sources.map((source, i) => ({
    label: source,
    data: dates.map(d => dateMap[d][source] || 0),
    backgroundColor: getSourceColor(i) + '88',
    borderColor: getSourceColor(i),
    borderWidth: 1,
    borderRadius: 3,
  }));

  dailyChart.update('none');
}

// YYYY-MM-DD for a Date in the browser's own timezone. toISOString() would
// convert to UTC first and shift the day for anyone east of Greenwich.
function localDateKey(d) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

// Aggregate daily data by date for the heatmap (collapses sources)
function aggregateByDate(dailyData, metric) {
  const m = {};
  dailyData.forEach(row => {
    const date = row.date;
    if (!date) return;
    let v = 0;
    if (metric === 'co2') v = (row.co2_kg || 0) * 1000;       // grams
    else if (metric === 'tokens') v = row.total_tokens || 0;
    else v = row.requests || 0;
    m[date] = (m[date] || 0) + v;
  });
  return m;
}

function fmtMetric(v, metric) {
  if (metric === 'co2') return fmt(v, 2) + ' g';
  if (metric === 'tokens') return v.toLocaleString();
  return String(v);
}

function metricLabel(metric) {
  return metric === 'co2' ? 'CO2' : metric === 'tokens' ? 'tokens' : 'requests';
}

const HEATMAP_WEEKS = 53;
const HEATMAP_DAYS = 7;
const CELL = 11;
const CELL_GAP = 3;

function renderHeatmap(dailyData, metric) {
  const container = document.getElementById('heatmap');
  if (!container) return;
  const byDate = aggregateByDate(dailyData, metric);

  // Build the past HEATMAP_WEEKS*7 days, ending with today, aligned so each column is a week (Sun-Sat).
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const end = new Date(today);
  // Find the most recent Saturday (or today if Saturday) so the rightmost column is the current week
  end.setDate(end.getDate() + (6 - end.getDay()));
  const start = new Date(end);
  start.setDate(start.getDate() - (HEATMAP_WEEKS * HEATMAP_DAYS - 1));

  // Compute max for color scale
  let max = 0;
  for (let i = 0; i < HEATMAP_WEEKS * HEATMAP_DAYS; i++) {
    const d = new Date(start);
    d.setDate(d.getDate() + i);
    if (d > today) continue;
    const k = localDateKey(d);
    if (byDate[k] > max) max = byDate[k];
  }

  // Color bucket: 0-4 based on log scale (so small values still show)
  const bucket = (v) => {
    if (v <= 0) return 0;
    if (max <= 0) return 0;
    const r = Math.log(1 + v) / Math.log(1 + max);
    if (r < 0.25) return 1;
    if (r < 0.5) return 2;
    if (r < 0.75) return 3;
    return 4;
  };

  const months = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
  const dayLabels = ['', 'Mon', '', 'Wed', '', 'Fri', ''];

  const labelW = 28;
  const monthH = 14;
  const innerW = HEATMAP_WEEKS * (CELL + CELL_GAP);
  const innerH = HEATMAP_DAYS * (CELL + CELL_GAP);
  const w = labelW + innerW;
  const h = monthH + innerH;

  let svg = `<svg viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" xmlns="http://www.w3.org/2000/svg">`;

  // Day-of-week labels
  for (let r = 0; r < HEATMAP_DAYS; r++) {
    if (!dayLabels[r]) continue;
    const y = monthH + r * (CELL + CELL_GAP) + CELL - 2;
    svg += `<text x="0" y="${y}" class="heatmap-axis">${dayLabels[r]}</text>`;
  }

  // Cells + month labels (label appears at first column of each new month,
  // skipped when too close to the previous label to avoid overlap).
  const MIN_LABEL_SPACING_PX = 30;
  let lastMonth = -1;
  let lastLabelX = -Infinity;
  for (let col = 0; col < HEATMAP_WEEKS; col++) {
    for (let row = 0; row < HEATMAP_DAYS; row++) {
      const d = new Date(start);
      d.setDate(d.getDate() + col * HEATMAP_DAYS + row);
      const future = d > today;
      const k = localDateKey(d);
      const v = byDate[k] || 0;
      const cls = future ? 'heatmap-cell heatmap-future' : `heatmap-cell heatmap-l${bucket(v)}`;
      const x = labelW + col * (CELL + CELL_GAP);
      const y = monthH + row * (CELL + CELL_GAP);
      const tip = future ? '' : `${k}: ${fmtMetric(v, metric)}`;
      svg += `<rect x="${x}" y="${y}" width="${CELL}" height="${CELL}" rx="2" class="${cls}">`;
      if (tip) svg += `<title>${tip}</title>`;
      svg += `</rect>`;

      // Month label only on the first row of the column when the month changes
      if (row === 0) {
        const m = d.getMonth();
        if (m !== lastMonth) {
          if (x - lastLabelX >= MIN_LABEL_SPACING_PX) {
            svg += `<text x="${x}" y="${monthH - 4}" class="heatmap-axis">${months[m]}</text>`;
            lastLabelX = x;
          }
          lastMonth = m;
        }
      }
    }
  }

  svg += '</svg>';
  container.innerHTML = svg;
}

function updateDailyChart(dailyData) {
  _latestDaily = dailyData || [];
  renderDaily();
}

// -- Auto-offset --
async function refreshAutoOffsetStatus() {
  let s;
  try {
    const r = await fetch('/carbon/auto_offset');
    s = await r.json();
  } catch (e) {
    return;
  }
  // Banner
  const banner = document.getElementById('autoOffsetBanner');
  const text = document.getElementById('autoOffsetBannerText');
  if (s.cap_exceeded) {
    const pendingG = (s.pending_grams || 0).toFixed(1);
    const cap = (s.daily_cap_cents / 100).toFixed(2);
    text.textContent = `Auto-offset hit $${cap} daily cap — ${pendingG} g of debt awaiting manual offset.`;
    banner.style.display = '';
  } else {
    banner.style.display = 'none';
  }
  // Settings card (only visible when modal is open, but safe to update either way)
  const cb = document.getElementById('autoOffsetEnabled');
  if (cb) cb.checked = !!s.enabled;
  const meta = document.getElementById('autoOffsetMeta');
  if (meta) {
    const spent = (s.today_spent_cents / 100).toFixed(2);
    const cap = (s.daily_cap_cents / 100).toFixed(2);
    meta.textContent = `Today: $${spent} / $${cap}`;
  }
}

async function toggleAutoOffset() {
  const cb = document.getElementById('autoOffsetEnabled');
  const desired = cb.checked;
  const key = getOffsetKey();
  if (!key) { cb.checked = !desired; return; }
  try {
    const r = await adminFetch('/carbon/auto_offset/toggle', key, 'POST', {enabled: desired});
    if (!r.ok) {
      cb.checked = !desired;
      const status = document.getElementById('offsetStatus');
      if (status) {
        status.textContent = 'Auto-offset toggle failed (auth?)';
        status.style.color = 'var(--red)';
      }
      return;
    }
    refreshAutoOffsetStatus();
  } catch (e) {
    cb.checked = !desired;
  }
}

// Equivalents carousel state
let _carouselItems = [];
let _carouselGreen = false;
let _carouselColor = 'var(--muted)';

// Build the carousel DOM once with empty placeholders. Subsequent refreshes only
// update text/class on existing nodes, so scroll position and momentum aren't disturbed.
function ensureCarouselDom() {
  const track = document.getElementById('equivTrack');
  const carousel = document.getElementById('equivCarousel');
  if (!track || !carousel || !_carouselItems.length) return;
  const needed = _carouselItems.length * 3;
  if (track.children.length === needed) return;
  const cell = `<div class="equiv">
    <div class="equiv-icon"><span class="mdi"></span></div>
    <div class="equiv-number"></div>
    <div class="equiv-desc"></div>
  </div>`;
  track.innerHTML = cell.repeat(needed);
  // Start centered in the middle copy so dragging either way has buffer
  carousel.scrollLeft = track.scrollWidth / 3;
}

function renderCarousel() {
  ensureCarouselDom();
  const track = document.getElementById('equivTrack');
  if (!track || !_carouselItems.length) return;
  const n = _carouselItems.length;
  for (let k = 0; k < track.children.length; k++) {
    const item = _carouselItems[k % n];
    const node = track.children[k];
    const iconWrap = node.firstElementChild;
    iconWrap.style.color = _carouselColor;
    iconWrap.firstElementChild.className = 'mdi ' + item.icon;
    node.children[1].textContent = fmtEq(item.val || 0);
    node.children[2].textContent = _carouselGreen ? item.green : item.red;
  }
}

function fmtEq(v) { return v < 0.01 && v > 0 ? '<0.01' : v >= 1000 ? (v/1000).toFixed(1)+'k' : fmt(v, v < 1 ? 2 : 1); }

// Whether carbon intensity is dynamic (electricityMap configured); set by
// refreshLive and read by refreshData to decide if the energy gauge shows.
let _showEnergy = false;

// Live power strip + chart. Cheap (reads the latest in-memory sample), so it
// polls every few seconds.
async function refreshLive() {
  const live = await fetch('/carbon/live').then(r=>r.json()).catch(()=>null);
  if (!live) return;

  _showEnergy = live.dynamic_carbon_intensity || false;
  document.getElementById('energyGauge').style.display = _showEnergy ? '' : 'none';
  document.querySelector('.gauges').style.gap = _showEnergy ? '24px' : '64px';

  document.getElementById('cpuW').textContent = fmt(live.cpu_watts,1) + 'W';
  // An integrated GPU's power is part of the CPU package reading, not separate.
  document.getElementById('gpuW').textContent =
    live.gpu_method === 'in_cpu_package' ? 'in CPU' : fmt(live.gpu_watts,1) + 'W';
  document.getElementById('totalW').textContent = fmt(live.total_watts,1) + 'W';
  document.getElementById('pSource').textContent = `${live.power_source} (${live.cpu_method}/${live.gpu_method})`;
  document.getElementById('activeR').textContent = live.active_requests || 0;
  updatePowerChart(live);
}

// Everything backed by database queries. Polled slowly; also runs on filter
// changes and the Refresh button.
async function refreshData() {
  const [summary, balance, daily, dailyAll, reqs, offsets] = await Promise.all([
    fetch('/carbon/summary' + buildQuery()).then(r=>r.json()).catch(()=>({})),
    fetch('/carbon/balance').then(r=>r.json()).catch(()=>({})),
    fetch('/carbon/daily' + buildQuery()).then(r=>r.json()).catch(()=>[]),
    fetch('/carbon/daily' + buildHeatmapQuery()).then(r=>r.json()).catch(()=>[]),
    fetch('/carbon/requests' + buildQuery({limit:50})).then(r=>r.json()).catch(()=>[]),
    fetch('/carbon/offsets?limit=20').then(r=>r.json()).catch(()=>[]),
  ]);
  // /carbon/summary already carries the equivalents for the same filters.
  const equiv = summary.equivalents || {};
  const showEnergy = _showEnergy;

  // Gauges
  const kwh = summary.total_energy_kwh || 0;
  const co2 = summary.total_co2_grams || 0;
  const totalReqs = summary.total_requests || 0;
  const totalTokens = summary.total_tokens || 0;
  if (showEnergy) {
    document.getElementById('gEnergy').textContent = fmtShort(kwh);
    setGauge('gaugeEnergy', logPct(kwh, 10));
  }
  document.getElementById('gEmissions').textContent = fmtShort(co2);
  document.getElementById('gRequests').textContent = totalReqs;
  document.getElementById('gTokens').textContent = fmtShort(totalTokens);
  setGauge('gaugeEmissions', logPct(co2, 1000));
  setGauge('gaugeRequests', logPct(totalReqs, 1000));
  setGauge('gaugeTokens', logPct(totalTokens, 1000000));

  // Equivalents carousel: red labels when in debt, green when carbon-negative
  const isGreen = (balance.balance_grams || 0) <= 0 && (balance.total_offset_grams || 0) > 0;
  const eqColor = isGreen ? 'var(--primary)' : 'var(--red)';
  // When carbon-negative, equivalents represent the surplus offset (not emissions).
  // All equivalents are linear in CO2 grams, so we scale by surplus/emitted.
  const emittedG = summary.total_co2_grams || 0;
  const surplusG = Math.abs(balance.balance_grams || 0);
  const eqScale = isGreen && emittedG > 0 ? surplusG / emittedG : 1;
  const scaleEq = (v) => (typeof v === 'number' ? v * eqScale : v);
  const items = [
    { icon: 'mdi-car', val: scaleEq(equiv.cars_per_year), green: 'cars off the road*', red: 'cars on the road*' },
    { icon: 'mdi-home-lightning-bolt', val: scaleEq(equiv.homes_energy_per_year), green: 'homes energy offset*', red: 'homes energy equivalent*' },
    { icon: 'mdi-airplane', val: scaleEq(equiv.flights_la_nyc), green: 'flights LA-NYC offset', red: 'flights LA-NYC equivalent' },
    { icon: 'mdi-tree', val: scaleEq(equiv.trees_to_offset_yearly), green: 'trees/yr offset', red: 'trees/yr to neutralize' },
    { icon: 'mdi-cellphone', val: scaleEq(equiv.smartphone_charges), green: 'phone charges offset', red: 'phone charges equivalent' },
    { icon: 'mdi-magnify', val: scaleEq(equiv.google_searches), green: 'Google searches offset', red: 'Google searches equivalent' },
    { icon: 'mdi-road-variant', val: scaleEq(equiv.km_driven), green: 'km not driven', red: 'km driven equivalent' },
    { icon: 'mdi-television-play', val: scaleEq(equiv.streaming_hours), green: 'streaming hrs offset', red: 'streaming hrs equivalent' },
    { icon: 'mdi-email', val: scaleEq(equiv.emails_sent), green: 'emails offset', red: 'emails equivalent' },
    { icon: 'mdi-coffee', val: scaleEq(equiv.coffee_cups), green: 'coffees offset', red: 'coffees equivalent' },
    { icon: 'mdi-kettle', val: scaleEq(equiv.kettle_boils), green: 'kettle boils offset', red: 'kettle boils equivalent' },
    { icon: 'mdi-washing-machine', val: scaleEq(equiv.laundry_loads), green: 'laundry loads offset', red: 'laundry loads equivalent' },
    { icon: 'mdi-food-steak', val: scaleEq(equiv.beef_burgers), green: 'beef burgers offset', red: 'beef burgers equivalent' },
    { icon: 'mdi-robot', val: scaleEq(equiv.chatgpt_queries), green: 'ChatGPT queries offset', red: 'ChatGPT queries equivalent' },
  ];
  _carouselItems = items;
  _carouselGreen = isGreen;
  _carouselColor = eqColor;
  renderCarousel();

  // Balance
  const emitted = balance.total_co2_grams || 0;
  const off = balance.total_offset_grams || 0;
  const bal = balance.balance_grams || 0;
  const trees = balance.trees_planted || 0;
  const pct = emitted > 0 ? Math.min(100, (off / emitted) * 100) : 0;

  const balBar = document.getElementById('balanceBar');
  balBar.style.width = pct + '%';
  balBar.className = 'balance-bar-fill' + (bal > 0 ? ' deficit' : '');

  document.getElementById('balanceText').textContent =
    bal > 0 ? `${fmt(bal,2)}g remaining debt`
    : bal < 0 ? `Carbon negative (+${fmt(Math.abs(bal),2)}g surplus)`
    : 'Net zero';
  document.getElementById('balanceText').style.color = bal > 0 ? 'var(--red)' : 'var(--primary)';
  document.getElementById('balanceLeft').textContent =
    `${fmt(off,2)}g neutralized` + (trees > 0 ? ` | ${trees} trees` : '');
  document.getElementById('balanceRight').textContent = `${fmt(pct,0)}% neutralized`;

  // Daily chart (bar = filtered; heatmap = all-time, source-filtered only)
  _latestHeatmap = dailyAll || [];
  updateDailyChart(daily);

  // Auto-offset banner + settings card
  refreshAutoOffsetStatus();

  // Daily table
  const dTb = document.getElementById('dailyTb');
  dTb.innerHTML = daily.length ? daily.slice(0,30).map(r => `<tr>
    <td>${esc(r.date||'')}</td><td>${esc(r.source)}</td><td>${r.requests}</td>
    <td>${(r.total_tokens||0).toLocaleString()}</td><td>${fmt(r.energy_kwh,4)}</td><td>${fmt(r.co2_kg,6)}</td>
  </tr>`).join('') : '<tr><td colspan="6" style="color:var(--muted);text-align:center;">No data</td></tr>';

  // Requests table
  const rTb = document.getElementById('reqTb');
  rTb.innerHTML = reqs.length ? reqs.map(r => `<tr>
    <td>${fmtTime(r.timestamp)}</td><td>${esc(r.source)}</td><td>${esc(r.model)}</td>
    <td>${r.tokens_in}</td><td>${r.tokens_out}</td><td>${fmtDur(r.duration_ms)}</td>
    <td>${fmt(r.energy_joules/1000,2)}kJ</td><td>${fmt(r.co2_grams,4)}g</td><td>${srcTag(r.power_source)}</td>
  </tr>`).join('') : '<tr><td colspan="9" style="color:var(--muted);text-align:center;">No data</td></tr>';

  // Offsets table
  const oTb = document.getElementById('offTb');
  oTb.innerHTML = offsets.length ? offsets.map(r => `<tr>
    <td>${fmtTime(r.timestamp)}</td><td>${esc(r.provider)}</td><td>${fmt(r.co2_grams_offset,2)}</td>
    <td>${r.cost_cents ? '$'+(r.cost_cents/100).toFixed(2) : '--'}</td>
    <td>${r.tree_count||'--'}</td>
    <td>${r.certificate_url&&safeUrl(r.certificate_url) ? '<a href="'+esc(safeUrl(r.certificate_url))+'" target="_blank" rel="noopener" style="color:var(--primary);">View</a>' : '--'}</td>
  </tr>`).join('') : '<tr><td colspan="6" style="color:var(--muted);text-align:center;">No offsets</td></tr>';
}

async function refreshAll() {
  // Live first so the energy-gauge visibility is known before data renders.
  await refreshLive();
  await refreshData();
}

// The stored admin key, without prompting. Background loads (the 30s poll)
// use this so a page without a key shows a locked state instead of a prompt.
function storedOffsetKey() {
  const key = localStorage.getItem('offset_api_key');
  return key ? key.trim() : null;
}

function getOffsetKey() {
  let key = localStorage.getItem('offset_api_key');
  if (!key) {
    key = prompt('Enter your offset API key:');
    if (key) localStorage.setItem('offset_api_key', key.trim());
  }
  return key ? key.trim() : null;
}

// Call a management endpoint with the admin key. A 401 means the stored key
// is wrong, so forget it and let the next action prompt for a new one.
async function adminFetch(url, key, method, body) {
  const headers = {'Authorization': 'Bearer ' + key};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const r = await fetch(url, {
    method, headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  if (r.status === 401) localStorage.removeItem('offset_api_key');
  return r;
}

// -- API Keys management --
const IDLE_THRESHOLD_DAYS = 30;
const FRESH_THRESHOLD_HOURS = 24;
let _apiKeyLabelsById = {};
let _apiKeyById = {};            // id -> full key row, used by drilldown
let _expandedKeyId = null;       // currently-open drilldown
let _publicApiUrl = null;        // populated from /carbon/api_keys/_client_config
let _newKeyToken = null;         // plaintext, lives only while reveal modal is open
let _newKeyLabel = null;
let _activeSnippet = 'curl';
let _renamingKeyId = null;        // set during inline rename; skips polled re-renders

function fmtDate(iso) {
  if (!iso) return '--';
  const d = new Date(iso);
  const today = new Date();
  if (d.toDateString() === today.toDateString()) return fmtTime(iso);
  return d.toLocaleDateString([], {month: 'short', day: 'numeric'});
}

// Relative-time formatter scoped to dashboard sensibilities: anything older
// than a couple weeks falls back to absolute date so the cards don't claim
// "42d ago" for a year-old key.
function fmtRel(iso) {
  if (!iso) return 'never';
  const ms = Date.now() - new Date(iso).getTime();
  if (ms < 0) return 'just now';
  const s = Math.floor(ms / 1000);
  if (s < 60) return s <= 5 ? 'just now' : s + 's ago';
  const m = Math.floor(s / 60);
  if (m < 60) return m + ' min ago';
  const h = Math.floor(m / 60);
  if (h < 24) return h + ' hr ago';
  const d = Math.floor(h / 24);
  if (d < 14) return d + 'd ago';
  return fmtDate(iso);
}

function daysSince(iso) {
  if (!iso) return Infinity;
  return (Date.now() - new Date(iso).getTime()) / 86400000;
}

function badgeFor(key) {
  if (key.revoked_at) return '<span class="badge badge-revoked">Revoked</span>';
  const createdDays = daysSince(key.created_at);
  // Never-used keys: fresh if under the 24h grace window, otherwise idle
  // based on creation age (not last_used_at, which is null).
  if (!key.last_used_at) {
    if (createdDays * 24 < FRESH_THRESHOLD_HOURS) {
      return '<span class="badge badge-fresh">New</span>';
    }
    return `<span class="badge badge-idle">Unused ${Math.floor(createdDays)}d</span>`;
  }
  const usedDays = daysSince(key.last_used_at);
  if (usedDays > IDLE_THRESHOLD_DAYS) {
    return `<span class="badge badge-idle">Idle ${Math.floor(usedDays)}d</span>`;
  }
  return '<span class="badge badge-active">Active</span>';
}

// Build a sparkline path from the 7-day daily_series. Always renders something
// (dotted baseline when there's no activity) so the card layout stays stable.
function renderSparkline(series, w = 140, h = 26) {
  if (!series || !series.length) {
    return `<svg class="sparkline" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none">
      <line x1="0" y1="${h-2}" x2="${w}" y2="${h-2}" class="spark-empty"/></svg>`;
  }
  const max = Math.max(1, ...series.map(d => d.requests || 0));
  const empty = series.every(d => (d.requests || 0) === 0);
  if (empty) {
    return `<svg class="sparkline" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none">
      <line x1="0" y1="${h-2}" x2="${w}" y2="${h-2}" class="spark-empty"/></svg>`;
  }
  const stepX = w / (series.length - 1 || 1);
  const pad = 2;
  const pts = series.map((d, i) => {
    const x = i * stepX;
    const y = h - pad - ((d.requests || 0) / max) * (h - pad * 2);
    return [x, y];
  });
  const line = pts.map(([x, y], i) => `${i === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`).join(' ');
  const area = `M0,${h} L${line.slice(1)} L${w},${h} Z`;
  return `<svg class="sparkline" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none">
    <path d="${area}" class="spark-area"/>
    <path d="${line}" class="spark-line"/>
  </svg>`;
}

async function loadApiKeys() {
  // Hold off the polled re-render while the user is mid-rename. Without this,
  // the 30s setInterval would yank the input element out from under their cursor.
  if (_renamingKeyId != null) return;
  const showRevoked = document.getElementById('apiKeyShowRevoked').checked;
  const grid = document.getElementById('apiKeysGrid');
  const key = storedOffsetKey();
  if (!key) { renderKeysLocked(grid); return; }
  try {
    const r = await adminFetch('/carbon/api_keys?include_revoked=' + showRevoked, key, 'GET');
    if (r.status === 401 || r.status === 403) { renderKeysLocked(grid); return; }
    if (!r.ok) throw new Error('list failed');
    const keys = await r.json();
    if (!keys.length) {
      grid.innerHTML = '<div class="keys-empty">No keys yet. Click "New Key" to create one.</div>';
      _apiKeyLabelsById = {};
      _apiKeyById = {};
      return;
    }
    _apiKeyLabelsById = {};
    _apiKeyById = {};
    grid.innerHTML = keys.map(k => {
      _apiKeyLabelsById[k.id] = k.label;
      _apiKeyById[k.id] = k;
      return renderKeyCard(k);
    }).join('');

    // Hydrate per-card head stats (req count + sparkline) in parallel.
    // Fire-and-forget so cards appear instantly; values fill in as they
    // arrive. Skip revoked keys -- their head stats are blanked by design.
    keys.filter(k => !k.revoked_at).forEach(k => loadKeyStats(k.id));

    // If a drilldown was open, re-expand it so periodic refresh doesn't slam it shut.
    if (_expandedKeyId != null && _apiKeyById[_expandedKeyId]) {
      const card = document.querySelector(`.key-card[data-key-id="${_expandedKeyId}"]`);
      if (card) card.classList.add('expanded');
      // loadKeyStats was already fired by the forEach above; expanded card's
      // drilldown body will populate as part of that same fetch.
    }
  } catch (e) {
    grid.innerHTML = '<div class="keys-empty" style="color:var(--red);">Failed to load API keys.</div>';
  }
}

// Listing keys needs the admin key. Ask for it only when the user clicks.
function renderKeysLocked(grid) {
  _apiKeyLabelsById = {};
  _apiKeyById = {};
  grid.innerHTML = `<div class="keys-empty">Enter the admin key to view API keys.
    <div style="margin-top:8px;"><button class="btn" style="font-size:0.72rem;padding:4px 10px;" onclick="unlockApiKeys()">Unlock</button></div></div>`;
}

function unlockApiKeys() {
  if (getOffsetKey()) loadApiKeys();
}

function renderKeyCard(k) {
  const revoked = !!k.revoked_at;
  const used = daysSince(k.last_used_at);
  const idleWarn = !revoked && used > IDLE_THRESHOLD_DAYS && isFinite(used)
    ? `<div class="key-meta-item key-meta-warn"><i class="mdi mdi-alert-circle-outline"></i> consider revoking</div>`
    : '';
  const notes = k.notes
    ? `<div class="key-notes">${esc(k.notes)}</div>`
    : '';
  return `<div class="key-card ${revoked ? 'revoked' : ''}" data-key-id="${k.id}">
    <div class="key-card-head" onclick="toggleKeyCard(event, ${k.id})">
      <div class="key-main">
        <div class="key-row1">
          <div class="key-label">${esc(k.label)}</div>
          ${badgeFor(k)}
        </div>
        ${notes}
        <div class="key-meta">
          <div class="key-meta-item"><i class="mdi mdi-calendar-blank"></i> created ${fmtRel(k.created_at)}</div>
          <div class="key-meta-item"><i class="mdi mdi-clock-outline"></i> last used <strong>${fmtRel(k.last_used_at)}</strong></div>
          ${idleWarn}
        </div>
      </div>
      <div class="key-stats">
        <div class="key-stat-block" data-key-totals="${k.id}">
          <div class="key-stat-row">
            <div class="key-stat">
              <div><span class="key-stat-num">--</span></div>
              <div class="key-stat-label">7d req</div>
            </div>
          </div>
          ${renderSparkline(null)}
        </div>
        ${revoked ? '' : '<div class="key-expand-arrow"><i class="mdi mdi-chevron-down"></i></div>'}
      </div>
    </div>
    <div class="key-drilldown" id="drilldown-${k.id}"></div>
  </div>`;
}

async function toggleKeyCard(ev, keyId) {
  const card = document.querySelector(`.key-card[data-key-id="${keyId}"]`);
  if (!card || card.classList.contains('revoked')) return;
  // Inline rename input shouldn't double as a toggle.
  if (ev && ev.target && ev.target.closest('.key-rename-input')) return;

  const isOpen = card.classList.contains('expanded');
  // Close any other open card -- only one drilldown at a time keeps the page tidy.
  document.querySelectorAll('.key-card.expanded').forEach(c => {
    if (c !== card) c.classList.remove('expanded');
  });
  if (isOpen) {
    card.classList.remove('expanded');
    _expandedKeyId = null;
    return;
  }
  card.classList.add('expanded');
  _expandedKeyId = keyId;
  await loadKeyStats(keyId);
}

async function loadKeyStats(keyId) {
  const totalsBlock = document.querySelector(`[data-key-totals="${keyId}"]`);
  const drill = document.getElementById('drilldown-' + keyId);
  if (!drill) return;
  drill.innerHTML = '<div class="keys-empty" style="padding:14px;">Loading...</div>';
  try {
    const key = storedOffsetKey();
    if (!key) throw new Error('no admin key');
    const r = await adminFetch(`/carbon/api_keys/${keyId}/stats?range=7d`, key, 'GET');
    if (!r.ok) throw new Error('stats fetch failed');
    const s = await r.json();
    const t = s.totals || {};

    // Update the always-visible head stats (req count + sparkline) in place.
    if (totalsBlock) {
      totalsBlock.innerHTML = `
        <div class="key-stat-row">
          <div class="key-stat">
            <div><span class="key-stat-num">${(t.total_requests || 0).toLocaleString()}</span></div>
            <div class="key-stat-label">7d req</div>
          </div>
          <div class="key-stat">
            <div><span class="key-stat-num">${fmt(t.total_co2_grams || 0, 2)}</span><span class="key-stat-unit">g CO2</span></div>
            <div class="key-stat-label">7d</div>
          </div>
        </div>
        ${renderSparkline(s.daily_series)}`;
    }

    // Drilldown: 4 mini-stats + recent requests slice.
    const primaryRow = s.primary_model
      ? `<div class="drilldown-subhead">primary model: <strong style="color:var(--text);">${esc(s.primary_model)}</strong></div>`
      : '';
    const reqsBody = (s.recent_requests || []).length
      ? s.recent_requests.map(r => `<tr>
          <td>${fmtRel(r.timestamp)}</td>
          <td>${esc(r.model || '--')}</td>
          <td>${r.tokens_in}</td>
          <td>${r.tokens_out}</td>
          <td>${fmtDur(r.duration_ms)}</td>
          <td>${fmt(r.co2_grams, 4)}g</td>
        </tr>`).join('')
      : '<tr><td colspan="6" style="color:var(--muted);text-align:center;">No requests recorded for this key yet.</td></tr>';

    drill.innerHTML = `
      <div class="drilldown-actions">
        <button class="btn" style="font-size:0.7rem;padding:3px 10px;" onclick="event.stopPropagation();startRename(${keyId})">Rename</button>
        <button class="btn" style="font-size:0.7rem;padding:3px 10px;" onclick="event.stopPropagation();regenerateApiKey(${keyId})">Regenerate</button>
        <button class="btn btn-danger" style="font-size:0.7rem;padding:3px 10px;" onclick="event.stopPropagation();revokeApiKey(${keyId})">Revoke</button>
      </div>
      <div class="drilldown-grid">
        <div class="mini-stat">
          <div class="mini-stat-num">${(t.total_requests || 0).toLocaleString()}</div>
          <div class="mini-stat-label">Requests</div>
        </div>
        <div class="mini-stat">
          <div class="mini-stat-num">${fmtShort(t.total_tokens || 0)}</div>
          <div class="mini-stat-label">Tokens</div>
        </div>
        <div class="mini-stat">
          <div class="mini-stat-num">${fmt(t.total_energy_kwh || 0, 4)}<small>kWh</small></div>
          <div class="mini-stat-label">Energy</div>
        </div>
        <div class="mini-stat">
          <div class="mini-stat-num">${fmt(t.total_co2_grams || 0, 2)}<small>g</small></div>
          <div class="mini-stat-label">CO2</div>
        </div>
      </div>
      ${primaryRow}
      <div class="drilldown-subhead">Recent requests</div>
      <table class="mini-table">
        <thead><tr><th>When</th><th>Model</th><th>In</th><th>Out</th><th>Dur</th><th>CO2</th></tr></thead>
        <tbody>${reqsBody}</tbody>
      </table>`;
  } catch (e) {
    drill.innerHTML = '<div class="keys-empty" style="color:var(--red);padding:14px;">Failed to load stats.</div>';
  }
}

function startRename(keyId) {
  const card = document.querySelector(`.key-card[data-key-id="${keyId}"]`);
  if (!card) return;
  const labelEl = card.querySelector('.key-label');
  const current = _apiKeyLabelsById[keyId] || '';
  // Replace label text with an input that submits on Enter / blur.
  const input = document.createElement('input');
  input.type = 'text';
  input.value = current;
  input.maxLength = 64;
  input.className = 'key-rename-input';
  _renamingKeyId = keyId;
  let committed = false;
  const finish = () => { _renamingKeyId = null; };
  const commit = async () => {
    if (committed) return; committed = true;
    const newLabel = input.value.trim();
    if (!newLabel || newLabel === current) {
      labelEl.textContent = current;
      finish();
      return;
    }
    const key = getOffsetKey();
    if (!key) { labelEl.textContent = current; finish(); return; }
    try {
      const r = await adminFetch('/carbon/api_keys/' + keyId, key, 'PATCH', {label: newLabel});
      if (!r.ok) {
        labelEl.textContent = current;
        finish();
        alert('Rename failed.');
        return;
      }
      finish();
      loadApiKeys();
    } catch (e) {
      labelEl.textContent = current;
      finish();
    }
  };
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); commit(); }
    else if (e.key === 'Escape') { committed = true; labelEl.textContent = current; finish(); }
  });
  input.addEventListener('blur', commit);
  input.addEventListener('click', (e) => e.stopPropagation());
  labelEl.textContent = '';
  labelEl.appendChild(input);
  input.focus();
  input.select();
}

// -- Create-key wizard (step 2: token reveal + snippets) --

async function fetchClientConfig() {
  if (_publicApiUrl !== null) return _publicApiUrl;
  try {
    const r = await fetch('/carbon/api_keys/_client_config');
    const d = await r.json();
    _publicApiUrl = d.public_api_url || window.location.origin;
  } catch (e) {
    _publicApiUrl = window.location.origin;
  }
  return _publicApiUrl;
}

function snippetFor(name, token, label, apiBase) {
  // All templates are stitched as escaped HTML; we color via inline spans
  // (no innerHTML from the user -- only `token` and `label`, which we esc()).
  const tok = `<span class="snippet-token">${esc(token)}</span>`;
  const lbl = esc(label || 'my-client');
  if (name === 'curl') {
    return `<span class="snippet-comment"># Test the new token</span>
curl ${esc(apiBase)}/v1/chat/completions \\
  -H <span class="snippet-str">"Content-Type: application/json"</span> \\
  -H <span class="snippet-str">"Authorization: Bearer ${tok}"</span> \\
  -d <span class="snippet-str">'{
    "model": "gpt-oss-120b",
    "messages": [{"role": "user", "content": "hello"}]
  }'</span>`;
  }
  if (name === 'python') {
    return `<span class="snippet-comment"># pip install openai</span>
<span class="snippet-key">from</span> openai <span class="snippet-key">import</span> OpenAI

client = OpenAI(
    base_url=<span class="snippet-str">"${esc(apiBase)}/v1"</span>,
    api_key=<span class="snippet-str">"${tok}"</span>,
)

resp = client.chat.completions.create(
    model=<span class="snippet-str">"gpt-oss-120b"</span>,
    messages=[{<span class="snippet-str">"role"</span>: <span class="snippet-str">"user"</span>, <span class="snippet-str">"content"</span>: <span class="snippet-str">"hello"</span>}],
)
<span class="snippet-key">print</span>(resp.choices[<span class="snippet-str">0</span>].message.content)`;
  }
  if (name === 'openwebui') {
    return `<span class="snippet-comment"># Settings -> Connections -> "+ Add OpenAI API Connection"</span>

<span class="snippet-key">API Base URL</span>:  ${esc(apiBase)}/v1
<span class="snippet-key">API Key</span>:       ${tok}
<span class="snippet-key">Prefix ID</span>:     ${lbl}  <span class="snippet-comment"># optional, namespaces model names</span>

<span class="snippet-comment"># Then "Verify Connection" -- models should populate automatically.</span>`;
  }
  if (name === 'claudecode') {
    return `<span class="snippet-comment"># One-shot env vars for the current shell:</span>
<span class="snippet-key">export</span> ANTHROPIC_BASE_URL=<span class="snippet-str">"${esc(apiBase)}"</span>
<span class="snippet-key">export</span> ANTHROPIC_AUTH_TOKEN=<span class="snippet-str">"${tok}"</span>
claude

<span class="snippet-comment"># Or persist via ~/.claude/settings.json:</span>
{
  <span class="snippet-str">"env"</span>: {
    <span class="snippet-str">"ANTHROPIC_BASE_URL"</span>: <span class="snippet-str">"${esc(apiBase)}"</span>,
    <span class="snippet-str">"ANTHROPIC_AUTH_TOKEN"</span>: <span class="snippet-str">"${tok}"</span>
  }
}`;
  }
  return '';
}

function renderSnippet(name) {
  if (!_newKeyToken) return;
  _activeSnippet = name;
  document.querySelectorAll('#snippetTabs .snippet-tab').forEach(t => {
    t.classList.toggle('active', t.dataset.snippet === name);
  });
  document.getElementById('snippetContent').innerHTML =
    snippetFor(name, _newKeyToken, _newKeyLabel, _publicApiUrl || window.location.origin);
}

function copySnippet() {
  // Copy from .textContent so the snippet-* color spans don't pollute the clipboard.
  const text = document.getElementById('snippetContent').textContent;
  const btn = document.getElementById('snippetCopyBtn');
  navigator.clipboard.writeText(text).then(() => {
    btn.textContent = 'Copied!';
    setTimeout(() => { btn.textContent = 'Copy'; }, 1500);
  }).catch(() => {
    const range = document.createRange();
    range.selectNode(document.getElementById('snippetContent'));
    window.getSelection().removeAllRanges();
    window.getSelection().addRange(range);
  });
}

function openCreateKeyModal() {
  document.getElementById('createKeyForm').style.display = '';
  document.getElementById('createKeyReveal').style.display = 'none';
  document.getElementById('createKeyTitle').textContent = 'Create API Key';
  document.getElementById('createKeyLabel').value = '';
  document.getElementById('createKeyNotes').value = '';
  document.getElementById('createKeyStatus').textContent = '';
  document.getElementById('createKeyStatus').style.color = '';
  document.getElementById('createKeyConfirm').disabled = false;
  document.getElementById('createKeyConfirm').textContent = 'Create';
  document.getElementById('createKeyModal').classList.add('active');
  document.getElementById('createKeyLabel').focus();
  // Warm the cache so the snippet step renders instantly with the right URL.
  fetchClientConfig();
}

function closeCreateKeyModal() {
  document.getElementById('createKeyModal').classList.remove('active');
  // Wipe the plaintext token from the DOM + module state -- it would
  // otherwise linger until the next create or a page refresh.
  document.getElementById('createKeyToken').textContent = '';
  document.getElementById('snippetContent').innerHTML = '';
  _newKeyToken = null;
  _newKeyLabel = null;
  _activeSnippet = 'curl';
  loadApiKeys();  // refresh list in case a key was created
}

async function createApiKey() {
  const label = document.getElementById('createKeyLabel').value.trim();
  const notes = document.getElementById('createKeyNotes').value.trim();
  const status = document.getElementById('createKeyStatus');
  const btn = document.getElementById('createKeyConfirm');

  if (!label) {
    status.textContent = 'Label is required.';
    status.style.color = 'var(--red)';
    return;
  }
  const key = getOffsetKey();
  if (!key) return;

  btn.disabled = true;
  btn.textContent = 'Creating...';
  status.textContent = '';
  status.style.color = '';

  try {
    const r = await adminFetch('/carbon/api_keys', key, 'POST', {label, notes});
    const d = await r.json();
    if (!r.ok) {
      status.textContent = d.detail || 'Failed to create key.';
      status.style.color = 'var(--red)';
      btn.disabled = false;
      btn.textContent = 'Create';
      return;
    }
    // Swap form for reveal + snippets
    document.getElementById('createKeyForm').style.display = 'none';
    document.getElementById('createKeyReveal').style.display = '';
    document.getElementById('createKeyTitle').textContent = 'Connect a client';
    document.getElementById('createKeyToken').textContent = d.token;
    _newKeyToken = d.token;
    _newKeyLabel = label;
    await fetchClientConfig();
    renderSnippet(_activeSnippet);
  } catch (e) {
    status.textContent = 'Network error.';
    status.style.color = 'var(--red)';
    btn.disabled = false;
    btn.textContent = 'Create';
  }
}

async function copyNewToken() {
  const token = document.getElementById('createKeyToken').textContent;
  const btn = document.getElementById('copyTokenBtn');
  try {
    await navigator.clipboard.writeText(token);
    btn.textContent = 'Copied!';
    setTimeout(() => { btn.textContent = 'Copy'; }, 1500);
  } catch (e) {
    // Fallback: select the code block
    const range = document.createRange();
    range.selectNode(document.getElementById('createKeyToken'));
    window.getSelection().removeAllRanges();
    window.getSelection().addRange(range);
  }
}

async function revokeApiKey(id) {
  const label = _apiKeyLabelsById[id] || 'this key';
  if (!confirm(`Revoke API key "${label}"?\n\nIt will stop working at the Cloudflare edge within ~60 seconds.`)) return;
  const key = getOffsetKey();
  if (!key) return;

  try {
    const r = await adminFetch('/carbon/api_keys/' + id, key, 'DELETE');
    if (!r.ok) {
      const d = await r.json().catch(() => ({}));
      alert(d.detail || 'Failed to revoke key.');
      return;
    }
    const d = await r.json();
    if (d.warning) alert('Key revoked locally, but: ' + d.warning);
    if (_expandedKeyId === id) _expandedKeyId = null;
    loadApiKeys();
  } catch (e) {
    alert('Network error revoking key.');
  }
}

async function regenerateApiKey(id) {
  const label = _apiKeyLabelsById[id] || 'this key';
  if (!confirm(`Regenerate API key "${label}"?\n\nYou get a new token. The current token stops working at the Cloudflare edge within ~60 seconds, so update every client that uses it.`)) return;
  const key = getOffsetKey();
  if (!key) return;

  try {
    const r = await adminFetch(`/carbon/api_keys/${id}/regenerate`, key, 'POST');
    const d = await r.json().catch(() => ({}));
    if (!r.ok) {
      alert(d.detail || 'Failed to regenerate key.');
      return;
    }
    // Reuse the create modal's reveal step: same one-time token + snippets.
    document.getElementById('createKeyForm').style.display = 'none';
    document.getElementById('createKeyReveal').style.display = '';
    document.getElementById('createKeyTitle').textContent = `New token for "${d.label}"`;
    document.getElementById('createKeyToken').textContent = d.token;
    _newKeyToken = d.token;
    _newKeyLabel = d.label;
    document.getElementById('createKeyModal').classList.add('active');
    await fetchClientConfig();
    renderSnippet(_activeSnippet);
    if (d.kv_warning) alert('Token regenerated, but: ' + d.kv_warning);
  } catch (e) {
    alert('Network error regenerating key.');
  }
}

// Snippet tab click delegation -- a single listener handles all four tabs
// regardless of when the create modal is rendered.
document.addEventListener('click', (e) => {
  const tab = e.target.closest('#snippetTabs .snippet-tab');
  if (tab && tab.dataset.snippet) renderSnippet(tab.dataset.snippet);
});

async function openOffsetModal() {
  const modal = document.getElementById('offsetModal');
  const input = document.getElementById('offsetAmount');
  const status = document.getElementById('offsetStatus');
  status.textContent = '';
  document.getElementById('quoteSection').style.display = 'none';
  document.getElementById('confirmOffsetBtn').style.display = 'none';
  document.getElementById('quoteBtn').style.display = '';

  // Pre-fill with current balance
  try {
    const r = await fetch('/carbon/balance');
    const bal = await r.json();
    const grams = Math.ceil(bal.balance_grams || 0);
    input.value = grams > 0 ? grams : '';
    if (grams <= 0) status.textContent = 'No carbon debt to offset.';
  } catch(e) { input.value = ''; }

  modal.classList.add('active');
  input.focus();

  // Auto-fetch quote if there's a balance
  if (input.value && parseFloat(input.value) > 0) fetchQuote();
}

function closeOffsetModal() {
  document.getElementById('offsetModal').classList.remove('active');
}

function clearQuote() {
  document.getElementById('quoteSection').style.display = 'none';
  document.getElementById('confirmOffsetBtn').style.display = 'none';
  document.getElementById('quoteBtn').style.display = '';
}

async function fetchQuote() {
  const grams = parseFloat(document.getElementById('offsetAmount').value);
  if (!grams || grams <= 0) return;

  const status = document.getElementById('offsetStatus');
  const quoteBtn = document.getElementById('quoteBtn');
  quoteBtn.disabled = true; quoteBtn.textContent = 'Quoting...';
  status.textContent = '';

  try {
    const r = await fetch('/carbon/quote?co2_grams=' + grams);
    const d = await r.json();

    if (!d.quotes || !d.quotes.length) {
      status.textContent = 'No quotes available. Check provider configuration.';
      quoteBtn.disabled = false; quoteBtn.textContent = 'Get Quote';
      return;
    }

    let html = '';
    for (const q of d.quotes) {
      const cost = q.cost_cents ? '$' + (q.cost_cents / 100).toFixed(2) : 'Pre-funded';
      const requestedG = parseFloat(document.getElementById('offsetAmount').value);
      const roundedUp = q.amount_kg * 1000 > requestedG;
      const kgLabel = roundedUp ? `${q.amount_kg} kg (rounded up from ${requestedG}g)` : `${q.amount_kg} kg`;
      html += `<div class="modal-quote-row"><span>${esc(q.provider)}</span><span>${kgLabel}</span></div>`;
      html += `<div class="modal-quote-row"><span>Estimated cost</span><span class="modal-quote-cost">${cost}</span></div>`;
    }
    document.getElementById('quoteDetails').innerHTML = html;
    document.getElementById('quoteSection').style.display = '';
    document.getElementById('confirmOffsetBtn').style.display = '';
    quoteBtn.style.display = 'none';
  } catch(e) {
    status.textContent = 'Failed to get quote.';
  }
  quoteBtn.disabled = false; quoteBtn.textContent = 'Get Quote';
}

async function confirmOffset() {
  const key = getOffsetKey();
  if (!key) return;

  const grams = parseFloat(document.getElementById('offsetAmount').value);
  if (!grams || grams <= 0) return;

  const btn = document.getElementById('confirmOffsetBtn');
  const status = document.getElementById('offsetStatus');
  btn.disabled = true; btn.textContent = 'Purchasing...';
  status.textContent = '';

  try {
    const r = await adminFetch('/carbon/offset?co2_grams=' + grams, key, 'POST');
    const d = await r.json();
    if (r.ok) {
      // Show cost in status
      const results = d.results || [];
      const costs = results.map(r => r.cost_cents ? '$' + (r.cost_cents / 100).toFixed(2) : 'pre-funded').join(', ');
      status.textContent = 'Offset purchased! Cost: ' + costs;
      status.style.color = 'var(--primary)';
      btn.textContent = 'Done!';
      refreshAll();
      setTimeout(() => { closeOffsetModal(); status.style.color = ''; }, 2000);
    } else {
      status.textContent = d.detail || d.message || 'Offset failed';
      status.style.color = 'var(--red)';
      btn.textContent = 'Purchase';
      btn.disabled = false;
    }
  } catch(e) {
    status.textContent = 'Network error';
    status.style.color = 'var(--red)';
    btn.textContent = 'Purchase';
    btn.disabled = false;
  }
}

// -- Init --
applyDailyViewUI();
loadSources();
loadApiKeys();
refreshAll();
setInterval(refreshLive, 3000);      // Power strip + chart every 3s
setInterval(refreshData, 30000);     // Database-backed panels every 30s
setInterval(loadSources, 60000);     // Refresh source list every minute
setInterval(loadApiKeys, 30000);     // Refresh API keys (last_used_at) every 30s
// Equivalents carousel: continuous auto-scroll with drag + wheel control
(function setupCarousel() {
  const carousel = document.getElementById('equivCarousel');
  if (!carousel) return;
  const AUTO_PX_PER_FRAME = 0.4; // ~24px/sec
  const PAUSE_AFTER_INTERACT_MS = 1500;
  const MOMENTUM_FRICTION = 0.94;     // multiplied each frame, blends toward ambient
  const MOMENTUM_MAX = 60;            // cap px/frame to avoid runaway flings
  // Ambient momentum is what auto-scroll looks like in momentum-space.
  // scrollLeft -= momentum, and forward auto-scroll is scrollLeft += AUTO_PX_PER_FRAME,
  // so the equivalent ambient momentum is the negative of the forward speed.
  const AMBIENT_MOMENTUM = -AUTO_PX_PER_FRAME;

  let isDown = false, startX = 0, startScroll = 0;
  let lastX = 0, lastT = 0, velocity = 0;
  let momentum = AMBIENT_MOMENTUM;
  let pausedUntil = 0; // wheel/trackpad uses this; drag uses momentum directly

  function wrap() {
    const third = carousel.scrollWidth / 3;
    if (!third) return;
    if (carousel.scrollLeft >= third * 2) carousel.scrollLeft -= third;
    else if (carousel.scrollLeft < third * 0.5) carousel.scrollLeft += third;
  }

  function tick() {
    if (!isDown) {
      if (Date.now() > pausedUntil) {
        // Decay momentum exponentially toward ambient drift, regardless of sign.
        // A forward fling slows to ambient; a reverse fling slows, reverses, and resumes ambient.
        momentum = AMBIENT_MOMENTUM + (momentum - AMBIENT_MOMENTUM) * MOMENTUM_FRICTION;
        carousel.scrollLeft -= momentum;
      } else {
        // Wheel/trackpad in progress — let the user drive; reset momentum so we resume cleanly.
        momentum = AMBIENT_MOMENTUM;
      }
    }
    wrap();
    requestAnimationFrame(tick);
  }
  requestAnimationFrame(tick);

  carousel.addEventListener('mousedown', (e) => {
    isDown = true;
    startX = e.pageX;
    startScroll = carousel.scrollLeft;
    lastX = e.pageX;
    lastT = performance.now();
    velocity = 0;
    momentum = 0;
    carousel.classList.add('dragging');
    e.preventDefault();
  });
  window.addEventListener('mouseup', () => {
    if (!isDown) return;
    isDown = false;
    carousel.classList.remove('dragging');
    // Convert velocity (px/ms) to px/frame (~16.67ms) and clamp.
    // Sign convention: scrollLeft -= momentum, so positive velocity (drag right) yields
    // positive momentum which decreases scrollLeft → reverse direction. Symmetric for fling-left.
    momentum = Math.max(-MOMENTUM_MAX, Math.min(MOMENTUM_MAX, velocity * 16.67));
    // No pause window — let momentum decay smoothly back to ambient.
    pausedUntil = 0;
  });
  window.addEventListener('mousemove', (e) => {
    if (!isDown) return;
    carousel.scrollLeft = startScroll - (e.pageX - startX);
    const now = performance.now();
    const dt = now - lastT;
    if (dt > 0) {
      // Smooth velocity with EMA for stability
      const instant = (e.pageX - lastX) / dt; // px/ms (positive = drag right)
      velocity = velocity * 0.6 + instant * 0.4;
    }
    lastX = e.pageX;
    lastT = now;
  });

  // Wheel/trackpad: pause auto-scroll briefly so user motion isn't fought
  carousel.addEventListener('wheel', (e) => {
    // Translate vertical wheel to horizontal scroll if user has no horizontal delta
    if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
      carousel.scrollLeft += e.deltaY;
      e.preventDefault();
    }
    pausedUntil = Date.now() + PAUSE_AFTER_INTERACT_MS;
  }, { passive: false });
})();
