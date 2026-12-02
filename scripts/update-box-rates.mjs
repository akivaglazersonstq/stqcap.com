// Auto-updates the box-spread benchmark rates on box-spreads.html from the
// official U.S. Treasury daily par yield curve (free, no API key).
// Run by .github/workflows/update-box-rates.yml on a schedule.
//
// It rewrites only the block between the BOX_RATES_START / BOX_RATES_END
// markers in box-spreads.html. Nothing else is touched.

import { readFileSync, writeFileSync } from 'node:fs';

const PAGE = new URL('../box-spreads.html', import.meta.url);
const RATES_PAGE = new URL('../box-spread-rates.html', import.meta.url);

function feedUrl(yyyymm) {
  return `https://home.treasury.gov/resource-center/data-chart-center/interest-rates/pages/xml?data=daily_treasury_yield_curve&field_tdr_date_value_month=${yyyymm}`;
}

// Treasury's December 2026 site migration moved the par yield curve here
// (slug "par-yield-curve"; discovered via the TextView page's dfu bundle).
const BASE = 'https://home.treasury.gov/resource-center/data-chart-center/interest-rates';
function currentMonthCsvUrl() {
  return `${BASE}/current-month/par-yield-curve/csv/current-month.csv`;
}
function archiveCsvUrl(year) {
  return `${BASE}/daily-treasury-rate-archives/par-yield-curve-rates-${year}.csv`;
}

// Parses the Treasury daily-rates CSV into the same {date, raw} shape the XML
// path produces, with raw as a field-name -> value map.
const CSV_COLS = { '1 Yr': 'BC_1YEAR', '2 Yr': 'BC_2YEAR', '3 Yr': 'BC_3YEAR', '5 Yr': 'BC_5YEAR', '7 Yr': 'BC_7YEAR', '10 Yr': 'BC_10YEAR', '20 Yr': 'BC_20YEAR', '30 Yr': 'BC_30YEAR' };
function latestCsvEntry(csv) {
  const lines = csv.trim().split(/\r?\n/);
  if (lines.length < 2) return null;
  const header = lines[0].split(',').map(h => h.replace(/"/g, '').trim());
  const idx = {};
  for (const [col, name] of Object.entries(CSV_COLS)) {
    const i = header.indexOf(col);
    if (i >= 0) idx[name] = i;
  }
  if (idx.BC_1YEAR == null) return null;
  let best = null;
  for (const line of lines.slice(1)) {
    const cells = line.split(',').map(c => c.replace(/"/g, '').trim());
    const date = new Date(cells[0]);
    if (isNaN(date)) continue;
    const vals = {};
    for (const [name, i] of Object.entries(idx)) {
      const v = parseFloat(cells[i]);
      if (Number.isFinite(v)) vals[name] = v;
    }
    if (vals.BC_1YEAR == null) continue;
    if (!best || date > best.date) best = { date, raw: vals };
  }
  return best;
}

function ym(d) {
  return `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

async function fetchText(url) {
  const res = await fetch(url, { headers: { 'User-Agent': 'stqcap-rate-updater' } });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return res.text();
}

// Namespace-agnostic: Treasury has shipped these fields as <d:BC_1YEAR>,
// <m:BC_1YEAR> and bare <BC_1YEAR> at various times.
function field(entry, name) {
  if (typeof entry === 'object') return entry[name] ?? null;  // CSV path
  const m = entry.match(new RegExp(`<(?:\\w+:)?${name}[^>]*>([^<]*)</`));
  if (!m || m[1].trim() === '') return null;
  const v = parseFloat(m[1]);
  return Number.isFinite(v) ? v : null;
}

// Returns the most recent entry (with a usable 1Y yield) from a month's feed.
function latestEntry(xml) {
  const entries = xml.split(/<entry[\s>]/).slice(1);
  let best = null;
  for (const e of entries) {
    const dm = e.match(/<(?:\w+:)?NEW_DATE[^>]*>([^<]+)</);
    if (!dm) continue;
    const date = new Date(dm[1]);
    if (field(e, 'BC_1YEAR') == null) continue;
    if (!best || date > best.date) best = { date, raw: e };
  }
  return best;
}

async function getCurve() {
  const now = new Date();
  let entry = null;
  const year = now.getUTCFullYear();
  const candidates = [
    ['current-month csv', currentMonthCsvUrl(), latestCsvEntry],
    ['archive csv ' + year, archiveCsvUrl(year), latestCsvEntry],
    ['archive csv ' + (year - 1), archiveCsvUrl(year - 1), latestCsvEntry],
    ['legacy xml', feedUrl(ym(now)), latestEntry],
  ];
  for (const [kind, url, parse] of candidates) {
    try {
      const body = await fetchText(url);
      const e = parse(body);
      if (!e) {
        console.error(`warn: ${kind} parsed to no usable entries (${body.length} bytes). First 300 chars:`);
        console.error(body.slice(0, 300).replace(/\s+/g, ' '));
        continue;
      }
      entry = e;
      console.log(`Using ${kind}: latest entry ${e.date.toISOString().slice(0, 10)}`);
      break;
    } catch (err) {
      console.error(`warn: ${kind}: ${err.message}`);
    }
  }
  if (!entry) throw new Error('No Treasury data found in current or previous month.');

  const r = entry.raw;
  const pct = (n) => (n == null ? null : +(n / 100).toFixed(4)); // percent -> decimal, 4dp
  const y1 = pct(field(r, 'BC_1YEAR'));
  const y2 = pct(field(r, 'BC_2YEAR'));
  const y3 = pct(field(r, 'BC_3YEAR'));
  const y5 = pct(field(r, 'BC_5YEAR'));
  const y7 = pct(field(r, 'BC_7YEAR'));
  const y10 = pct(field(r, 'BC_10YEAR'));
  const y20 = pct(field(r, 'BC_20YEAR'));
  const y30 = pct(field(r, 'BC_30YEAR'));
  // 4Y is not published; interpolate linearly between 3Y and 5Y.
  const y4 = y3 != null && y5 != null ? +((y3 + y5) / 2).toFixed(4) : null;

  if ([y1, y2, y3, y5].some((v) => v == null)) {
    throw new Error('Treasury feed missing a required tenor (1/2/3/5Y).');
  }

  const asOf = entry.date.toLocaleDateString('en-US', {
    year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC',
  });

  const isoDate = entry.date.toISOString().slice(0, 10);

  return { y1, y2, y3, y4, y5, y7, y10, y20, y30, asOf, isoDate };
}

function buildBlock(c) {
  const rates = { 1: c.y1, 2: c.y2, 3: c.y3, 4: c.y4 ?? +((c.y3 + c.y5) / 2).toFixed(4), 5: c.y5 };
  const ratesStr = `{${Object.entries(rates).map(([k, v]) => `${k}:${v}`).join(',')}}`;
  const curve = [
    ['1 Year', c.y1], ['2 Year', c.y2], ['3 Year', c.y3], ['5 Year', c.y5],
    ['7 Year', c.y7], ['10 Year', c.y10], ['20 Year', c.y20], ['30 Year', c.y30],
  ].filter(([, v]) => v != null);
  const curveStr = '[' + curve.map(([l, v]) => `{label:'${l}',rate:${v}}`).join(',') + ']';
  return [
    '/* BOX_RATES_START - auto-updated daily by scripts/update-box-rates.mjs (U.S. Treasury par yield curve) */',
    `var STQ_RATES=${ratesStr};`,
    `var STQ_AS_OF='${c.asOf}';`,
    `var STQ_CURVE=${curveStr};`,
    '/* BOX_RATES_END */',
  ].join('\n');
}

// Static HTML table for box-spread-rates.html (rendered server-side so
// crawlers that don't execute JS still see the numbers).
function buildTable(c) {
  const pct = (v) => (v * 100).toFixed(2) + '%';
  const y4 = c.y4 ?? +((c.y3 + c.y5) / 2).toFixed(4);
  const rows = [
    ['1 Year', c.y1], ['2 Year', c.y2], ['3 Year', c.y3], ['4 Year', y4], ['5 Year', c.y5],
  ].map(([l, v]) => `      <tr><td>${l}</td><td>${pct(v)}</td></tr>`).join('\n');
  return [
    '<!-- BOX_RATES_TABLE_START : auto-updated daily by scripts/update-box-rates.mjs (U.S. Treasury par yield curve) -->',
    `    <p class="rates-asof">Benchmark curve as of ${c.asOf}</p>`,
    '    <table class="rates-table">',
    '      <tr><th>Term</th><th>U.S. Treasury par yield</th></tr>',
    rows,
    '    </table>',
    '    <!-- BOX_RATES_TABLE_END -->',
  ].join('\n');
}

const curve = await getCurve();

const targets = [
  { file: PAGE, re: /\/\* BOX_RATES_START[\s\S]*?BOX_RATES_END \*\//, block: buildBlock(curve), name: 'box-spreads.html' },
  { file: RATES_PAGE, re: /<!-- BOX_RATES_TABLE_START[\s\S]*?BOX_RATES_TABLE_END -->/, block: buildTable(curve), name: 'box-spread-rates.html' },
];

let changed = false;
for (const t of targets) {
  const html = readFileSync(t.file, 'utf8');
  if (!t.re.test(html)) throw new Error(`Rate markers not found in ${t.name}`);
  const updated = html.replace(t.re, t.block);
  if (updated !== html) {
    writeFileSync(t.file, updated);
    changed = true;
    console.log(`Updated ${t.name}`);
  }
}
if (!changed) {
  console.log('No change in rates.');
} else {
  // Freshness signals for search engines and AI crawlers: the Dataset's
  // dateModified on the rates page, and <lastmod> for both rate pages.
  const iso = curve.isoDate;
  const rates = readFileSync(RATES_PAGE, 'utf8');
  writeFileSync(RATES_PAGE, rates
    .replace(/("dateModified": ")[^"]*(")/g, `$1${iso}$2`));
  const sitemapUrl = new URL('../sitemap.xml', import.meta.url);
  let sm = readFileSync(sitemapUrl, 'utf8');
  for (const page of ['box-spread-rates.html', 'box-spreads.html']) {
    const re = new RegExp(`(<loc>https://stqcap\\.com/${page.replace('.', '\\.')}</loc>\\s*<lastmod>)[^<]*(</lastmod>)`);
    sm = sm.replace(re, `$1${iso}$2`);
  }
  writeFileSync(sitemapUrl, sm);
  console.log(`Treasury curve as of ${curve.asOf}: 1Y ${(curve.y1 * 100).toFixed(2)}%, 3Y ${(curve.y3 * 100).toFixed(2)}%, 5Y ${(curve.y5 * 100).toFixed(2)}%`);
}
