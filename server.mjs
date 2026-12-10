import { createServer } from 'node:http';
import { readFile, writeFile, mkdir, stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(ROOT, 'web', 'data');
const CACHE_DIR = process.env.CACHE_DIR || (process.env.VERCEL ? path.join('/tmp', 'india-mandi-signal') : path.join(ROOT, '.cache'));
const CACHE_FILE = path.join(CACHE_DIR, 'last-good.json');
const SNAPSHOT_CACHE_DIR = path.join(CACHE_DIR, 'snapshots');
const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || '127.0.0.1';
const ARRIVAL_HISTORY_DAYS = 14;
const AG_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  Accept: 'application/json',
  Origin: 'https://agmarknet.gov.in',
  Referer: 'https://agmarknet.gov.in/',
};
const norm = (value) => String(value || '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, ' ').trim();
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const refreshesByCommodity = new Map();
const trendRefreshesByCommodity = new Map();
let knownData = null;
const knownDataByCommodity = new Map();
const trendCache = new Map();
let seasonalArrivalCache = null;

async function readJson(file) {
  return JSON.parse(await readFile(file, 'utf8'));
}

function reportingMarketIds(directory) {
  const ids = directory.reportingMarketIds;
  return Array.isArray(ids)
    ? ids.map(Number).filter(Number.isFinite)
    : directory.markets.map((market) => Number(market.id)).filter(Number.isFinite);
}

async function fetchText(url, { headers = {}, attempts = 3, timeout = 30000 } = {}) {
  let lastError;
  for (let n = 0; n < attempts; n += 1) {
    try {
      const response = await fetch(url, { headers: { ...headers }, signal: AbortSignal.timeout(timeout) });
      if (!response.ok) throw new Error('Source returned HTTP ' + response.status);
      return await response.text();
    } catch (error) {
      lastError = error;
      if (n + 1 < attempts) await delay(300 * (n + 1));
    }
  }
  throw lastError;
}

async function fetchJson(url, options = {}) {
  const text = await fetchText(url, options);
  try { return JSON.parse(text); } catch { throw new Error('Source returned an unreadable response.'); }
}

function indiaDateIso() {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(new Date());
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${values.year}-${values.month}-${values.day}`;
}

function feedDateLabel(isoDate) {
  const match = String(isoDate || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  return match ? `${match[3]}/${match[2]}/${match[1]}` : '';
}

const normName = (value) => String(value || '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, ' ').trim();

function buildCropPriceEntries(records, cropDefinitions, stateFilter = 'all') {
  const requestedState = normName(stateFilter);
  return cropDefinitions.map((crop) => {
    const names = new Set(crop.matches.map(normName));
    const matched = records.filter((row) => names.has(normName(row.commodity))
      && (requestedState === 'all' || normName(row.state) === requestedState));
    const newest = matched.map((row) => String(row.arrival_date || '')).sort((a, b) => {
      const parse = (value) => { const [day, month, year] = value.split('/').map(Number); return new Date(year, month - 1, day).getTime(); };
      return parse(b) - parse(a);
    })[0] || '';
    const rows = matched.filter((row) => row.arrival_date === newest).map((row) => ({
      market: String(row.market || ''), district: String(row.district || ''), state: String(row.state || ''),
      commodity: String(row.commodity || crop.name), variety: String(row.variety || ''), grade: String(row.grade || ''),
      modalPricePerKg: row.modal_price !== null && row.modal_price !== '' && Number.isFinite(Number(row.modal_price)) ? Number((Number(row.modal_price) / 100).toFixed(2)) : null,
      minPricePerKg: row.min_price !== null && row.min_price !== '' && Number.isFinite(Number(row.min_price)) ? Number((Number(row.min_price) / 100).toFixed(2)) : null,
      maxPricePerKg: row.max_price !== null && row.max_price !== '' && Number.isFinite(Number(row.max_price)) ? Number((Number(row.max_price) / 100).toFixed(2)) : null,
      reportDate: newest,
    }));
    const priceRows = rows.filter((row) => Number.isFinite(row.modalPricePerKg) && row.modalPricePerKg > 0);
    const priceValues = priceRows.map((row) => row.modalPricePerKg).sort((a, b) => a - b);
    const middle = Math.floor(priceValues.length / 2);
    const medianPricePerKg = !priceValues.length ? null : priceValues.length % 2
      ? priceValues[middle] : Number(((priceValues[middle - 1] + priceValues[middle]) / 2).toFixed(2));
    return { ...crop, reportDate: newest, marketCount: new Set(priceRows.map((row) => row.market + '|' + row.state)).size,
      medianPricePerKg, rows: priceRows.sort((a, b) => a.modalPricePerKg - b.modalPricePerKg) };
  });
}

async function mapWithLimit(items, limit, fn) {
  const results = new Array(items.length);
  let cursor = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const index = cursor++;
      if (index >= items.length) return;
      results[index] = await fn(items[index]);
    }
  }));
  return results;
}

function numeric(value) {
  if (value === null || value === undefined || value === '' || String(value).toUpperCase() === 'NR') return null;
  const number = Number(String(value).replaceAll(',', ''));
  return Number.isFinite(number) ? number : null;
}

async function weeklyTrend(market, commodityId, force = false) {
  const cacheKey = market.id + '|' + commodityId;
  const saved = trendCache.get(cacheKey);
  if (!force && saved && Date.now() - saved.fetchedAt < 4 * 60 * 60 * 1000) return saved.trend;
  const url = 'https://api.agmarknet.gov.in/v1/prices-and-arrivals/market-price/lastweek?marketId=' + market.id + '&stateId=' + market.stateId + '&commodityId=' + commodityId + '&includeExcel=false';
  const data = await fetchJson(url, { headers: AG_HEADERS, attempts: 1, timeout: 10000 });
  if (!data?.success || !Array.isArray(data.data) || data.data.length === 0) return null;
  const dateKeys = (data.columns || []).map((item) => item.key).filter((key) => /^\d{4}-\d{2}-\d{2}$/.test(key)).sort();
  if (dateKeys.length < 2) return null;
  const series = dateKeys.map((date) => {
    const values = data.data.map((row) => numeric(row[date])).filter((value) => value !== null).sort((a, b) => a - b);
    if (!values.length) return null;
    const middle = Math.floor(values.length / 2);
    const median = values.length % 2 ? values[middle] : (values[middle - 1] + values[middle]) / 2;
    return { date, modalPricePerKg: Number((median / 100).toFixed(2)), reports: values.length };
  }).filter(Boolean);
  if (series.length < 2) return null;
  const first = series[0];
  const last = series[series.length - 1];
  const changePct = first.modalPricePerKg > 0 ? Number((((last.modalPricePerKg - first.modalPricePerKg) / first.modalPricePerKg) * 100).toFixed(1)) : null;
  const trend = { firstDate: first.date, lastDate: last.date, firstPricePerKg: first.modalPricePerKg, lastPricePerKg: last.modalPricePerKg, changePct, reportedDays: series.length, series };
  trendCache.set(cacheKey, { trend, fetchedAt: Date.now() });
  return trend;
}

async function fetchArrivalReport(marketIds, commodityId, date, retryAttempts = 2) {
  if (!marketIds.length) throw new Error('The latest directory refresh found no fruit or vegetable reporting markets.');
  const endpoint = 'https://api.agmarknet.gov.in/v1/dashboard-data/';
  const allRows = [];
  let page = 1;
  let pages = 1;
  let coverage = null;
  do {
    const commodityIds = Array.isArray(commodityId) ? commodityId.map(Number) : [Number(commodityId)];
    const body = { dashboard: 'market_details_sp', commodity: commodityIds, date, market: marketIds.map(Number), limit: 500, page, format: 'json' };
    let payload;
    let lastError;
    for (let attempt = 0; attempt < retryAttempts; attempt += 1) {
      try {
        payload = null;
        const response = await fetch(endpoint, {
          method: 'POST',
          headers: { ...AG_HEADERS, 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(15000),
        });
        const raw = await response.text();
        if (!response.ok) {
          const error = new Error('AGMARKNET arrivals returned HTTP ' + response.status);
          error.status = response.status;
          throw error;
        }
        try { payload = JSON.parse(raw); } catch { throw new Error('AGMARKNET arrivals returned unreadable data.'); }
        const noDataAvailable = payload?.status === false
          && Array.isArray(payload?.data) && payload.data.length === 0
          && /no data available/i.test(String(payload.message || ''));
        if (noDataAvailable) payload = { status: 'success', data: { records: [], count: 0 }, pagination: { total_pages: 1 } };
        if (payload?.status !== 'success' || !Array.isArray(payload?.data?.records)) {
          throw new Error(payload?.message || 'AGMARKNET arrivals report was unavailable.');
        }
        break;
      } catch (error) {
        lastError = error;
        if (attempt + 1 < retryAttempts && error.status !== 403 && error.status !== 429) await delay(800 * (attempt + 1));
        else break;
      }
    }
    if (!payload) throw lastError || new Error('AGMARKNET arrivals report was unavailable.');
    allRows.push(...payload.data.records);
    coverage = payload.data.count || coverage;
    pages = Math.max(1, Number(payload.pagination?.total_pages) || 1);
    page += 1;
    if (page <= pages) await delay(500);
  } while (page <= pages);

  const seen = new Set();
  const duplicateMarketRows = [];
  const rows = [];
  for (const row of allRows) {
    const id = Number(row.mkt_id);
    if (!Number.isFinite(id)) continue;
    const commodityId = Number(row.cmdt_id);
    const rowKey = `${id}|${commodityId}`;
    if (seen.has(rowKey)) { duplicateMarketRows.push(id); continue; }
    seen.add(rowKey);
    rows.push({
      commodityId,
      marketId: id,
      market: String(row.mkt_name || ''),
      state: String(row.state_name || ''),
      district: String(row.district_name || ''),
      commodity: String(row.cmdt_name || ''),
      arrivalDate: date,
      arrivalQuantity: numeric(row.arrival_qty),
      arrivalUnit: String(row.unit_name_arrival || ''),
      weightedModalPricePerKg: numeric(row.modal_price_wt) === null ? null : Number((numeric(row.modal_price_wt) / 100).toFixed(2)),
      priceUnit: String(row.unit_name_price || ''),
      reportStatus: String(row.status || ''),
    });
  }
  return { rows, coverage, duplicateMarketRows };
}

async function fetchLatestArrivalReport(marketIds, commodityId) {
  const today = indiaDateIso();
  const dates = Array.from({ length: 14 }, (_, index) => {
    const date = new Date(today + 'T00:00:00Z');
    date.setUTCDate(date.getUTCDate() - index);
    return date.toISOString().slice(0, 10);
  });
  for (const date of dates) {
    const report = await fetchArrivalReport(marketIds, commodityId, date, 1);
    const hasPriceOrArrival = report.rows.some((row) =>
      (Number.isFinite(row.weightedModalPricePerKg) && row.weightedModalPricePerKg > 0)
      || (Number.isFinite(row.arrivalQuantity) && row.arrivalQuantity > 0));
    if (hasPriceOrArrival) return { ...report, date };
  }
  throw new Error('AGMARKNET has no price or arrival rows for this produce in the last 14 days.');
}

function dateWindow(endDate, days = ARRIVAL_HISTORY_DAYS) {
  const end = new Date(endDate + 'T00:00:00Z');
  if (!Number.isFinite(end.getTime())) return [];
  return Array.from({ length: days }, (_, index) => {
    const date = new Date(end);
    date.setUTCDate(end.getUTCDate() - (days - index - 1));
    return date.toISOString().slice(0, 10);
  });
}

async function fetchArrivalHistory(marketIds, commodityId, endDate, currentRows, previousSnapshot) {
  const dates = dateWindow(endDate);
  const sameCommodity = Number(previousSnapshot?.commodity?.id) === Number(commodityId);
  const saved = sameCommodity ? previousSnapshot?.arrivalHistoryByDate || {} : {};
  const byDate = {};
  for (const date of dates) {
    const item = saved[date];
    if (item?.status === 'ok' && Array.isArray(item.rows)) byDate[date] = item;
  }
  if (endDate && Array.isArray(currentRows)) {
    byDate[endDate] = { status: 'ok', fetchedAt: new Date().toISOString(), rows: currentRows };
  }

  const missingDates = dates.filter((date) => date !== endDate && !byDate[date]);
  const fetched = await mapWithLimit(missingDates, 8, async (date) => {
    try {
      const result = await fetchArrivalReport(marketIds, commodityId, date, 1);
      return { date, item: { status: 'ok', fetchedAt: new Date().toISOString(), rows: result.rows }, error: null };
    } catch (error) {
      return { date, item: null, error: error.message || 'Arrival history unavailable.' };
    }
  });
  for (const result of fetched) if (result.item) byDate[result.date] = result.item;

  const rows = dates.flatMap((date) => (byDate[date]?.rows || []).map((row) => ({ ...row, arrivalDate: date })));
  const errors = fetched.filter((item) => item.error).map((item) => ({ date: item.date, message: item.error }));
  return {
    rows,
    byDate,
    windowStart: dates[0] || '',
    windowEnd: dates.at(-1) || '',
    daysCovered: Object.keys(byDate).length,
    errors,
  };
}

async function buildSnapshot(commodityId, force = false, previousSnapshot = null) {
  const startedAt = new Date().toISOString();
  const [marketDirectory, commodityDirectory] = await Promise.all([
    readJson(path.join(DATA_DIR, 'markets.json')),
    readJson(path.join(DATA_DIR, 'commodities.json')),
  ]);
  const commodity = commodityDirectory.commodities.find((item) => Number(item.id) === Number(commodityId));
  if (!commodity) throw new Error('Choose a fruit or vegetable from the official commodity list.');

  const commodityByName = new Map(commodityDirectory.commodities.map((item) => [norm(item.name), item]));
  const queryMarketIds = reportingMarketIds(marketDirectory);
  const arrivalDate = await fetchLatestArrivalReport(queryMarketIds, commodity.id);
  const latestLabel = feedDateLabel(arrivalDate.date);
  const rows = arrivalDate.rows
    .filter((row) => Number.isFinite(row.weightedModalPricePerKg) && row.weightedModalPricePerKg > 0)
    .map((row) => ({
      marketId: row.marketId, market: row.market, state: row.state, district: row.district,
      commodityId: commodity.id, commodity: commodity.name, group: commodity.group,
      variety: 'All reported varieties', grade: 'Not reported', arrivalDate: latestLabel,
      minPricePerKg: null, modalPricePerKg: row.weightedModalPricePerKg, maxPricePerKg: null,
      sourceUnit: row.priceUnit || 'Rs./Quintal',
    }));
  const arrivals = arrivalDate;
  const arrivalError = null;
  const history = arrivalDate
    ? await fetchArrivalHistory(queryMarketIds, commodity.id, arrivalDate.date, arrivals.rows, previousSnapshot)
    : { rows: [], byDate: {}, windowStart: '', windowEnd: '', daysCovered: 0, errors: [] };
  const activeIds = new Set([...rows.map((row) => Number(row.marketId)), ...arrivals.rows.map((row) => Number(row.marketId))]);
  const activeMarkets = marketDirectory.markets.filter((market) => activeIds.has(Number(market.id)));
  const previousIsFreshForDate = previousSnapshot
    && Number(previousSnapshot.commodity?.id) === Number(commodity.id)
    && previousSnapshot.latestDate === latestLabel
    && Date.now() - new Date(previousSnapshot.completedAt || 0).getTime() < 4 * 60 * 60 * 1000;
  const trends = previousIsFreshForDate ? { ...(previousSnapshot.trends || {}) } : {};
  const trendsPending = activeMarkets.some((market) => !trends[market.id] && !trends[String(market.id)]);
  const completedAt = new Date().toISOString();
  return {
    rows, trends, trendsPending, arrivals: arrivals.rows, arrivalHistory: history.rows, arrivalHistoryByDate: history.byDate,
    arrivalHistoryWindowDays: ARRIVAL_HISTORY_DAYS, arrivalHistoryWindowStart: history.windowStart, arrivalHistoryWindowEnd: history.windowEnd,
    arrivalHistoryDaysCovered: history.daysCovered, arrivalHistoryErrors: history.errors,
    arrivalCoverage: arrivals.coverage, arrivalDuplicateMarketRows: arrivals.duplicateMarketRows,
    arrivalError, arrivalsSource: 'AGMARKNET market details dashboard', pricesSource: 'AGMARKNET weighted modal price', commodity,
    marketDirectory: { ...marketDirectory, markets: activeMarkets }, latestDate: latestLabel, startedAt, completedAt,
    feedUrl: 'https://api.agmarknet.gov.in/v1/dashboard-data/',
    trendUrl: 'https://agmarknet.gov.in/',
    coordinateSource: 'AGMARKNET official market profile',
    priceRowsCount: rows.length, arrivalRowsCount: arrivals.rows.length, arrivalHistoryRowsCount: history.rows.length,
    trendCoverage: Object.keys(trends).length, activeMarketCount: activeMarkets.length,
    commodityCount: commodityByName.size,
  };
}

async function loadLastGood() {
  if (knownData) return knownData;
  try { knownData = await readJson(CACHE_FILE); } catch { knownData = null; }
  return knownData;
}

async function loadSnapshotForCommodity(commodityId) {
  const id = Number(commodityId);
  if (!Number.isFinite(id)) return null;
  if (knownDataByCommodity.has(id)) return knownDataByCommodity.get(id);
  let saved = null;
  try { saved = await readJson(path.join(SNAPSHOT_CACHE_DIR, id + '.json')); } catch { saved = null; }
  if (saved && Number(saved.commodity?.id) === id) {
    knownDataByCommodity.set(id, saved);
    return saved;
  }
  const latest = await loadLastGood();
  if (latest && Number(latest.commodity?.id) === id) {
    knownDataByCommodity.set(id, latest);
    return latest;
  }
  return null;
}

async function saveSnapshot(snapshot) {
  await mkdir(SNAPSHOT_CACHE_DIR, { recursive: true });
  await writeFile(path.join(SNAPSHOT_CACHE_DIR, Number(snapshot.commodity.id) + '.json'), JSON.stringify(snapshot));
  await writeFile(CACHE_FILE, JSON.stringify(snapshot));
  knownData = snapshot;
  knownDataByCommodity.set(Number(snapshot.commodity.id), snapshot);
}

function refreshTrendsInBackground(snapshot) {
  const commodityId = Number(snapshot.commodity.id);
  if (trendRefreshesByCommodity.has(commodityId)) return trendRefreshesByCommodity.get(commodityId);
  const markets = snapshot.marketDirectory?.markets || [];
  const activeIds = new Set([...(snapshot.rows || []), ...(snapshot.arrivals || [])].map((row) => Number(row.marketId)));
  const activeMarkets = markets.filter((market) => activeIds.has(Number(market.id)));
  const missing = activeMarkets.filter((market) => !snapshot.trends?.[market.id] && !snapshot.trends?.[String(market.id)]);
  if (!missing.length) return;

  const task = (async () => {
    const results = await mapWithLimit(missing, 12, async (market) => {
      try { return { id: market.id, trend: await weeklyTrend(market, commodityId, false) }; }
      catch { return { id: market.id, trend: null }; }
    });
    const latest = await loadSnapshotForCommodity(commodityId);
    if (!latest || latest.startedAt !== snapshot.startedAt) return;
    const trends = { ...(latest.trends || {}) };
    for (const item of results) if (item.trend) trends[item.id] = item.trend;
    const enriched = {
      ...latest, trends,
      trendCoverage: Object.keys(trends).length,
      trendsPending: false,
      trendsUpdatedAt: new Date().toISOString(),
    };
    await mkdir(SNAPSHOT_CACHE_DIR, { recursive: true });
    await writeFile(path.join(SNAPSHOT_CACHE_DIR, commodityId + '.json'), JSON.stringify(enriched));
    knownDataByCommodity.set(commodityId, enriched);
    if (knownData?.startedAt === snapshot.startedAt) {
      knownData = enriched;
      await writeFile(CACHE_FILE, JSON.stringify(enriched));
    }
  })().catch((error) => console.warn('Weekly trend update failed:', error?.message || error)).finally(() => {
    trendRefreshesByCommodity.delete(commodityId);
  });
  trendRefreshesByCommodity.set(commodityId, task);
  return task;
}

async function refresh(commodityId, force = true) {
  const id = Number(commodityId);
  if (refreshesByCommodity.has(id)) return refreshesByCommodity.get(id);
  const task = (async () => {
    try {
      const previous = await loadSnapshotForCommodity(id);
      let snapshot = await buildSnapshot(id, force, previous);
      if (previous && Number(previous.commodity?.id) === Number(commodityId) && previous.trends) {
        const newTrendCount = Object.keys(snapshot.trends || {}).length;
        snapshot.trends = { ...previous.trends, ...snapshot.trends };
        snapshot.trendCoverage = Object.keys(snapshot.trends).length;
        if (snapshot.trendCoverage > newTrendCount) snapshot.trendsStale = true;
      }
      if (snapshot.arrivalError && previous && Number(previous.commodity?.id) === Number(commodityId) && previous.latestDate === snapshot.latestDate && Array.isArray(previous.arrivals)) {
        snapshot.arrivals = previous.arrivals;
        snapshot.arrivalRowsCount = previous.arrivals.length;
        snapshot.arrivalCoverage = previous.arrivalCoverage || null;
        snapshot.arrivalsStale = true;
      }
      await saveSnapshot(snapshot);
      if (snapshot.trendsPending) {
        if (process.env.VERCEL) {
          await refreshTrendsInBackground(snapshot);
          const enriched = await loadSnapshotForCommodity(id);
          if (enriched?.startedAt === snapshot.startedAt) snapshot = enriched;
        } else {
          refreshTrendsInBackground(snapshot);
        }
      }
      return { ...snapshot, stale: false, refreshError: null };
    } catch (error) {
      console.warn('Market refresh failed:', error?.stack || error);
      const previous = await loadSnapshotForCommodity(id);
      if (previous) {
        const sourceError = Boolean(error?.status) || /AGMARKNET|OGD|official source/i.test(error?.message || '');
        return { ...previous, stale: true,
          refreshError: sourceError ? 'The official report could not be retrieved. Showing the last saved report.' : 'A processing error stopped the refresh. Showing the last saved report.',
          refreshErrorDetail: error.message || String(error) };
      }
      throw error;
    }
  })();
  refreshesByCommodity.set(id, task);
  try { return await task; }
  finally { refreshesByCommodity.delete(id); }
}

function sendJson(response, status, value) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify(value));
}

const handler = async (request, response) => {
  const url = new URL(request.url, 'http://localhost');
  if (url.pathname.startsWith('/api/')) {
    if (url.pathname === '/api/health') {
      try {
        const markets = await readJson(path.join(DATA_DIR, 'markets.json'));
        const commodities = await readJson(path.join(DATA_DIR, 'commodities.json'));
        return sendJson(response, 200, { ok: true, marketCount: markets.marketCount, commodityCount: commodities.commodities.length });
      } catch { return sendJson(response, 500, { ok: false, message: 'Static market directory is missing.' }); }
    }
    if (url.pathname === '/api/last-good') {
      const requestedCommodity = url.searchParams.get('commodityId');
      const previous = requestedCommodity ? await loadSnapshotForCommodity(requestedCommodity) : await loadLastGood();
      return previous ? sendJson(response, 200, { ...previous, stale: true }) : sendJson(response, 404, { message: 'No previous refresh has been saved yet.' });
    }
    if (url.pathname === '/api/seasonal') {
      const force = url.searchParams.get('force') === '1';
      const state = url.searchParams.get('state') || 'all';
      const [calendar, marketDirectory, commodityDirectory] = await Promise.all([
        readJson(path.join(DATA_DIR, 'seasonal-crops.json')),
        readJson(path.join(DATA_DIR, 'markets.json')),
        readJson(path.join(DATA_DIR, 'commodities.json')),
      ]);
      const month = Number(new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', month: 'numeric' }).format(new Date()));
      const season = calendar.seasons.find((item) => item.months.includes(month));
      const catalogByName = new Map(commodityDirectory.commodities.map((item) => [normName(item.name), item]));
      const resolveCrops = (definitions) => definitions.map((crop) => {
        const commodity = crop.matches.map((name) => catalogByName.get(normName(name))).find(Boolean);
        return { ...crop, matches: commodity ? [...new Set([...crop.matches, commodity.name])] : crop.matches, commodityId: commodity?.id ?? null, supported: Boolean(commodity) };
      });
      const cropDefinitions = resolveCrops(season?.crops || []);
      const commercialDefinitions = resolveCrops(calendar.commercialCrops || []);
      const allDefinitions = [...cropDefinitions, ...commercialDefinitions];
      const commodityIds = [...new Set(allDefinitions.filter((crop) => crop.commodityId !== null).map((crop) => Number(crop.commodityId)).filter(Number.isFinite))];
      let live = null;
      let priceFeedError = '';
      if (commodityIds.length) {
        try {
          if (!force && seasonalArrivalCache && Date.now() - seasonalArrivalCache.fetchedAt < 15 * 60 * 1000) {
            live = seasonalArrivalCache;
          } else {
            const reportDate = indiaDateIso();
            const report = await fetchArrivalReport(reportingMarketIds(marketDirectory), commodityIds, reportDate, 1);
            const records = report.rows.map((row) => ({
              commodity: row.commodity, market: row.market, district: row.district, state: row.state,
              arrival_date: feedDateLabel(reportDate), modal_price: row.weightedModalPricePerKg === null ? null : Math.round(row.weightedModalPricePerKg * 100),
              min_price: null, max_price: null, variety: '', grade: '',
            }));
            live = { records, reportDate: feedDateLabel(reportDate), fetchedAt: Date.now() };
            seasonalArrivalCache = live;
          }
        } catch (error) { priceFeedError = error.message || 'AGMARKNET daily prices are temporarily unavailable.'; }
      }
      const cropPrices = buildCropPriceEntries(live?.records || [], cropDefinitions, state);
      const commercialCrops = buildCropPriceEntries(live?.records || [], commercialDefinitions, state);
      const reportDate = live?.reportDate || '';
      return sendJson(response, 200, {
        season, cropPrices, commercialCrops, state,
        source: 'AGMARKNET daily market-details report', sourceUrl: 'https://agmarknet.gov.in/',
        fetchedAt: live ? new Date(live.fetchedAt).toISOString() : null, reportDate,
        priceFeedUnavailable: Boolean(priceFeedError), priceFeedError,
        calendarSource: calendar.source, calendarSourceUrl: calendar.sourceUrl, calendarNote: calendar.note,
      });
    }
    if (url.pathname === '/api/refresh') {
      const id = Number(url.searchParams.get('commodityId') || 65);
      const force = url.searchParams.get('force') !== '0';
      try { return sendJson(response, 200, await refresh(id, force)); }
      catch (error) {
        if (/AGMARKNET has no price or arrival rows for this produce in the last 14 days/i.test(error.message || '')) {
          const commodityDirectory = await readJson(path.join(DATA_DIR, 'commodities.json'));
          const commodity = commodityDirectory.commodities.find((item) => Number(item.id) === id);
          return sendJson(response, 404, {
            message: `No official mandi price or arrival reports for ${commodity?.name || 'this produce'} in the last 14 days.`,
            detail: 'AGMARKNET returned no report rows for the checked dates.',
          });
        }
        return sendJson(response, 503, { message: 'Could not refresh the official mandi feed. Check your connection and try again.', detail: error.message });
      }
    }
    return sendJson(response, 404, { message: 'API route not found.' });
  }

  const built = path.join(ROOT, 'web', 'dist');
  let siteRoot = built;
  try { await stat(built); } catch { siteRoot = path.join(ROOT, 'web'); }
  const pathname = decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname);
  const file = path.resolve(siteRoot, '.' + pathname);
  if (file !== siteRoot && !file.startsWith(siteRoot + path.sep)) {
    response.writeHead(403); response.end('Forbidden'); return;
  }
  try {
    const content = await readFile(file);
    const ext = path.extname(file);
    const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml' };
    response.writeHead(200, { 'Content-Type': types[ext] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    response.end(content);
  } catch {
    response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); response.end('Not found');
  }
};

export default handler;

if (!process.env.VERCEL) {
  const server = createServer(handler);
  server.listen(PORT, HOST, () => {
    console.log('India Mandi Signal is running on ' + HOST + ':' + PORT);
    console.log('Market price API refreshes only when the page opens or Refresh is pressed.');
  });
}
