import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const AGMARKNET_REPORT_URL = 'https://api.agmarknet.gov.in/v1/dashboard-data/';
const headers = {
  'User-Agent': 'HarvestLink/1.0 (+India mandi market directory)',
  Accept: 'application/json',
  Origin: 'https://agmarknet.gov.in',
  Referer: 'https://agmarknet.gov.in/',
};
const norm = (value) => String(value || '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, ' ').trim();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function getText(url, attempts = 3) {
  let last;
  for (let i = 0; i < attempts; i += 1) {
    try {
      const response = await fetch(url, { headers: { ...headers, Accept: 'application/json, text/html;q=0.9, */*;q=0.8' }, signal: AbortSignal.timeout(30000) });
      if (!response.ok) {
        const error = new Error('HTTP ' + response.status);
        error.status = response.status;
        const retryAfter = Number(response.headers.get('retry-after'));
        error.retryAfterMs = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : null;
        throw error;
      }
      return await response.text();
    } catch (error) {
      last = error;
      if (i + 1 < attempts) {
        const backoff = error.retryAfterMs || (error.status === 429 ? 3000 * (2 ** i) : 700 * (i + 1));
        await sleep(Math.min(backoff, 30000));
      }
    }
  }
  throw last;
}

async function getJson(url, attempts = 3) {
  const text = await getText(url, attempts);
  try { return JSON.parse(text); } catch { throw new Error('The official endpoint returned a non-JSON response.'); }
}

function asDate(value) {
  const match = String(value || '').match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
  return match ? new Date(Number(match[3]), Number(match[2]) - 1, Number(match[1])) : new Date(0);
}

async function loadOgdPriceRows() {
  const page = await getText('https://data.gov.in/resource/current-daily-price-various-commodities-various-markets-mandi', 5);
  const encoded = page.match(/field_datafile_url:\s*"([^"]+)"/)?.[1];
  if (!encoded) throw new Error('Could not locate the public OGD price feed URL.');
  const apiUrl = JSON.parse('"' + encoded + '"').replaceAll('&amp;', '&');
  const url = new URL(apiUrl);
  url.searchParams.set('format', 'json');
  url.searchParams.set('offset', '0');
  url.searchParams.set('limit', 'all');
  const feed = await getJson(url.toString());
  if (!Array.isArray(feed.records) || !feed.records.length) throw new Error('The OGD price feed returned no market rows.');
  return feed.records;
}

async function parallelMap(items, limit, mapper) {
  const output = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const index = next++;
      if (index >= items.length) return;
      output[index] = await mapper(items[index]);
    }
  }));
  return output;
}

function indiaDateIso(offsetDays = 0) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(new Date(Date.now() - offsetDays * 86400000));
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return values.year + '-' + values.month + '-' + values.day;
}

function isoToDmy(value) {
  const match = String(value || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  return match ? match[3] + '/' + match[2] + '/' + match[1] : '';
}

async function postAgmarknetReport(body, attempts = 4) {
  let lastError;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      const response = await fetch(AGMARKNET_REPORT_URL, {
        method: 'POST',
        headers: { ...headers, Accept: 'application/json', 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(30000),
      });
      const raw = await response.text();
      if (!response.ok) {
        const error = new Error('AGMARKNET market report returned HTTP ' + response.status);
        error.status = response.status;
        const retryAfter = Number(response.headers.get('retry-after'));
        error.retryAfterMs = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : null;
        throw error;
      }
      let payload;
      try { payload = JSON.parse(raw); } catch { throw new Error('AGMARKNET market report returned unreadable data.'); }
      if (payload?.status === false
        && Array.isArray(payload?.data) && payload.data.length === 0
        && /no data available/i.test(String(payload.message || ''))) {
        return { records: [], totalPages: 1 };
      }
      if (payload?.status !== 'success' || !Array.isArray(payload?.data?.records)) {
        throw new Error(payload?.message || 'AGMARKNET market report was unavailable.');
      }
      return {
        records: payload.data.records,
        totalPages: Math.max(1, Number(payload.pagination?.total_pages) || 1),
      };
    } catch (error) {
      lastError = error;
      if (attempt + 1 >= attempts || error.status === 403) break;
      const delayMs = error.retryAfterMs || (error.status === 429 ? 3000 * (2 ** attempt) : 1000 * (2 ** attempt));
      await sleep(Math.min(delayMs, 30000));
    }
  }
  throw lastError || new Error('AGMARKNET market report was unavailable.');
}

async function fetchAgmarknetRowsForDate(marketIds, commodityIds, date) {
  const marketBatches = [];
  for (let index = 0; index < marketIds.length; index += 750) {
    marketBatches.push(marketIds.slice(index, index + 750));
  }
  const batchRows = await parallelMap(marketBatches, 2, async (marketBatch) => {
    const rows = [];
    let page = 1;
    let totalPages = 1;
    do {
      const result = await postAgmarknetReport({
        dashboard: 'market_details_sp', commodity: commodityIds, date,
        market: marketBatch, limit: 500, page, format: 'json',
      });
      rows.push(...result.records);
      totalPages = result.totalPages;
      page += 1;
      if (page <= totalPages) await sleep(250);
    } while (page <= totalPages);
    return rows;
  });
  return batchRows.flat();
}

async function loadAgmarknetPriceRows(filters, commodities) {
  const marketIds = filters.data.market_data.map((market) => Number(market.id)).filter(Number.isFinite);
  const commodityIds = commodities.map((commodity) => Number(commodity.id)).filter(Number.isFinite);
  if (!marketIds.length || !commodityIds.length) throw new Error('AGMARKNET filters did not include market and produce IDs.');

  for (let offset = 0; offset < 14; offset += 1) {
    const date = indiaDateIso(offset);
    const rows = await fetchAgmarknetRowsForDate(marketIds, commodityIds, date);
    if (!rows.length) continue;
    return {
      date: isoToDmy(date),
      rows: rows.map((row) => ({
        state: row.state_name, district: row.district_name, market: row.mkt_name,
        commodity: row.cmdt_name, arrival_date: isoToDmy(date),
      })),
    };
  }
  throw new Error('AGMARKNET has no fruit or vegetable report rows in the last 14 days.');
}

async function loadCurrentPriceRows(filters, commodities) {
  try {
    const result = await loadAgmarknetPriceRows(filters, commodities);
    console.log('Market directory reporter discovery used AGMARKNET directly for ' + result.date + '.');
    return { ...result, source: 'AGMARKNET direct market details report' };
  } catch (agmarknetError) {
    console.warn('AGMARKNET direct report unavailable; trying the OGD daily export:', agmarknetError.message);
    try {
      const rows = await loadOgdPriceRows();
      return { rows, date: '', source: 'OGD daily export fallback' };
    } catch (ogdError) {
      throw new Error(
        'Both official market-report sources failed. AGMARKNET: '
        + agmarknetError.message + ' OGD: ' + ogdError.message,
        { cause: ogdError },
      );
    }
  }
}

const filters = await getJson('https://api.agmarknet.gov.in/v1/daily-price-arrival/filters');
const groups = new Set(filters.data.cmdt_group_data.filter((group) => [5, 6].includes(Number(group.id))).map((group) => Number(group.id)));
const commodities = filters.data.cmdt_data
  .filter((commodity) => groups.has(Number(commodity.cmdt_group_id)))
  .map((commodity) => ({ id: Number(commodity.cmdt_id), name: commodity.cmdt_name, group: Number(commodity.cmdt_group_id) === 5 ? 'Fruit' : 'Vegetable' }))
  .sort((a, b) => a.name.localeCompare(b.name, 'en'));
const priceReport = await loadCurrentPriceRows(filters, commodities);
const allRows = priceReport.rows;
const cropNames = new Set(commodities.map((commodity) => norm(commodity.name)));
const cropRows = allRows.filter((row) => cropNames.has(norm(row.commodity)));
const latestDate = priceReport.date || cropRows.map((row) => row.arrival_date).sort((a, b) => asDate(b) - asDate(a))[0];
if (!latestDate) throw new Error('The public daily feed has no fruit/vegetable report rows; refusing to overwrite the last good directory.');
const sourceDate = asDate(latestDate);
const todayDate = asDate(isoToDmy(indiaDateIso()));
const reportAgeDays = Math.floor((Date.UTC(todayDate.getFullYear(), todayDate.getMonth(), todayDate.getDate())
  - Date.UTC(sourceDate.getFullYear(), sourceDate.getMonth(), sourceDate.getDate())) / 86400000);
if (sourceDate.getTime() === 0 || reportAgeDays < 0 || reportAgeDays > 14) {
  throw new Error('The freshest produce report is outside the 14-day safety window; refusing to overwrite the last good directory.');
}
const stateIds = new Map(filters.data.state_data.map((state) => [norm(state.state_name), Number(state.state_id)]));
const marketCatalog = new Map(filters.data.market_data
  .filter((market) => market.id !== 100002)
  .map((market) => [Number(market.id), market]));
const districtIds = new Map(filters.data.district_data
  .filter((district) => district.state_id !== null)
  .map((district) => [Number(district.state_id) + '|' + norm(district.district_name), Number(district.id)]));
const marketsByKey = new Map();
for (const market of marketCatalog.values()) {
  const key = Number(market.state_id) + '|' + norm(market.mkt_name);
  const matches = marketsByKey.get(key) || [];
  matches.push(market);
  marketsByKey.set(key, matches);
}
const rowCounts = new Map();
let ambiguousRowsSkipped = 0;
for (const row of cropRows) {
  if (row.arrival_date !== latestDate || !cropNames.has(norm(row.commodity))) continue;
  const stateId = stateIds.get(norm(row.state));
  const matches = marketsByKey.get(stateId + '|' + norm(row.market)) || [];
  let market = matches.length === 1 ? matches[0] : null;
  if (!market && matches.length > 1) {
    const districtId = districtIds.get(stateId + '|' + norm(row.district));
    const districtMatches = matches.filter((item) => Number(item.district_id) === districtId);
    if (districtMatches.length === 1) market = districtMatches[0];
    else ambiguousRowsSkipped += 1;
  }
  if (market) rowCounts.set(Number(market.id), (rowCounts.get(Number(market.id)) || 0) + 1);
}
// Every market with a fruit/vegetable report on the newest official report date
// is included. Keep this unranked: state quotas and top-N cutoffs hide valid coverage.
const picked = [...rowCounts]
  .map(([id, count]) => ({ market: marketCatalog.get(id), count }))
  .filter((entry) => entry.market)
  .sort((a, b) => Number(a.market.state_id) - Number(b.market.state_id)
    || a.market.mkt_name.localeCompare(b.market.mkt_name));
let previousMarkets = [];
try { previousMarkets = JSON.parse(await readFile(path.join(root, 'web', 'data', 'markets.json'), 'utf8')).markets || []; } catch { previousMarkets = []; }
const previousById = new Map(previousMarkets.map((market) => [Number(market.id), market]));
const now = Date.now();
const profileMaxAgeMs = 180 * 24 * 60 * 60 * 1000;
const needsProfile = picked.filter((entry) => {
  const saved = previousById.get(Number(entry.market.id));
  const checkedAt = new Date(saved?.profileCheckedAt || 0).getTime();
  if (saved?.coordinateSource === 'AGMARKNET official profile lookup failed' && now - checkedAt < 24 * 60 * 60 * 1000) return false;
  if ((saved?.coordinateSource?.startsWith('AGMARKNET official profile')
      || saved?.coordinateSource?.startsWith('AGMARKNET official market profile'))
    && now - checkedAt < profileMaxAgeMs) return false;
  return true;
});
const profiles = await parallelMap(needsProfile, 2, async (entry) => {
  const market = entry.market;
  try {
    const profile = await getJson('https://api.agmarknet.gov.in/v1/market-profile-categorywise?category_id=1&subcategory_id=1&market_id=' + market.id, 2);
    await sleep(250);
    const record = profile?.records?.data?.[0];
    const lat = Number(record?.latitude);
    const lon = Number(record?.longitude);
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 38 || Math.abs(lon) > 100 || !lat || !lon) return { id: Number(market.id), latitude: null, longitude: null, coordinateSource: 'AGMARKNET official profile has no verified coordinates', profileCheckedAt: new Date().toISOString() };
    return {
      id: Number(market.id), name: market.mkt_name.trim(), stateId: Number(market.state_id), state: record.state_name || filters.data.state_data.find((item) => Number(item.state_id) === Number(market.state_id))?.state_name || '',
      district: record.district_name || '', latitude: lat, longitude: lon, reportCount: entry.count, address: String(record.mkt_address || '').trim(),
      coordinateSource: 'AGMARKNET official market profile', profileCheckedAt: new Date().toISOString(),
    };
  } catch (error) {
    await sleep(250);
    return { id: Number(market.id), latitude: null, longitude: null, lookupFailed: true, profileCheckedAt: new Date().toISOString() };
  }
});
const resolvedById = new Map(profiles.filter(Boolean).map((market) => [Number(market.id), market]));
for (const entry of picked) {
  const id = Number(entry.market.id);
  const previouslyVerified = previousById.get(id);
  const resolved = resolvedById.get(id);
  if (resolved && resolved.latitude !== null && resolved.longitude !== null) continue;
  if (previouslyVerified?.coordinateSource?.startsWith('AGMARKNET official market profile')) {
    resolvedById.set(id, { ...previouslyVerified, reportCount: entry.count });
    continue;
  }
  const state = filters.data.state_data.find((item) => Number(item.state_id) === Number(entry.market.state_id))?.state_name || '';
  resolvedById.set(id, {
    id, name: entry.market.mkt_name.trim(), stateId: Number(entry.market.state_id), state,
    district: '', latitude: null, longitude: null, reportCount: entry.count, address: '',
    coordinateSource: 'AGMARKNET official profile has no verified coordinates', profileCheckedAt: new Date().toISOString(),
  });
}
const stateNameById = new Map(filters.data.state_data.map((item) => [Number(item.state_id), item.state_name]));
const markets = [...marketCatalog.values()].map((market) => {
  const id = Number(market.id);
  const saved = previousById.get(id) || {};
  const resolved = resolvedById.get(id) || {};
  const latitude = resolved.latitude ?? saved.latitude ?? null;
  const longitude = resolved.longitude ?? saved.longitude ?? null;
  return {
    id, name: String(market.mkt_name || saved.name || '').trim(), stateId: Number(market.state_id),
    state: stateNameById.get(Number(market.state_id)) || saved.state || '',
    district: resolved.district || saved.district || '', latitude, longitude,
    reportCount: rowCounts.get(id) || 0, address: resolved.address || saved.address || '',
    coordinateSource: latitude !== null && longitude !== null
      ? (resolved.coordinateSource || saved.coordinateSource || 'AGMARKNET official market profile')
      : (resolved.lookupFailed ? 'AGMARKNET official profile lookup failed' : resolved.coordinateSource || saved.coordinateSource || 'AGMARKNET official profile not checked'),
    profileCheckedAt: resolved.profileCheckedAt || saved.profileCheckedAt || null,
  };
}).sort((a, b) => a.state.localeCompare(b.state) || a.name.localeCompare(b.name));
if (!markets.length || markets.length < Math.min(100, marketCatalog.size)) throw new Error('Only ' + markets.length + ' of ' + marketCatalog.size + ' official catalogue markets resolved; refusing to overwrite the directory.');
await mkdir(path.join(root, 'web', 'data'), { recursive: true });
const geocodedMarketCount = markets.filter((market) => Number.isFinite(market.latitude) && Number.isFinite(market.longitude)).length;
await writeFile(path.join(root, 'web', 'data', 'markets.json'), JSON.stringify({
  generatedAt: new Date().toISOString(), reportDate: latestDate,
  directorySource: 'AGMARKNET official market catalogue; current produce reporters identified from ' + priceReport.source,
  coordinateSource: 'AGMARKNET official market profiles; unverified locations are left unmapped',
  sources: [
    { name: 'AGMARKNET', role: 'Official market catalogue, market profiles, daily prices and arrivals', url: 'https://agmarknet.gov.in/' },
    { name: 'Open Government Data Platform India', role: 'Fallback daily report export used if AGMARKNET market details are unavailable', url: 'https://data.gov.in/catalog/current-daily-price-various-commodities-various-markets-mandi', lineage: 'This dataset is generated through AGMARKNET and is not independent corroboration.' },
  ],
  totalReportedMarketsMatched: rowCounts.size, marketCount: markets.length, geocodedMarketCount,
  reportingMarketIds: [...rowCounts.keys()].sort((a, b) => a - b), ambiguousRowsSkipped, markets,
}, null, 2) + '\n');
await writeFile(path.join(root, 'web', 'data', 'commodities.json'), JSON.stringify({ generatedAt: new Date().toISOString(), fruitCount: commodities.filter((item) => item.group === 'Fruit').length, vegetableCount: commodities.filter((item) => item.group === 'Vegetable').length, commodities }, null, 2) + '\n');
console.log('Saved all ' + markets.length + ' official catalogue markets; ' + rowCounts.size + ' reported fruit/vegetable produce and ' + geocodedMarketCount + ' have verified coordinates. Report date: ' + latestDate + '.');
console.log('Official profile enrichment: ' + needsProfile.length + ' requested, ' + profiles.filter((market) => market.lookupFailed).length + ' unavailable, ' + profiles.filter((market) => market.latitude === null && !market.lookupFailed).length + ' without coordinates.');
console.log('Skipped ' + ambiguousRowsSkipped + ' report rows whose market name and district did not resolve uniquely.');
console.log('Commodity selectors: ' + commodities.length + ' fruits and vegetables.');
