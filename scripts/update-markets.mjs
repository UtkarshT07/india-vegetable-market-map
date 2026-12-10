import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const headers = {
  'User-Agent': 'India-Mandi-Signal/1.0 (+local data dashboard)',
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
      const response = await fetch(url, { headers, signal: AbortSignal.timeout(30000) });
      if (!response.ok) throw new Error('HTTP ' + response.status);
      return await response.text();
    } catch (error) {
      last = error;
      await sleep(350 * (i + 1));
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

async function loadCurrentPriceRows() {
  const page = await getText('https://data.gov.in/resource/current-daily-price-various-commodities-various-markets-mandi');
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

const filters = await getJson('https://api.agmarknet.gov.in/v1/daily-price-arrival/filters');
const groups = new Set(filters.data.cmdt_group_data.filter((group) => [5, 6].includes(Number(group.id))).map((group) => Number(group.id)));
const commodities = filters.data.cmdt_data
  .filter((commodity) => groups.has(Number(commodity.cmdt_group_id)))
  .map((commodity) => ({ id: Number(commodity.cmdt_id), name: commodity.cmdt_name, group: Number(commodity.cmdt_group_id) === 5 ? 'Fruit' : 'Vegetable' }))
  .sort((a, b) => a.name.localeCompare(b.name, 'en'));
const allRows = await loadCurrentPriceRows();
const latestDate = allRows.map((row) => row.arrival_date).sort((a, b) => asDate(b) - asDate(a))[0];
const cropNames = new Set(commodities.map((commodity) => norm(commodity.name)));
const stateIds = new Map(filters.data.state_data.map((state) => [norm(state.state_name), Number(state.state_id)]));
const marketByKey = new Map(filters.data.market_data.filter((market) => market.id !== 100002).map((market) => [Number(market.state_id) + '|' + norm(market.mkt_name), market]));
const rowCounts = new Map();
for (const row of allRows) {
  if (row.arrival_date !== latestDate || !cropNames.has(norm(row.commodity))) continue;
  const stateId = stateIds.get(norm(row.state));
  const market = marketByKey.get(stateId + '|' + norm(row.market));
  if (market) rowCounts.set(Number(market.id), (rowCounts.get(Number(market.id)) || 0) + 1);
}
const candidates = [...rowCounts].map(([id, count]) => ({ market: filters.data.market_data.find((item) => Number(item.id) === id), count })).filter((entry) => entry.market);
const selected = new Map();
const perState = new Map();
for (const entry of candidates) {
  const rows = perState.get(Number(entry.market.state_id)) || [];
  rows.push(entry);
  perState.set(Number(entry.market.state_id), rows);
}
for (const [stateId, entries] of perState) {
  entries.sort((a, b) => b.count - a.count || a.market.mkt_name.localeCompare(b.market.mkt_name));
  for (const entry of entries.slice(0, 4)) selected.set(Number(entry.market.id), entry);
}
candidates.sort((a, b) => b.count - a.count || a.market.mkt_name.localeCompare(b.market.mkt_name));
for (const entry of candidates.slice(0, 20)) selected.set(Number(entry.market.id), entry);
const important = /azadpur|binny mill|bowenpally|sealdah|lasalgaon|vashi|koyambedu|gultekdi|chala market|narwal/i;
for (const entry of candidates.filter((candidate) => important.test(candidate.market.mkt_name))) selected.set(Number(entry.market.id), entry);

const picked = [...selected.values()];
let previousMarkets = [];
try { previousMarkets = JSON.parse(await readFile(path.join(root, 'web', 'data', 'markets.json'), 'utf8')).markets || []; } catch { previousMarkets = []; }
const previousById = new Map(previousMarkets.map((market) => [Number(market.id), market]));
const profiles = await parallelMap(picked, 5, async (entry) => {
  const market = entry.market;
  try {
    const profile = await getJson('https://api.agmarknet.gov.in/v1/market-profile-categorywise?category_id=1&subcategory_id=1&market_id=' + market.id, 2);
    const record = profile?.records?.data?.[0];
    const lat = Number(record?.latitude);
    const lon = Number(record?.longitude);
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 38 || Math.abs(lon) > 100 || !lat || !lon) { console.warn('Skipping missing official coordinates: ' + market.mkt_name); return null; }
    return {
      id: Number(market.id), name: market.mkt_name.trim(), stateId: Number(market.state_id), state: record.state_name || filters.data.state_data.find((item) => Number(item.state_id) === Number(market.state_id))?.state_name || '',
      district: record.district_name || '', latitude: lat, longitude: lon, reportCount: entry.count, address: String(record.mkt_address || '').trim(),
      coordinateSource: 'AGMARKNET official market profile', profileCheckedAt: new Date().toISOString(),
    };
  } catch (error) {
    console.warn('Skipping profile request: ' + market.mkt_name + ' (' + error.message + ')');
    return null;
  }
});
const resolvedById = new Map(profiles.filter(Boolean).map((market) => [Number(market.id), market]));
for (const entry of picked) {
  const id = Number(entry.market.id);
  const previouslyVerified = previousById.get(id);
  if (!resolvedById.has(id) && previouslyVerified?.coordinateSource === 'AGMARKNET official market profile') resolvedById.set(id, previouslyVerified);
}
const markets = [...resolvedById.values()].sort((a, b) => a.state.localeCompare(b.state) || a.name.localeCompare(b.name));
if (markets.length < 30) throw new Error('Only ' + markets.length + ' geolocated featured markets resolved; refusing to overwrite the directory.');
await mkdir(path.join(root, 'web', 'data'), { recursive: true });
await writeFile(path.join(root, 'web', 'data', 'markets.json'), JSON.stringify({ generatedAt: new Date().toISOString(), reportDate: latestDate, totalReportedMarketsMatched: rowCounts.size, marketCount: markets.length, markets }, null, 2) + '\n');
await writeFile(path.join(root, 'web', 'data', 'commodities.json'), JSON.stringify({ generatedAt: new Date().toISOString(), fruitCount: commodities.filter((item) => item.group === 'Fruit').length, vegetableCount: commodities.filter((item) => item.group === 'Vegetable').length, commodities }, null, 2) + '\n');
console.log('Saved ' + markets.length + ' geolocated featured markets from ' + latestDate + ' daily reports.');
console.log('Commodity selectors: ' + commodities.length + ' fruits and vegetables.');
