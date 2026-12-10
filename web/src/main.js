import maplibregl from 'https://esm.sh/maplibre-gl@5.6.0';

const $ = (id) => document.getElementById(id);
const esc = (text) => String(text ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
const money = (value) => value === null || value === undefined ? '—' : '₹' + Number(value).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const dateLabel = (value) => {
  if (!value) return 'Date not reported';
  const bits = String(value).split('/');
  const date = bits.length === 3 ? new Date(Number(bits[2]), Number(bits[1]) - 1, Number(bits[0])) : new Date(value + 'T00:00:00');
  return Number.isNaN(date.getTime()) ? String(value) : new Intl.DateTimeFormat('en-IN', { day: 'numeric', month: 'short', year: 'numeric' }).format(date);
};
const stampLabel = (value) => value ? new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' }).format(new Date(value)) : '—';
const median = (values) => {
  const sorted = values.filter((value) => value !== null && value !== undefined && value !== '' && Number.isFinite(Number(value))).map(Number).sort((a, b) => a - b);
  if (!sorted.length) return null;
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};
const PRICE_COLORS = { falling: '#50d4b0', rising: '#ff7d72', steady: '#ecc36d', unknown: '#819099' };
const SIGNAL_COLORS = { surplus: '#50d4b0', tight: '#ff7d72', demand: '#65c8e8', mixed: '#ecc36d', balanced: '#c6d0c8', insufficient: '#819099' };
const SIGNAL_LABELS = { surplus: 'Surplus signal', tight: 'Tight supply signal', demand: 'Demand pressure proxy', mixed: 'Mixed evidence', balanced: 'No strong pressure', insufficient: 'Evidence needed' };
const SIGNAL_SHORT_LABELS = { surplus: 'Surplus', tight: 'Tight supply', demand: 'Demand · proxy', mixed: 'Mixed', balanced: 'Balanced', insufficient: 'Evidence needed' };
const THRESHOLD = 4;

let map;
let sidebarWidth = 354;
let sidebarWidthCustomized = false;
let directory = [];
let commodities = [];
let snapshot = null;
let markets = [];
let selectedMarket = null;
let hoveredMarketId = null;
let signalFilter = 'all';
let sortMode = 0;
let refreshBusy = false;
let styleReady = false;
let toastTimer = null;
let activeView = 'signals';
let gapPairs = [];
let selectedGapId = null;
let manualPair = null;
const roadRouteCache = new Map();
const roadRouteQueue = [];
let roadRouteObserver = null;
let roadRouteRequestActive = false;
let seasonalData = null;

function notify(message, tone = '') {
  const toast = $('toast');
  toast.textContent = message;
  toast.className = 'toast visible ' + tone;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toast.className = 'toast'; }, 4600);
}

function classifyPriceTrend(trend) {
  if (!trend || trend.changePct === null || trend.reportedDays < 2) return 'unknown';
  if (trend.changePct <= -THRESHOLD) return 'falling';
  if (trend.changePct >= THRESHOLD) return 'rising';
  return 'steady';
}

function isoDate(value) {
  if (!value) return '';
  const bits = String(value).split('/');
  return bits.length === 3 ? `${bits[2]}-${bits[1].padStart(2, '0')}-${bits[0].padStart(2, '0')}` : String(value).slice(0, 10);
}

function percentLabel(value) {
  return value === null || value === undefined ? 'unavailable' : `${value > 0 ? '+' : ''}${value.toFixed(0)}%`;
}

function assessMarket(arrival, historyRows, latestDate) {
  if (!arrival || arrival.arrivalQuantity === null || arrival.arrivalQuantity === undefined || Number(arrival.arrivalQuantity) <= 0) {
    return { assessment: 'insufficient', assessmentReason: 'No valid arrival quantity is reported for the latest market date. Missing is unknown, not zero.' };
  }
  const currentDate = isoDate(arrival.arrivalDate || latestDate);
  const currentUnit = String(arrival.arrivalUnit || '').trim().toLowerCase();
  const currentTime = Date.parse(currentDate + 'T00:00:00Z');
  const prior = (historyRows || []).filter((row) => {
    const reportDate = isoDate(row.arrivalDate);
    const reportTime = Date.parse(reportDate + 'T00:00:00Z');
    return Number(row.marketId) === Number(arrival.marketId)
      && reportDate < currentDate
      && Number.isFinite(reportTime)
      && currentTime - reportTime <= 14 * 86400000
      && String(row.arrivalUnit || '').trim().toLowerCase() === currentUnit
      && Number.isFinite(Number(row.arrivalQuantity))
      && Number(row.arrivalQuantity) > 0;
  });
  const validDates = [...new Set(prior.map((row) => isoDate(row.arrivalDate)))].sort();
  const spanDays = validDates.length > 1
    ? Math.round((Date.parse(validDates.at(-1) + 'T00:00:00Z') - Date.parse(validDates[0] + 'T00:00:00Z')) / 86400000)
    : 0;
  const arrivalBaseline = median(prior.map((row) => row.arrivalQuantity));
  const pricedPrior = prior.filter((row) => Number.isFinite(Number(row.weightedModalPricePerKg)) && Number(row.weightedModalPricePerKg) > 0);
  const priceBaseline = median(pricedPrior.map((row) => row.weightedModalPricePerKg));
  const currentPrice = Number(arrival.weightedModalPricePerKg);
  if (validDates.length < 4 || spanDays < 7 || arrivalBaseline === null || priceBaseline === null || !Number.isFinite(currentPrice) || currentPrice <= 0) {
    return {
      assessment: 'insufficient', arrivalBaselineQuantity: arrivalBaseline, priceBaselinePerKg: priceBaseline,
      baselineReports: validDates.length, baselineSpanDays: spanDays,
      assessmentReason: `A 14-day same-market baseline needs at least 4 earlier arrival reports spanning 7 days, with comparable weighted prices. Found ${validDates.length} reports across ${spanDays} days.`,
    };
  }
  const arrivalChangePct = arrivalBaseline > 0 ? ((Number(arrival.arrivalQuantity) - arrivalBaseline) / arrivalBaseline) * 100 : null;
  const priceChangePct = priceBaseline > 0 ? ((currentPrice - priceBaseline) / priceBaseline) * 100 : null;
  let assessment = 'balanced';
  if (arrivalChangePct >= 25 && priceChangePct <= -5) assessment = 'surplus';
  else if (arrivalChangePct <= -25 && priceChangePct >= 5) assessment = 'tight';
  else if (priceChangePct >= 6 && arrivalChangePct > -15) assessment = 'demand';
  else if (Math.abs(arrivalChangePct) >= 25 || Math.abs(priceChangePct) >= 8) assessment = 'mixed';
  const assessmentReason = {
    surplus: `Arrivals are ${percentLabel(arrivalChangePct)} vs the prior 14-day median while weighted modal price is ${percentLabel(priceChangePct)}. This is a surplus-leaning market signal.`,
    tight: `Arrivals are ${percentLabel(arrivalChangePct)} vs the prior 14-day median while weighted modal price is ${percentLabel(priceChangePct)}. This is a tight-supply market signal.`,
    demand: `Weighted modal price is ${percentLabel(priceChangePct)} vs the prior 14-day median while arrivals are ${percentLabel(arrivalChangePct)}. This is a demand-pressure proxy, not measured buyer demand.`,
    mixed: `Arrivals are ${percentLabel(arrivalChangePct)} and weighted modal price is ${percentLabel(priceChangePct)} vs their prior 14-day medians; the movements do not form a clear surplus or tight-supply pattern.`,
    balanced: `Arrivals are ${percentLabel(arrivalChangePct)} and weighted modal price is ${percentLabel(priceChangePct)} vs their prior 14-day medians; neither has crossed the signal thresholds.`,
  }[assessment];
  return {
    assessment, assessmentReason, arrivalBaselineQuantity: arrivalBaseline, priceBaselinePerKg: priceBaseline,
    arrivalChangePct, priceChangePct, baselineReports: validDates.length, baselineSpanDays: spanDays,
  };
}

function aggregate(rows, trends, arrivals = [], arrivalHistory = [], latestDate = '') {
  const byId = new Map();
  for (const row of rows) {
    if (!byId.has(row.marketId)) byId.set(row.marketId, []);
    byId.get(row.marketId).push(row);
  }
  const arrivalById = new Map((arrivals || []).map((row) => [Number(row.marketId), row]));
  const ids = new Set([...byId.keys(), ...arrivalById.keys()]);
  return [...ids].map((id) => {
    const marketRows = byId.get(id) || [];
    const arrival = arrivalById.get(Number(id)) || null;
    const base = directory.find((item) => Number(item.id) === Number(id));
    const trend = trends?.[id] || trends?.[String(id)] || null;
    const prices = marketRows.map((row) => row.modalPricePerKg).filter((value) => value !== null);
    const low = marketRows.map((row) => row.minPricePerKg).filter((value) => value !== null);
    const high = marketRows.map((row) => row.maxPricePerKg).filter((value) => value !== null);
    const representativePrice = median(prices);
    const priceSignal = classifyPriceTrend(trend);
    return {
      id: Number(id), market: base?.name || marketRows[0]?.market || arrival?.market || 'Unknown market', state: base?.state || marketRows[0]?.state || arrival?.state || '',
      district: base?.district || marketRows[0]?.district || arrival?.district || '', latitude: base?.latitude ?? marketRows[0]?.latitude ?? null, longitude: base?.longitude ?? marketRows[0]?.longitude ?? null,
      rows: marketRows, pricePerKg: representativePrice, minPricePerKg: low.length ? Math.min(...low) : null, maxPricePerKg: high.length ? Math.max(...high) : null,
      trend, priceSignal, arrival, reportCount: marketRows.length,
      ...assessMarket(arrival, arrivalHistory, latestDate),
    };
  });
}

function makeMap() {
  map = new maplibregl.Map({
    container: 'map', style: 'https://tiles.openfreemap.org/styles/dark', center: [80.5, 22.7], zoom: 4.35,
    minZoom: 3.15, maxZoom: 14, maxPitch: 0, dragRotate: true, pitchWithRotate: false, touchPitch: false,
    scrollZoom: true, dragPan: true, doubleClickZoom: true, keyboard: true,
    attributionControl: { compact: true },
  });
  map.touchZoomRotate.enableRotation();
  map.addControl(new maplibregl.NavigationControl({ showCompass: true, showZoom: true, visualizePitch: false }), 'bottom-right');
  map.addControl(new maplibregl.ScaleControl({ unit: 'metric', maxWidth: 95 }), 'bottom-right');
  map.getCanvasContainer().addEventListener('wheel', (event) => {
    const pixelDeltas = event.deltaMode === WheelEvent.DOM_DELTA_PIXEL;
    const trackpadPan = !event.ctrlKey && !event.metaKey
      && (event.deltaX !== 0 || (pixelDeltas && Math.abs(event.deltaY) < 50));
    if (!trackpadPan) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    map.panBy([event.deltaX, event.deltaY], { duration: 0 });
  }, { capture: true, passive: false });
  map.on('load', () => {
    styleReady = true;
    map.addSource('market-data', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
    map.addSource('gap-link', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
    map.addLayer({ id: 'gap-link-glow', type: 'line', source: 'gap-link', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: {
      'line-color': '#f1cc78', 'line-width': 9, 'line-opacity': 0.2, 'line-blur': 3,
    } });
    map.addLayer({ id: 'gap-link-line', type: 'line', source: 'gap-link', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: {
      'line-color': '#f1cc78', 'line-width': 3.5, 'line-opacity': 0.98,
    } });
    const signalColor = ['match', ['get', 'assessment'],
      'surplus', SIGNAL_COLORS.surplus, 'tight', SIGNAL_COLORS.tight, 'demand', SIGNAL_COLORS.demand,
      'mixed', SIGNAL_COLORS.mixed, 'balanced', SIGNAL_COLORS.balanced, SIGNAL_COLORS.insufficient];
    map.addLayer({ id: 'market-glow', type: 'circle', source: 'market-data', paint: {
      'circle-radius': ['interpolate', ['linear'], ['zoom'], 3, 13, 7, 24, 11, 35],
      'circle-color': signalColor, 'circle-opacity': ['case', ['get', 'dimmed'], 0.07, 0.36], 'circle-blur': 0.62,
    } });
    map.addLayer({ id: 'market-hover-halo', type: 'circle', source: 'market-data', paint: {
      'circle-radius': ['interpolate', ['linear'], ['zoom'], 3, 17, 7, 27, 11, 38],
      'circle-color': '#fff0b7', 'circle-opacity': ['case', ['boolean', ['feature-state', 'hover'], false], 0.62, 0], 'circle-blur': 0.54,
    } });
    map.addLayer({ id: 'gap-market-glow', type: 'circle', source: 'market-data', filter: ['!=', ['get', 'gapRole'], 'none'], paint: {
      'circle-radius': ['interpolate', ['linear'], ['zoom'], 3, 20, 7, 32, 11, 44],
      'circle-color': signalColor, 'circle-opacity': 0.58, 'circle-blur': 0.48,
    } });
    map.addLayer({ id: 'market-hit-target', type: 'circle', source: 'market-data', paint: {
      'circle-radius': ['interpolate', ['linear'], ['zoom'], 3, 13, 7, 17, 11, 21],
      'circle-color': '#ffffff', 'circle-opacity': 0.001,
    } });
    map.addLayer({ id: 'market-dots', type: 'circle', source: 'market-data', paint: {
      'circle-radius': ['interpolate', ['linear'], ['zoom'], 3, 3.5, 7, 5.5, 11, 8],
      'circle-color': signalColor,
      'circle-stroke-color': ['case', ['boolean', ['feature-state', 'hover'], false], '#fff0b7', ['match', ['get', 'gapRole'], 'origin', '#f1cc78', 'destination', '#f1cc78', '#f5f2e8']],
      'circle-stroke-width': ['case', ['boolean', ['feature-state', 'hover'], false], 3.5, ['case', ['!=', ['get', 'gapRole'], 'none'], 2.5, ['case', ['get', 'selected'], 2, 1]]],
      'circle-opacity': ['case', ['get', 'dimmed'], 0.18, 0.98],
    } });
    const labelLayout = {
      'text-field': ['get', 'name'], 'text-font': ['Open Sans Semibold', 'Arial Unicode MS Regular'],
      'text-size': 10, 'text-offset': [0, 1.2], 'text-anchor': 'top', 'text-max-width': 18,
    };
    map.addLayer({ id: 'market-labels', type: 'symbol', source: 'market-data', minzoom: 8,
      layout: { ...labelLayout, 'text-allow-overlap': false }, paint: {
        'text-color': '#f4f0e6', 'text-halo-color': 'rgba(8,13,14,.92)', 'text-halo-width': 1.2,
      } });
    map.addLayer({ id: 'selected-market-label', type: 'symbol', source: 'market-data', minzoom: 3,
      filter: ['==', ['get', 'selected'], true], layout: { ...labelLayout, 'text-allow-overlap': true }, paint: {
        'text-color': '#f4f0e6', 'text-halo-color': 'rgba(8,13,14,.94)', 'text-halo-width': 1.4,
      } });
    map.addLayer({ id: 'market-hover-label', type: 'symbol', source: 'market-data', minzoom: 3, layout: {
      ...labelLayout, 'text-size': 11, 'text-allow-overlap': true,
    }, paint: { 'text-color': '#fff0b7', 'text-halo-color': 'rgba(8,13,14,.98)', 'text-halo-width': 2, 'text-opacity': ['case', ['boolean', ['feature-state', 'hover'], false], 1, 0] } });
    map.on('click', 'market-hit-target', (event) => {
      const feature = event.features?.[0];
      if (feature) selectMarket(Number(feature.properties.marketId), true);
    });
    map.on('mousemove', 'market-hit-target', (event) => {
      map.getCanvas().style.cursor = 'pointer';
      const feature = event.features?.[0];
      if (feature) setHoveredMarket(Number(feature.id ?? feature.properties.marketId));
    });
    map.on('mouseleave', 'market-hit-target', () => { map.getCanvas().style.cursor = ''; setHoveredMarket(null); });
    drawMarkets();
  });
  window.addEventListener('resize', () => map?.resize());
}

function renderMapMarkers(items) {
  const source = map?.getSource('market-data');
  if (!source) return;
  if (hoveredMarketId !== null && !items.some((market) => Number(market.id) === hoveredMarketId)) setHoveredMarket(null);
  const selectedGap = activeView === 'manual' ? manualPair : gapPairs.find((pair) => pair.id === selectedGapId);
  source.setData({
    type: 'FeatureCollection',
    features: items.filter((market) => market.longitude !== null && market.longitude !== undefined && market.latitude !== null && market.latitude !== undefined
      && Number.isFinite(Number(market.longitude)) && Number.isFinite(Number(market.latitude))).map((market) => ({
      type: 'Feature',
      id: Number(market.id),
      properties: {
        marketId: Number(market.id), name: market.market, assessment: market.assessment,
        selected: selectedMarket?.id === Number(market.id),
        gapRole: selectedGap?.origin.id === Number(market.id) ? 'origin' : selectedGap?.destination.id === Number(market.id) ? 'destination' : 'none',
        dimmed: Boolean(selectedGap && selectedGap.origin.id !== Number(market.id) && selectedGap.destination.id !== Number(market.id)),
      },
      geometry: { type: 'Point', coordinates: [Number(market.longitude), Number(market.latitude)] },
    })),
  });
  if (hoveredMarketId !== null) {
    try { map.setFeatureState({ source: 'market-data', id: hoveredMarketId }, { hover: true }); } catch { /* The source may still be loading. */ }
  }
}

function setHoveredMarket(id) {
  if (hoveredMarketId === id) return;
  if (hoveredMarketId !== null && map?.getSource('market-data')) {
    try { map.setFeatureState({ source: 'market-data', id: hoveredMarketId }, { hover: false }); } catch { /* A filtered feature may no longer exist. */ }
  }
  hoveredMarketId = id;
  if (id !== null && map?.getSource('market-data')) {
    try { map.setFeatureState({ source: 'market-data', id }, { hover: true }); } catch { /* The source may still be loading. */ }
  }
}

function filteredMarkets() {
  const query = $('market-search').value.trim().toLowerCase();
  const state = $('state').value;
  return markets.filter((market) => (state === 'all' || String(market.state) === state) && (signalFilter === 'all' || market.assessment === signalFilter)
    && (!query || (market.market + ' ' + market.state + ' ' + market.district).toLowerCase().includes(query)));
}

function drawMarkets() {
  const visible = filteredMarkets();
  populateManualControls();
  if (activeView === 'gaps' || activeView === 'manual') {
    renderGapPairs();
    if (activeView === 'manual') renderManualComparison();
    if (styleReady) {
      renderMapMarkers(markets);
      renderGapRoute();
    }
  } else {
    renderGapPairs();
    if (styleReady) {
      renderMapMarkers(visible);
      renderGapRoute();
    }
  }
  updateSignalCounts();
  $('market-count').textContent = visible.length + ' / ' + markets.length;
  renderList(visible);
  if (selectedMarket && activeView === 'signals' && !visible.some((item) => item.id === selectedMarket.id)) closeDetails();
}

function updateSignalCounts() {
  const counts = markets.reduce((result, market) => {
    result[market.assessment] = (result[market.assessment] || 0) + 1;
    return result;
  }, {});
  for (const chip of document.querySelectorAll('.signal-chip[data-signal]')) {
    const count = chip.querySelector('.chip-count');
    if (count) count.textContent = chip.dataset.signal === 'all' ? String(markets.length) : String(counts[chip.dataset.signal] || 0);
  }
}

function distanceKm(first, second) {
  const radians = (degrees) => degrees * Math.PI / 180;
  const lat1 = radians(Number(first.latitude));
  const lat2 = radians(Number(second.latitude));
  const deltaLat = lat2 - lat1;
  const deltaLon = radians(Number(second.longitude) - Number(first.longitude));
  const value = Math.sin(deltaLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(deltaLon / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(value), Math.sqrt(1 - value));
}

function routeKey(origin, destination) {
  return String(origin.id) + ':' + String(destination.id);
}

function formatTravelTime(seconds) {
  const minutes = Math.max(1, Math.round(Number(seconds) / 60));
  const hours = Math.floor(minutes / 60);
  const remainder = minutes % 60;
  if (hours && remainder) return `~${hours}h ${remainder}m`;
  if (hours) return `~${hours}h`;
  return `~${minutes}m`;
}

function enqueueRoadRoute(pair) {
  const key = routeKey(pair.origin, pair.destination);
  if (roadRouteCache.has(key) || roadRouteQueue.some((item) => item.key === key)) return;
  roadRouteQueue.push({ key, pair });
  processRoadRouteQueue();
}

async function processRoadRouteQueue() {
  if (roadRouteRequestActive || !roadRouteQueue.length) return;
  roadRouteRequestActive = true;
  const { key, pair } = roadRouteQueue.shift();
  const start = `${Number(pair.origin.longitude).toFixed(6)},${Number(pair.origin.latitude).toFixed(6)}`;
  const end = `${Number(pair.destination.longitude).toFixed(6)},${Number(pair.destination.latitude).toFixed(6)}`;
  try {
    const url = `https://router.project-osrm.org/route/v1/driving/${start};${end}?overview=full&geometries=geojson&steps=false`;
    const response = await fetch(url, { cache: 'force-cache', signal: AbortSignal.timeout(15000) });
    const body = await response.json();
    const route = body.code === 'Ok' && body.routes?.[0];
    if (!response.ok || !route || !Array.isArray(route.geometry?.coordinates) || route.geometry.coordinates.length < 2
      || !Number.isFinite(Number(route.distance)) || !Number.isFinite(Number(route.duration))) throw new Error('Road route is unavailable.');
    roadRouteCache.set(key, {
      distanceKm: Number((route.distance / 1000).toFixed(1)),
      durationSeconds: Number(route.duration),
      coordinates: route.geometry.coordinates,
    });
  } catch {
    roadRouteCache.set(key, { error: true });
  } finally {
    roadRouteRequestActive = false;
    renderGapPairs();
    if (manualPair && routeKey(manualPair.origin, manualPair.destination) === key) {
      manualPair.route = roadRouteCache.get(key);
      renderManualComparison();
    }
    if (styleReady) renderGapRoute();
    const selected = activeView === 'manual' ? manualPair : gapPairs.find((item) => item.id === selectedGapId);
    if (selected?.route?.coordinates && map) fitGapRoute(selected);
    processRoadRouteQueue();
  }
}

function hasGapEvidence(market, reportDate) {
  const arrival = market.arrival;
  return Boolean(arrival)
    && isoDate(arrival.arrivalDate) === reportDate
    && Number.isFinite(Number(arrival.arrivalQuantity)) && Number(arrival.arrivalQuantity) > 0
    && Number.isFinite(Number(arrival.weightedModalPricePerKg)) && Number(arrival.weightedModalPricePerKg) > 0
    && market.latitude !== null && market.latitude !== undefined && Number.isFinite(Number(market.latitude))
    && market.longitude !== null && market.longitude !== undefined && Number.isFinite(Number(market.longitude))
    && Number.isFinite(Number(market.arrivalChangePct)) && Number.isFinite(Number(market.priceChangePct))
    && market.baselineReports >= 4 && market.baselineSpanDays >= 7;
}

function buildGapPairs() {
  const reportDate = isoDate(snapshot?.latestDate);
  if (!reportDate || !markets.length) return [];
  const radius = Number($('gap-radius')?.value || 750);
  const eligible = markets.filter((market) => hasGapEvidence(market, reportDate));
  const sources = eligible.filter((market) => market.assessment === 'surplus');
  const destinations = eligible.filter((market) => market.assessment === 'demand' || market.assessment === 'tight');
  const pairs = [];
  for (const origin of sources) {
    for (const destination of destinations) {
      if (origin.id === destination.id) continue;
      const originPrice = Number(origin.arrival.weightedModalPricePerKg);
      const destinationPrice = Number(destination.arrival.weightedModalPricePerKg);
      const priceGapPerKg = destinationPrice - originPrice;
      if (priceGapPerKg <= 0) continue;
      const straightLineKm = distanceKm(origin, destination);
      if (!Number.isFinite(straightLineKm) || straightLineKm > radius) continue;
      const roadRoute = roadRouteCache.get(routeKey(origin, destination));
      if (roadRoute?.distanceKm > radius) continue;
      pairs.push({
        id: String(origin.id) + ':' + String(destination.id), origin, destination,
        reportDate, originPrice, destinationPrice, priceGapPerKg,
        priceGapPerTonne: priceGapPerKg * 1000, straightLineKm, route: roadRoute || null,
        distanceKm: roadRoute?.distanceKm ?? null,
      });
    }
  }
  return pairs.sort((a, b) => b.priceGapPerKg - a.priceGapPerKg
    || (a.distanceKm ?? Infinity) - (b.distanceKm ?? Infinity)
    || a.origin.market.localeCompare(b.origin.market));
}

function gapNode(tagName, className, value) {
  const node = document.createElement(tagName);
  node.className = className;
  node.textContent = value;
  return node;
}

function gapArrivalLabel(market) {
  const arrival = market.arrival;
  const current = Number(arrival.arrivalQuantity).toLocaleString('en-IN', { maximumFractionDigits: 2 });
  const unit = arrival.arrivalUnit || 'reported';
  const baseline = market.arrivalBaselineQuantity;
  return baseline === null || baseline === undefined
    ? `${current} ${unit} · ${percentLabel(market.arrivalChangePct)} vs median`
    : `${current} ${unit} · ${percentLabel(market.arrivalChangePct)} vs ${Number(baseline).toLocaleString('en-IN', { maximumFractionDigits: 2 })} ${unit} median`;
}

function renderGapPairs() {
  gapPairs = buildGapPairs();
  if (selectedGapId && !gapPairs.some((pair) => pair.id === selectedGapId)) selectedGapId = null;
  $('gap-tab-count').textContent = String(gapPairs.length);
  $('gap-count').textContent = gapPairs.length + (gapPairs.length === 1 ? ' pair' : ' pairs');
  const crop = snapshot?.commodity?.name || 'selected crop';
  const date = dateLabel(snapshot?.latestDate);
  const radius = Number($('gap-radius').value);
  const distanceLimit = radius >= 100000 ? 'India-wide' : 'within ' + radius.toLocaleString('en-IN') + ' km by road';
  $('gap-intro').textContent = crop + ' · latest report ' + date + ' · ' + distanceLimit + '. Road distance and approximate drive time follow OpenStreetMap routes. Pairing requires surplus evidence at the source, price and pressure evidence at the destination, and a positive same-day price edge.';
  const list = $('gap-list');
  roadRouteObserver?.disconnect();
  roadRouteObserver = null;
  const scrollTop = list.scrollTop;
  list.replaceChildren();
  if (!snapshot) {
    const waiting = document.createElement('div');
    waiting.className = 'empty-state';
    waiting.textContent = 'Waiting for the latest crop report.';
    list.append(waiting);
    return;
  }
  if (!gapPairs.length) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.textContent = roadRouteRequestActive || roadRouteQueue.length ? 'Calculating practical road routes for candidate pairs…' : 'No pair currently meets the pressure-evidence, positive-price-edge, and road-distance rules. Widen the distance, choose another crop, or refresh when more market reports are available.';
    list.append(empty);
    return;
  }
  for (const pair of gapPairs.slice(0, 40)) {
    const card = document.createElement('button');
    card.type = 'button';
    card.className = 'gap-pair' + (pair.id === selectedGapId ? ' selected' : '');
    card.setAttribute('aria-pressed', pair.id === selectedGapId ? 'true' : 'false');
    const routeSummary = pair.route?.distanceKm !== undefined
      ? `${pair.route.distanceKm.toLocaleString('en-IN')} km by road, ${formatTravelTime(pair.route.durationSeconds)}`
      : pair.route?.error ? 'road route unavailable' : 'road route calculating';
    card.setAttribute('aria-label', pair.origin.market + ' surplus source to ' + pair.destination.market + ' higher-price destination; ' + routeSummary + '; gross price gap ' + money(pair.priceGapPerKg) + ' per kilogram');

    const top = document.createElement('div'); top.className = 'gap-card-top';
    top.append(gapNode('span', 'gap-role origin', 'CANDIDATE ' + String(gapPairs.indexOf(pair) + 1)));
    top.append(gapNode('span', 'gap-distance', pair.route?.distanceKm !== undefined
      ? `${pair.route.distanceKm.toLocaleString('en-IN')} km road · ${formatTravelTime(pair.route.durationSeconds)}`
      : pair.route?.error ? 'Road route unavailable' : 'Calculating road route…'));

    const points = document.createElement('div'); points.className = 'gap-points';
    const originBox = document.createElement('div'); originBox.className = 'gap-market';
    originBox.append(gapNode('span', 'gap-role origin', 'SOURCE · SURPLUS'));
    originBox.append(gapNode('strong', 'gap-market-name', pair.origin.market));
    originBox.append(gapNode('span', 'gap-market-place', [pair.origin.district, pair.origin.state].filter(Boolean).join(', ')));
    originBox.append(gapNode('span', 'gap-market-arrival', 'Arrival ' + gapArrivalLabel(pair.origin)));
    const arrow = gapNode('span', 'gap-arrow', '→');
    const destinationBox = document.createElement('div'); destinationBox.className = 'gap-market';
    destinationBox.append(gapNode('span', 'gap-role destination', 'DESTINATION · ' + SIGNAL_SHORT_LABELS[pair.destination.assessment].toUpperCase()));
    destinationBox.append(gapNode('strong', 'gap-market-name', pair.destination.market));
    destinationBox.append(gapNode('span', 'gap-market-place', [pair.destination.district, pair.destination.state].filter(Boolean).join(', ')));
    destinationBox.append(gapNode('span', 'gap-market-arrival', 'Arrival ' + gapArrivalLabel(pair.destination)));
    points.append(originBox, arrow, destinationBox);

    const evidence = document.createElement('div'); evidence.className = 'gap-evidence-grid';
    const spread = document.createElement('div'); spread.className = 'gap-evidence';
    spread.append(gapNode('span', '', 'CROSS-MARKET PRICE EDGE'));
    spread.append(gapNode('strong', '', '+' + money(pair.priceGapPerKg) + '/kg'));
    spread.append(gapNode('small', '', 'Gross edge ' + money(pair.priceGapPerTonne) + '/tonne before costs'));
    const enteredTransportCost = $('transport-cost').value.trim() === '' ? null : Number($('transport-cost').value);
    if (Number.isFinite(enteredTransportCost) && enteredTransportCost >= 0) {
      const netEdge = pair.priceGapPerTonne - enteredTransportCost;
      spread.append(gapNode('small', '', 'Estimated after entered cost: ' + (netEdge >= 0 ? '+' : '−') + money(Math.abs(netEdge)) + '/tonne'));
    }
    if (pair.route?.distanceKm > 0) {
      spread.append(gapNode('small', '', 'Break-even per road km: ' + money(pair.priceGapPerTonne / pair.route.distanceKm) + '/tonne'));
    }
    const pressure = document.createElement('div'); pressure.className = 'gap-evidence pressure';
    pressure.append(gapNode('span', '', 'SUPPLY / DEMAND PRESSURE FIT'));
    pressure.append(gapNode('strong', '', 'Surplus → ' + SIGNAL_SHORT_LABELS[pair.destination.assessment]));
    pressure.append(gapNode('small', '', 'Source: arrivals ' + percentLabel(pair.origin.arrivalChangePct) + ', price ' + percentLabel(pair.origin.priceChangePct) + ' · Destination: arrivals ' + percentLabel(pair.destination.arrivalChangePct) + ', price ' + percentLabel(pair.destination.priceChangePct)));
    evidence.append(spread, pressure);
    card.append(top, points, evidence);
    card.addEventListener('click', () => selectGap(pair.id));
    card.dataset.routeKey = routeKey(pair.origin, pair.destination);
    list.append(card);
  }
  list.scrollTop = scrollTop;
  roadRouteObserver = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      const pair = gapPairs.find((item) => routeKey(item.origin, item.destination) === entry.target.dataset.routeKey);
      if (pair && !pair.route) enqueueRoadRoute(pair);
      roadRouteObserver.unobserve(entry.target);
    }
  }, { root: list, rootMargin: '220px 0px' });
  for (const card of list.querySelectorAll('.gap-pair')) roadRouteObserver.observe(card);
}

function manualMarketHasReport(market) {
  const price = Number(market.arrival?.weightedModalPricePerKg);
  return Boolean(market.arrival)
    && isoDate(market.arrival.arrivalDate) === isoDate(snapshot?.latestDate)
    && Number.isFinite(price) && price > 0
    && market.longitude !== null && market.longitude !== undefined
    && market.latitude !== null && market.latitude !== undefined
    && Number.isFinite(Number(market.longitude)) && Number.isFinite(Number(market.latitude));
}

function replaceOptions(select, options, selectedValue, emptyLabel) {
  select.replaceChildren();
  if (!options.length) {
    const option = document.createElement('option'); option.value = ''; option.textContent = emptyLabel; select.append(option); select.disabled = true; return '';
  }
  select.disabled = false;
  for (const item of options) {
    const option = document.createElement('option'); option.value = String(item.value); option.textContent = item.label; select.append(option);
  }
  select.value = options.some((item) => String(item.value) === String(selectedValue)) ? String(selectedValue) : String(options[0].value);
  return select.value;
}

function manualMarketOptions(state, role) {
  return markets.filter((market) => market.state === state && manualMarketHasReport(market)).sort((a, b) => {
    const sourceBias = role === 'source' ? Number(b.assessment === 'surplus') - Number(a.assessment === 'surplus') : 0;
    const destinationBias = role === 'destination'
      ? Number(['demand', 'tight'].includes(b.assessment)) - Number(['demand', 'tight'].includes(a.assessment)) : 0;
    return sourceBias || destinationBias
      || (role === 'source' ? 1 : -1) * (Number(a.arrival.weightedModalPricePerKg) - Number(b.arrival.weightedModalPricePerKg))
      || a.market.localeCompare(b.market);
  });
}

function populateManualControls() {
  const originState = $('manual-origin-state');
  if (!originState) return;
  const originStatePrevious = originState.value;
  const destinationState = $('manual-destination-state');
  const destinationStatePrevious = destinationState.value;
  const originMarketPrevious = $('manual-origin-market').value;
  const destinationMarketPrevious = $('manual-destination-market').value;
  const reportMarkets = markets.filter(manualMarketHasReport);
  const states = [...new Set(reportMarkets.map((market) => market.state).filter(Boolean))].sort((a, b) => a.localeCompare(b));
  const defaultSource = reportMarkets.find((market) => market.assessment === 'surplus')?.state || states[0];
  const defaultDestination = reportMarkets.find((market) => ['demand', 'tight'].includes(market.assessment) && market.state !== defaultSource)?.state
    || states.find((state) => state !== defaultSource) || defaultSource;
  const stateOptions = states.map((state) => ({ value: state, label: state }));
  const sourceState = replaceOptions(originState, stateOptions, originStatePrevious || defaultSource, 'No report data for this crop');
  const destinationStateValue = replaceOptions(destinationState, stateOptions, destinationStatePrevious || defaultDestination, 'No report data for this crop');
  const sourceMarkets = manualMarketOptions(sourceState, 'source');
  const destinationMarkets = manualMarketOptions(destinationStateValue, 'destination');
  replaceOptions($('manual-origin-market'), sourceMarkets.map((market) => ({
    value: market.id, label: [market.market, market.district].filter(Boolean).join(' · '),
  })), originMarketPrevious, 'No mandi reports in this state');
  replaceOptions($('manual-destination-market'), destinationMarkets.map((market) => ({
    value: market.id, label: [market.market, market.district].filter(Boolean).join(' · '),
  })), destinationMarketPrevious, 'No mandi reports in this state');
}

function manualInsightLine(label, value) {
  const row = document.createElement('div');
  row.append(gapNode('span', '', label), gapNode('strong', '', value));
  return row;
}

function arrivalVsBaselineLabel(market) {
  const current = market.arrival?.arrivalQuantity;
  if (current === null || current === undefined || !Number.isFinite(Number(current))) return 'Arrival unreported';
  const baseline = market.arrivalBaselineQuantity;
  const medianLabel = baseline === null || baseline === undefined
    ? '14-day median unavailable'
    : Number(baseline).toLocaleString('en-IN', { maximumFractionDigits: 2 }) + ' ' + (market.arrival.arrivalUnit || '');
  return `${Number(current).toLocaleString('en-IN', { maximumFractionDigits: 2 })} ${market.arrival.arrivalUnit || ''} vs ${medianLabel} · ${percentLabel(market.arrivalChangePct)}`;
}

function renderManualComparison() {
  const result = $('manual-result');
  if (!result) return;
  $('manual-report-date').textContent = snapshot?.latestDate ? dateLabel(snapshot.latestDate) : 'No report';
  result.replaceChildren();
  if (!manualPair) {
    const empty = document.createElement('div'); empty.className = 'empty-state';
    empty.textContent = 'Choose two regions and mandis to compare their reported prices and route.'; result.append(empty); return;
  }
  const origin = markets.find((market) => market.id === Number(manualPair.origin.id));
  const destination = markets.find((market) => market.id === Number(manualPair.destination.id));
  if (!origin || !destination) {
    manualPair = null;
    const empty = document.createElement('div'); empty.className = 'empty-state';
    empty.textContent = 'One or both selected mandis are missing from the current crop report. Choose the pair again.'; result.append(empty); return;
  }
  manualPair = { ...manualPair, origin, destination, route: roadRouteCache.get(routeKey(origin, destination)) || null };
  const pair = manualPair;
  const sourcePrice = Number(pair.origin.arrival?.weightedModalPricePerKg);
  const destinationPrice = Number(pair.destination.arrival?.weightedModalPricePerKg);
  if (!Number.isFinite(sourcePrice) || !Number.isFinite(destinationPrice)) {
    const empty = document.createElement('div'); empty.className = 'empty-state'; empty.textContent = 'One or both selected mandis have no matching weighted price in the latest report.'; result.append(empty); return;
  }
  const priceGapPerKg = destinationPrice - sourcePrice;
  const priceGapPerTonne = priceGapPerKg * 1000;
  const route = roadRouteCache.get(routeKey(pair.origin, pair.destination)) || pair.route;
  const card = document.createElement('div'); card.className = 'manual-result-card';
  const routeSummary = document.createElement('div'); routeSummary.className = 'manual-result-route';
  routeSummary.append(gapNode('strong', '', route?.distanceKm !== undefined
    ? `${route.distanceKm.toLocaleString('en-IN')} km road · ${formatTravelTime(route.durationSeconds)}`
    : route?.error ? 'Road route unavailable' : 'Calculating road route…'));
  routeSummary.append(gapNode('span', '', snapshot?.commodity?.name || 'Selected crop'));
  const points = document.createElement('div'); points.className = 'manual-result-points';
  const source = document.createElement('div'); source.className = 'manual-result-market';
  source.append(gapNode('strong', '', pair.origin.market));
  source.append(gapNode('span', '', [pair.origin.district, pair.origin.state].filter(Boolean).join(', ')));
  source.append(gapNode('span', '', '₹' + sourcePrice.toFixed(2) + '/kg · ' + SIGNAL_SHORT_LABELS[pair.origin.assessment]));
  const arrow = gapNode('span', 'gap-arrow', '→');
  const dest = document.createElement('div'); dest.className = 'manual-result-market';
  dest.append(gapNode('strong', '', pair.destination.market));
  dest.append(gapNode('span', '', [pair.destination.district, pair.destination.state].filter(Boolean).join(', ')));
  dest.append(gapNode('span', '', '₹' + destinationPrice.toFixed(2) + '/kg · ' + SIGNAL_SHORT_LABELS[pair.destination.assessment]));
  points.append(source, arrow, dest);
  const insights = document.createElement('div'); insights.className = 'manual-result-insights';
  insights.append(manualInsightLine('Destination price edge', `${priceGapPerKg >= 0 ? '+' : '−'}${money(Math.abs(priceGapPerKg))}/kg · ${priceGapPerTonne >= 0 ? '+' : '−'}${money(Math.abs(priceGapPerTonne))}/tonne`));
  const enteredCost = $('transport-cost').value.trim() === '' ? null : Number($('transport-cost').value);
  if (Number.isFinite(enteredCost) && enteredCost >= 0) {
    const net = priceGapPerTonne - enteredCost;
    insights.append(manualInsightLine('After entered transport cost', `${net >= 0 ? '+' : '−'}${money(Math.abs(net))}/tonne`));
  }
  if (route?.distanceKm > 0) {
    insights.append(manualInsightLine('Break-even allowance', `${money(priceGapPerTonne)}/tonne · ${money(priceGapPerTonne / route.distanceKm)}/tonne per road km`));
  }
  insights.append(manualInsightLine('Source arrivals vs 14-day median', arrivalVsBaselineLabel(pair.origin)));
  insights.append(manualInsightLine('Destination arrivals vs 14-day median', arrivalVsBaselineLabel(pair.destination)));
  insights.append(manualInsightLine('Price movement vs 14-day median', `Source ${percentLabel(pair.origin.priceChangePct)} · Destination ${percentLabel(pair.destination.priceChangePct)}`));
  card.append(routeSummary, points, insights); result.append(card);
}

function runManualComparison() {
  const origin = markets.find((market) => market.id === Number($('manual-origin-market').value));
  const destination = markets.find((market) => market.id === Number($('manual-destination-market').value));
  if (!origin || !destination) {
    manualPair = null; renderManualComparison();
    if (styleReady) { renderMapMarkers(markets); renderGapRoute(); }
    notify('Choose source and destination mandis with reported prices.', 'warn'); return;
  }
  if (origin.id === destination.id) {
    manualPair = null; renderManualComparison();
    if (styleReady) { renderMapMarkers(markets); renderGapRoute(); }
    notify('Choose two different mandis to compare.', 'warn'); return;
  }
  manualPair = { id: 'manual:' + routeKey(origin, destination), origin, destination, route: roadRouteCache.get(routeKey(origin, destination)) || null };
  renderManualComparison();
  if (manualPair.route?.error) roadRouteCache.delete(routeKey(origin, destination));
  if (!manualPair.route || manualPair.route.error) enqueueRoadRoute(manualPair);
  if (styleReady) { renderMapMarkers(markets); renderGapRoute(); }
  if (manualPair.route?.coordinates) fitGapRoute(manualPair);
  else fitMarketPair(origin, destination);
}

function fitMarketPair(origin, destination) {
  if (!map) return;
  const bounds = new maplibregl.LngLatBounds();
  bounds.extend([Number(origin.longitude), Number(origin.latitude)]);
  bounds.extend([Number(destination.longitude), Number(destination.latitude)]);
  const narrow = window.innerWidth <= 760;
  const panelBottom = document.querySelector('.panel')?.getBoundingClientRect().bottom || Math.round(window.innerHeight * 0.6);
  map.fitBounds(bounds, {
    padding: narrow
      ? { top: Math.min(window.innerHeight - 90, Math.round(panelBottom + 40)), right: 60, bottom: 32, left: 60 }
      : { top: 110, right: 70, bottom: 100, left: routeMapLeftPadding() },
    maxZoom: 8.2, duration: 650,
  });
}

function renderGapRoute() {
  const source = map?.getSource('gap-link');
  if (!source) return;
  const pair = activeView === 'gaps' ? gapPairs.find((item) => item.id === selectedGapId) : activeView === 'manual' ? manualPair : null;
  source.setData({
    type: 'FeatureCollection',
    features: pair?.route?.coordinates ? [{
      type: 'Feature', properties: { originId: pair.origin.id, destinationId: pair.destination.id },
      geometry: { type: 'LineString', coordinates: pair.route.coordinates },
    }] : [],
  });
}

function fitGapRoute(pair) {
  if (!map || !pair?.route?.coordinates?.length) return;
  const bounds = new maplibregl.LngLatBounds();
  for (const coordinate of pair.route.coordinates) bounds.extend(coordinate);
  const narrow = window.innerWidth <= 760;
  const panelBottom = document.querySelector('.panel')?.getBoundingClientRect().bottom || Math.round(window.innerHeight * 0.6);
  map.fitBounds(bounds, {
    padding: narrow
      ? { top: Math.min(window.innerHeight - 90, Math.round(panelBottom + 40)), right: 60, bottom: 32, left: 60 }
      : { top: 110, right: 70, bottom: 100, left: routeMapLeftPadding() },
    maxZoom: 8.2, duration: 650,
  });
}

function selectGap(id) {
  const pair = gapPairs.find((item) => item.id === id);
  if (!pair) return;
  selectedGapId = id;
  selectedMarket = null;
  document.body.classList.remove('has-detail');
  $('detail-card').hidden = true;
  renderGapPairs();
  if (!pair.route) enqueueRoadRoute(pair);
  if (pair.route?.error) {
    roadRouteCache.delete(routeKey(pair.origin, pair.destination));
    enqueueRoadRoute(pair);
  }
  if (styleReady) {
    renderMapMarkers(markets);
    renderGapRoute();
  }
  if (pair.route?.coordinates) fitGapRoute(pair);
  else if (map) {
    const bounds = new maplibregl.LngLatBounds();
    bounds.extend([Number(pair.origin.longitude), Number(pair.origin.latitude)]);
    bounds.extend([Number(pair.destination.longitude), Number(pair.destination.latitude)]);
    const narrow = window.innerWidth <= 760;
    const panelBottom = document.querySelector('.panel')?.getBoundingClientRect().bottom || Math.round(window.innerHeight * 0.6);
    map.fitBounds(bounds, {
      padding: narrow
        ? { top: Math.min(window.innerHeight - 90, Math.round(panelBottom + 40)), right: 60, bottom: 32, left: 60 }
        : { top: 110, right: 70, bottom: 100, left: routeMapLeftPadding() },
      maxZoom: 8.2, duration: 650,
    });
  }
}

function setActiveView(view) {
  if (view === activeView) return;
  activeView = view;
  selectedGapId = null;
  $('signal-view').hidden = view !== 'signals';
  $('gap-view').hidden = view !== 'gaps';
  $('manual-view').hidden = view !== 'manual';
  $('season-view').hidden = view !== 'seasonal';
  $('signals-tab').classList.toggle('active', view === 'signals');
  $('gaps-tab').classList.toggle('active', view === 'gaps');
  $('manual-tab').classList.toggle('active', view === 'manual');
  $('season-tab').classList.toggle('active', view === 'seasonal');
  $('signals-tab').setAttribute('aria-selected', view === 'signals' ? 'true' : 'false');
  $('gaps-tab').setAttribute('aria-selected', view === 'gaps' ? 'true' : 'false');
  $('manual-tab').setAttribute('aria-selected', view === 'manual' ? 'true' : 'false');
  $('season-tab').setAttribute('aria-selected', view === 'seasonal' ? 'true' : 'false');
  document.body.classList.toggle('gap-view-open', view === 'gaps' || view === 'manual');
  document.body.classList.toggle('season-view-open', view === 'seasonal');
  document.querySelector('.filter-row').hidden = view === 'gaps' || view === 'manual';
  $('logistics-cost-control').hidden = view !== 'gaps' && view !== 'manual';
  if (view === 'seasonal') loadSeasonalData();
  if (view === 'manual') { populateManualControls(); renderManualComparison(); }
  closeDetails();
  if (styleReady) { renderMapMarkers(view === 'gaps' || view === 'manual' ? markets : filteredMarkets()); renderGapRoute(); }
}

function appendSeasonCards(target, items, stage) {
  target.replaceChildren();
  if (!items.length) { const empty=document.createElement('div'); empty.className='season-empty'; empty.textContent='No seasonal crops are configured for this period.'; target.append(empty); return; }
  for (const item of items) {
    const card=document.createElement('details'); card.className='season-card';
    const summary=document.createElement('summary');
    const name=document.createElement('span'); name.className='season-crop-name'; name.textContent=item.name;
    const meta=document.createElement('span'); meta.className='season-crop-meta'; meta.textContent=item.marketCount ? `${item.marketCount} markets · ${dateLabel(item.reportDate)}` : (!item.supported ? 'Not covered by this market feed' : (seasonalData?.priceFeedUnavailable ? 'Market feed offline' : 'No current rows'));
    summary.append(name,meta); card.append(summary);
    const note=document.createElement('p'); note.textContent=item.context || `${stage} Season timing is national guidance; local windows vary.`; card.append(note);
    if (item.marketCount) {
      const price=document.createElement('p'); price.textContent=`Median reported weighted modal price ₹${Number(item.medianPricePerKg).toFixed(2)}/kg · AGMARKNET daily report.`; card.append(price);
      const rows=document.createElement('div'); rows.className='season-markets';
      for (const market of item.rows.slice(0,4)) { const line=document.createElement('div'); line.className='season-market'; const place=document.createElement('span'); place.textContent=[market.market,market.district,market.state].filter(Boolean).join(' · '); const value=document.createElement('strong'); value.textContent=money(market.modalPricePerKg)+'/kg'; line.append(place,value); rows.append(line); }
      card.append(rows);
    }
    target.append(card);
  }
}

async function loadSeasonalData(force=false) {
  const list=$('season-list'); $('season-title').textContent='Loading official market reports…';
  try {
    const response=await fetch('/api/seasonal?state='+encodeURIComponent($('state').value)+'&force='+(force?'1':'0'),{cache:'no-store'});
    const data=await response.json(); if(!response.ok) throw new Error(data.detail||data.message||'Seasonal calendar unavailable.');
    seasonalData=data; $('season-title').textContent=data.season.label+' · '+data.season.stage;
    $('season-asof').textContent=data.priceFeedUnavailable?'Calendar available · market prices offline':(data.reportDate?'Market report dated '+dateLabel(data.reportDate):'No current market report');
    if(data.priceFeedUnavailable) notify('Season calendar loaded. Daily market prices could not be reached; retry Refresh data.', 'warn');
    appendSeasonCards(list,data.cropPrices,data.season.stage);
    appendSeasonCards($('commercial-crop-list'),data.commercialCrops,'Commercial crop context.');
  } catch(error) {
    $('season-title').textContent='Seasonal prices unavailable';
    list.replaceChildren(); const note=document.createElement('div'); note.className='season-empty'; note.textContent=error.message+' Season calendar remains available from ICAR; retry with Refresh data.'; list.append(note);
  }
}

function sortMarkets(items) {
  const copy = [...items];
  if (sortMode === 1) copy.sort((a, b) => (a.pricePerKg ?? Infinity) - (b.pricePerKg ?? Infinity));
  else if (sortMode === 2) copy.sort((a, b) => (b.pricePerKg ?? -Infinity) - (a.pricePerKg ?? -Infinity));
  else copy.sort((a, b) => {
    return Math.abs(b.trend?.changePct ?? 0) - Math.abs(a.trend?.changePct ?? 0) || a.market.localeCompare(b.market);
  });
  return copy;
}

function renderList(items) {
  const list = $('market-list');
  list.replaceChildren();
  if (!snapshot) {
    const note = document.createElement('div'); note.className = 'list-loading'; note.textContent = 'Waiting for the first official report'; list.append(note); return;
  }
  if (!items.length) {
    const empty = document.createElement('div'); empty.className = 'empty-state';
    empty.textContent = markets.length ? 'No featured market matches these filters.' : 'No market price rows for this produce in the latest report.';
    list.append(empty); return;
  }
  for (const market of sortMarkets(items)) {
    const button = document.createElement('button'); button.className = 'market-row' + (selectedMarket?.id === market.id ? ' selected' : ''); button.type = 'button'; button.dataset.marketId = String(market.id);
    const first = document.createElement('span'); first.className = 'market-row-main';
    const title = document.createElement('span'); title.className = 'market-name'; title.textContent = market.market;
    const sub = document.createElement('span'); sub.className = 'market-place'; sub.textContent = market.district ? market.district + ', ' + market.state : market.state;
    first.append(title, sub);
    const side = document.createElement('span'); side.className = 'market-row-side';
    const price = document.createElement('strong'); price.textContent = money(market.pricePerKg) + '/kg';
    const tag = document.createElement('span'); tag.className = 'market-signal ' + market.assessment;
    tag.textContent = SIGNAL_SHORT_LABELS[market.assessment] || SIGNAL_SHORT_LABELS.insufficient;
    const trendTag = document.createElement('span'); trendTag.className = 'market-trend ' + market.priceSignal;
    trendTag.textContent = market.trend ? ((market.trend.changePct > 0 ? '+' : '') + market.trend.changePct.toFixed(1) + '% · 7-day price') : 'price history unavailable';
    const arrival = document.createElement('span'); arrival.className = 'market-arrival';
    arrival.textContent = market.arrival && market.arrival.arrivalQuantity !== null
      ? 'Arrival ' + Number(market.arrival.arrivalQuantity).toLocaleString('en-IN', { maximumFractionDigits: 2 }) + ' ' + (market.arrival.arrivalUnit || '')
      : 'Arrivals unreported';
    side.append(price, tag, trendTag, arrival);
    button.append(first, side);
    button.addEventListener('pointerenter', () => setHoveredMarket(Number(market.id)));
    button.addEventListener('pointerleave', () => setHoveredMarket(null));
    button.addEventListener('click', () => selectMarket(market.id, true));
    list.append(button);
  }
}

function selectMarket(id, fly) {
  selectedMarket = markets.find((item) => Number(item.id) === Number(id)) || null;
  if (!selectedMarket) return;
  renderDetails(selectedMarket);
  if (fly && map) map.easeTo({ center: [selectedMarket.longitude, selectedMarket.latitude], zoom: Math.max(map.getZoom(), 7.1), duration: 520, offset: [120, 0] });
  for (const button of document.querySelectorAll('.market-row')) button.classList.toggle('selected', Number(button.dataset.marketId) === Number(id));
  drawMarkets();
}

function textNode(parent, selector, value) {
  const node = parent.querySelector(selector);
  if (node) node.textContent = value;
}

function renderDetails(market) {
  const card = $('detail-card');
  card.hidden = false;
  document.body.classList.add('has-detail');
  if (window.matchMedia('(max-width: 980px)').matches) setPanelCollapsed(true);
  card.innerHTML = '<div class="detail-top"><div class="detail-tag"><span class="status-dot"></span>LATEST REPORTED MARKET</div><button class="close-detail" type="button" aria-label="Close details">×</button></div>'
    + '<h2 class="detail-market"></h2><p class="detail-location"></p>'
    + '<div class="detail-price"><div><span class="detail-label">REPRESENTATIVE MODAL PRICE</span><strong class="detail-price-value"></strong><span class="detail-crop"></span><span class="detail-unit">per kg · unweighted median of reported varieties</span></div><div class="detail-date"></div></div>'
    + '<div class="detail-signal"><div class="signal-orb"></div><div><span class="detail-label">14-DAY MARKET SIGNAL</span><strong class="detail-signal-name"></strong><p class="detail-signal-copy"></p></div></div>'
    + '<div class="arrival-metrics"><div><span>Latest arrival</span><strong class="detail-arrival"></strong></div><div><span>Prior 14-day arrival median</span><strong class="detail-arrival-baseline"></strong></div><div><span>Latest weighted price</span><strong class="detail-arrival-price"></strong></div><div><span>Prior 14-day price median</span><strong class="detail-price-baseline"></strong></div></div>'
    + '<div class="trend-chart"><div class="chart-caption"><span>7-day reported modal price</span><strong class="chart-change"></strong></div><svg class="trend-svg" viewBox="0 0 280 52" preserveAspectRatio="none" aria-label="Seven day price trend"></svg><div class="chart-dates"><span class="chart-start"></span><span class="chart-end"></span></div></div>'
    + '<div class="price-range"><div><span>Lowest reported</span><strong class="price-low"></strong></div><div><span>Highest reported</span><strong class="price-high"></strong></div><div><span>Variety records</span><strong class="report-count"></strong></div></div>'
    + '<div class="variant-table"><div class="variant-head"><span>Variety / grade</span><span>Modal / kg</span></div><div class="variant-rows"></div></div>'
    + '<div class="detail-confidence"><span class="confidence-tag">Evidence incomplete</span><span class="detail-evidence-copy"></span></div>'
    + '<a class="maps-link" target="_blank" rel="noreferrer">Open this market on Google Maps ↗</a>';
  const trend = market.trend;
  const currentPrice = market.arrival?.weightedModalPricePerKg;
  const baselineReports = market.baselineReports || 0;
  textNode(card, '.detail-market', market.market);
  textNode(card, '.detail-location', (market.district ? market.district + ' · ' : '') + market.state);
  textNode(card, '.detail-price-value', money(market.pricePerKg) + '/kg');
  const displayedCrop = snapshot?.commodity?.name || commodities.find((item) => Number(item.id) === Number($('commodity').value))?.name || 'Selected crop';
  textNode(card, '.detail-crop', 'Crop · ' + displayedCrop);
  textNode(card, '.detail-date', 'Report date · ' + dateLabel(snapshot?.latestDate) + '\nFetched at · ' + stampLabel(snapshot?.completedAt));
  textNode(card, '.detail-signal-name', SIGNAL_LABELS[market.assessment] || SIGNAL_LABELS.insufficient);
  textNode(card, '.detail-signal-copy', market.assessmentReason);
  textNode(card, '.detail-arrival', market.arrival && market.arrival.arrivalQuantity !== null
    ? Number(market.arrival.arrivalQuantity).toLocaleString('en-IN', { maximumFractionDigits: 2 }) + ' ' + (market.arrival.arrivalUnit || '')
    : 'Not reported');
  textNode(card, '.detail-arrival-baseline', market.arrivalBaselineQuantity !== null && market.arrivalBaselineQuantity !== undefined
    ? Number(market.arrivalBaselineQuantity).toLocaleString('en-IN', { maximumFractionDigits: 2 }) + ' ' + (market.arrival?.arrivalUnit || '')
    : 'Not enough history');
  textNode(card, '.detail-arrival-price', currentPrice !== null && currentPrice !== undefined ? money(currentPrice) + '/kg' : 'Not reported');
  textNode(card, '.detail-price-baseline', market.priceBaselinePerKg !== null && market.priceBaselinePerKg !== undefined ? money(market.priceBaselinePerKg) + '/kg' : 'Not enough history');
  textNode(card, '.detail-evidence-copy', baselineReports + ' earlier same-market reports across ' + (market.baselineSpanDays || 0) + ' days. Short-term signal only; production, seasonal harvest, weather and news context are not yet joined.');
  textNode(card, '.chart-change', trend ? ((trend.changePct > 0 ? '+' : '') + trend.changePct.toFixed(1) + '%') : 'Unavailable');
  textNode(card, '.chart-start', trend ? dateLabel(trend.firstDate) : 'No history');
  textNode(card, '.chart-end', trend ? dateLabel(trend.lastDate) : '');
  textNode(card, '.price-low', money(market.minPricePerKg) + '/kg');
  textNode(card, '.price-high', money(market.maxPricePerKg) + '/kg');
  textNode(card, '.report-count', String(market.reportCount));
  card.querySelector('.detail-signal').classList.add('assessment-' + market.assessment);
  const signalColor = SIGNAL_COLORS[market.assessment] || SIGNAL_COLORS.insufficient;
  card.querySelector('.signal-orb').style.background = signalColor;
  card.querySelector('.signal-orb').style.boxShadow = '0 0 18px ' + signalColor;
  const confidence = card.querySelector('.confidence-tag');
  confidence.textContent = market.assessment === 'insufficient' ? 'Evidence needed' : market.assessment === 'demand' ? 'Proxy signal' : 'Indicative';
  confidence.classList.toggle('not-enough-data', market.assessment === 'insufficient');
  const maps = card.querySelector('.maps-link');
  maps.href = 'https://www.google.com/maps/search/?api=1&query=' + encodeURIComponent(market.latitude + ',' + market.longitude);
  const rows = card.querySelector('.variant-rows');
  for (const record of market.rows) {
    const row = document.createElement('div'); row.className = 'variant-row';
    const name = document.createElement('span'); name.textContent = record.variety + ' · ' + record.grade;
    const value = document.createElement('strong'); value.textContent = money(record.modalPricePerKg);
    row.append(name, value); rows.append(row);
  }
  if (!market.rows.length) {
    const row = document.createElement('div'); row.className = 'variant-row';
    const note = document.createElement('span'); note.textContent = 'No variety-wise price report for this market and date.';
    row.append(note); rows.append(row);
  }
  const close = card.querySelector('.close-detail');
  close.addEventListener('click', closeDetails);
  drawSparkline(card.querySelector('.trend-svg'), trend, market.priceSignal);
}

function drawSparkline(svg, trend, signal) {
  svg.replaceChildren();
  if (!trend?.series?.length) return;
  const values = trend.series.map((item) => item.modalPricePerKg);
  const min = Math.min(...values), max = Math.max(...values), range = max - min || 1;
  const points = values.map((value, index) => {
    const x = 4 + (index / Math.max(1, values.length - 1)) * 272;
    const y = 45 - ((value - min) / range) * 37;
    return x.toFixed(1) + ',' + y.toFixed(1);
  }).join(' ');
  const ns = 'http://www.w3.org/2000/svg';
  const line = document.createElementNS(ns, 'polyline');
  line.setAttribute('points', points); line.setAttribute('fill', 'none'); line.setAttribute('stroke', PRICE_COLORS[signal]); line.setAttribute('stroke-width', '2.4'); line.setAttribute('stroke-linecap', 'round'); line.setAttribute('stroke-linejoin', 'round');
  svg.append(line);
}

function closeDetails() {
  selectedMarket = null;
  document.body.classList.remove('has-detail');
  $('detail-card').hidden = true;
  drawMarkets();
}

function setSidebarWidth(value, persist = false) {
  const maxWidth = Math.max(280, Math.min(520, Math.floor(window.innerWidth * 0.56)));
  const fallback = window.innerWidth <= 1180 ? 320 : 354;
  const requested = Number(value) || fallback;
  sidebarWidth = Math.round(Math.max(280, Math.min(maxWidth, requested)));
  document.body.style.setProperty('--panel-width', sidebarWidth + 'px');
  const handle = $('sidebar-resize-handle');
  handle.setAttribute('aria-valuenow', String(sidebarWidth));
  handle.setAttribute('aria-valuemax', String(maxWidth));
  if (persist) {
    sidebarWidthCustomized = true;
    try { localStorage.setItem('mandi-signal-sidebar-width', String(sidebarWidth)); } catch { /* Keep the resized width for this session. */ }
  }
}

function initializeSidebarWidth() {
  let savedWidth = null;
  try { savedWidth = Number(localStorage.getItem('mandi-signal-sidebar-width')) || null; } catch { savedWidth = null; }
  sidebarWidthCustomized = savedWidth !== null;
  setSidebarWidth(savedWidth || (window.innerWidth <= 1180 ? 320 : 354));
}

function wireSidebarResizing() {
  const handle = $('sidebar-resize-handle');
  const panel = $('filter-panel');
  handle.addEventListener('pointerdown', (event) => {
    if (event.button !== 0 || document.body.classList.contains('panel-collapsed')) return;
    event.preventDefault();
    handle.setPointerCapture(event.pointerId);
  });
  handle.addEventListener('pointermove', (event) => {
    if (!handle.hasPointerCapture(event.pointerId)) return;
    setSidebarWidth(event.clientX - panel.getBoundingClientRect().left);
  });
  const finishResize = (event) => {
    if (!handle.hasPointerCapture(event.pointerId)) return;
    setSidebarWidth(event.clientX - panel.getBoundingClientRect().left, true);
    handle.releasePointerCapture(event.pointerId);
  };
  handle.addEventListener('pointerup', finishResize);
  handle.addEventListener('pointercancel', finishResize);
  handle.addEventListener('keydown', (event) => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const nextWidth = event.key === 'Home' ? 280
      : event.key === 'End' ? Math.min(520, Math.floor(window.innerWidth * 0.56))
      : sidebarWidth + (event.key === 'ArrowRight' ? 20 : -20);
    setSidebarWidth(nextWidth, true);
  });
}

function routeMapLeftPadding() {
  if (window.innerWidth <= 980) return 60;
  if (document.body.classList.contains('panel-collapsed')) return 70;
  const panel = $('filter-panel');
  return Math.round((panel?.getBoundingClientRect().right || sidebarWidth) + 32);
}

function setPanelCollapsed(collapsed) {
  const isMobile = window.matchMedia('(max-width: 980px)').matches;
  document.body.classList.toggle('panel-collapsed', collapsed);
  const mobileToggle = $('mobile-panel-toggle');
  mobileToggle.setAttribute('aria-expanded', String(!collapsed));
  mobileToggle.querySelector('.mobile-panel-toggle-label').textContent =
    isMobile && !collapsed ? 'Hide filters and markets' : 'Filters, signals & gaps';
  const desktopToggle = $('sidebar-toggle');
  desktopToggle.setAttribute('aria-expanded', String(!collapsed));
  desktopToggle.setAttribute('aria-label', collapsed ? 'Expand market sidebar' : 'Collapse market sidebar');
  desktopToggle.title = collapsed ? 'Expand market sidebar' : 'Collapse market sidebar';
  $('sidebar-toggle-label').textContent = collapsed ? 'Expand market sidebar' : 'Collapse market sidebar';
  desktopToggle.querySelector('.sidebar-toggle-icon').textContent = collapsed ? '›' : '‹';
}

function populateFilters() {
  const select = $('commodity');
  const sections = ['Vegetable', 'Fruit'];
  for (const section of sections) {
    const group = document.createElement('optgroup'); group.label = section === 'Vegetable' ? 'Vegetables' : 'Fruits';
    for (const commodity of commodities.filter((item) => item.group === section)) {
      const option = document.createElement('option'); option.value = String(commodity.id); option.textContent = commodity.name; group.append(option);
    }
    select.append(group);
  }
  const tomato = commodities.find((item) => item.name.toLowerCase() === 'tomato');
  if (tomato) { select.value = String(tomato.id); $('commodity-selected-label').textContent=tomato.name; }
  renderCommodityOptions('');
  const states = [...new Set(directory.map((market) => market.state))].sort((a, b) => a.localeCompare(b));
  for (const state of states) { const option = document.createElement('option'); option.value = state; option.textContent = state; $('state').append(option); }
}

function renderCommodityOptions(query) {
  const list=$('commodity-options'); list.replaceChildren();
  const normalized=query.trim().toLowerCase();
  const matches=commodities.filter((item)=>item.name.toLowerCase().includes(normalized));
  if(!matches.length) { const empty=document.createElement('div'); empty.className='commodity-empty'; empty.textContent='No produce matches this search.'; list.append(empty); return; }
  for(const item of matches) { const option=document.createElement('button'); option.type='button'; option.className='commodity-option'; option.role='option'; option.setAttribute('aria-selected',String(Number($('commodity').value)===Number(item.id))); option.textContent=item.name; option.addEventListener('click',()=>selectCommodity(item)); list.append(option); }
}

function positionCommodityPopover() {
  const trigger=$('commodity-picker-toggle').getBoundingClientRect();
  const popover=$('commodity-picker-popover');
  const height=Math.min(360,window.innerHeight-24);
  const top=trigger.bottom+5+height<=window.innerHeight-12?trigger.bottom+5:Math.max(12,trigger.top-height-5);
  popover.style.left=Math.max(8,Math.min(trigger.left,window.innerWidth-trigger.width-8))+'px';
  popover.style.width=Math.min(trigger.width,window.innerWidth-16)+'px';
  popover.style.top=top+'px';
  popover.style.maxHeight=height+'px';
}

function setCommodityPickerOpen(open) {
  const popover=$('commodity-picker-popover');
  popover.hidden=!open;
  $('commodity-picker-toggle').setAttribute('aria-expanded',String(open));
  document.querySelector('.commodity-picker').classList.toggle('commodity-picker-open',open);
  if(open) { positionCommodityPopover(); $('commodity-search').value=''; renderCommodityOptions(''); $('commodity-search').focus(); }
}

function selectCommodity(item) {
  const select=$('commodity'); const changed=Number(select.value)!==Number(item.id);
  select.value=String(item.id); $('commodity-selected-label').textContent=item.name;
  setCommodityPickerOpen(false);
  if(changed) select.dispatchEvent(new Event('change',{bubbles:true}));
  else refreshData({force:true});
}

async function refreshData({ force = true } = {}) {
  if (refreshBusy) return;
  refreshBusy = true;
  const button = $('refresh');
  button.classList.add('busy'); button.disabled = true;
  button.querySelector('.refresh-icon').textContent = '◌';
  $('top-status-text').textContent = 'Refreshing official prices and arrival history';
  $('feed-note').textContent = 'Checking the latest report and 14-day baseline…';
  const waitHint = window.setTimeout(() => {
    if (!refreshBusy) return;
    $('top-status-text').textContent = 'Still collecting the official market report';
    $('feed-note').textContent = 'Daily prices and arrival history can take longer when AGMARKNET is slow. This refresh is time-bounded; the map will show saved data if available.';
  }, 15000);
  try {
    const id = Number($('commodity').value || 65);
    const url = '/api/refresh?commodityId=' + id + '&force=' + (force ? '1' : '0');
    const response = await fetch(url, { cache: 'no-store' });
    const body = await response.json();
    if (!response.ok) throw new Error([body.message, body.detail].filter(Boolean).join(' ') || 'Could not refresh the market report.');
    snapshot = body;
    if (Number($('commodity').value) !== Number(snapshot.commodity?.id)) {
      refreshBusy = false;
      button.classList.remove('busy'); button.disabled = false; button.querySelector('.refresh-icon').textContent = '↻';
      return await refreshData({ force: false });
    }
    markets = aggregate(snapshot.rows || [], snapshot.trends || {}, snapshot.arrivals || [], snapshot.arrivalHistory || [], snapshot.latestDate || '');
    drawMarkets();
    if (selectedMarket) {
      const refreshedSelection = markets.find((item) => item.id === selectedMarket.id);
      if (refreshedSelection) { selectedMarket = refreshedSelection; renderDetails(selectedMarket); }
      else closeDetails();
    }
    $('top-status-text').textContent = (body.stale ? 'Showing saved report · ' : 'Official feed through ') + dateLabel(body.latestDate) + ' · checked ' + stampLabel(body.completedAt);
    $('top-status-text').className = body.stale ? 'stale-text' : '';
    $('feed-note').textContent = (body.stale ? 'Saved snapshot · ' : 'Daily report · ') + dateLabel(body.latestDate) + ' · arrivals ' + (body.arrivalRowsCount ?? (body.arrivals || []).length) + '/' + directory.length + ' · history loaded ' + (body.arrivalHistoryDaysCovered || 0) + '/' + (body.arrivalHistoryWindowDays || 14) + ' dates' + (body.arrivalsStale ? ' · arrivals saved' : '') + (body.trendsPending ? ' · 7-day price trends updating in background' : '');
    if (body.stale) notify((body.refreshError || 'Showing the last saved report.') + (body.refreshErrorDetail ? ' · ' + body.refreshErrorDetail : ''), 'warn');
    else if (body.arrivalError) notify('Prices refreshed; the latest arrival report is unavailable. Affected markets need more evidence.', 'warn');
    else if (body.arrivalHistoryErrors?.length) notify('Latest report refreshed; some days in the arrival baseline could not be reached.', 'warn');
    else if (body.trendsPending) notify('Daily prices and arrival history refreshed. Weekly price trends are updating in the background.', 'success');
    else if (body.trendCoverage === 0) notify('Daily prices and arrival history refreshed. Seven-day price trends are unavailable.', 'warn');
    else if (body.trendsStale) notify('Daily prices are fresh; using the last saved weekly trends.', 'warn');
    else notify('Prices refreshed from the official daily report.', 'success');
    if (body.trendsPending) monitorTrendUpdate(Number(body.commodity?.id), body.startedAt);
  } catch (error) {
    $('top-status-text').textContent = 'Official feed is unavailable';
    $('top-status-text').className = 'stale-text';
    const requestedId = Number($('commodity').value);
    const cached = snapshot && Number(snapshot.commodity?.id) === requestedId
      ? snapshot
      : await fetch('/api/last-good?commodityId=' + requestedId).then((response) => response.ok ? response.json() : null).catch(() => null);
    if (cached) {
      snapshot = { ...cached, stale: true };
      markets = aggregate(snapshot.rows || [], snapshot.trends || {}, snapshot.arrivals || [], snapshot.arrivalHistory || [], snapshot.latestDate || ''); drawMarkets();
      notify((error.message || 'Refresh failed.') + ' Showing the saved report from ' + dateLabel(snapshot.latestDate) + '.', 'warn');
      $('top-status-text').textContent = 'Showing saved ' + snapshot.commodity.name + ' report · ' + dateLabel(snapshot.latestDate);
      $('feed-note').textContent = 'No newer report is available. Saved data for this crop · arrivals ' + (snapshot.arrivalRowsCount ?? (snapshot.arrivals || []).length) + '/' + directory.length + ' · history loaded ' + (snapshot.arrivalHistoryDaysCovered || 0) + '/' + (snapshot.arrivalHistoryWindowDays || 14) + ' dates';
    } else {
      const latest = await fetch('/api/last-good').then((response) => response.ok ? response.json() : null).catch(() => null);
      const requested = commodities.find((item) => Number(item.id) === requestedId)?.name || 'this produce';
      if (snapshot && Number(snapshot.commodity?.id) !== requestedId) {
        snapshot = null;
        markets = [];
        selectedMarket = null;
        drawMarkets();
      }
      $('feed-note').textContent = latest && Number(latest.commodity?.id) !== requestedId
        ? 'No saved ' + requested + ' report. The most recent saved report is ' + latest.commodity.name + ' · ' + dateLabel(latest.latestDate) + '; select that crop to view it.'
        : 'No saved report for ' + requested + '. Try Refresh again when the official feed is available.';
      notify(error.message || 'Could not reach the official data feed. ' + $('feed-note').textContent, 'error');
    }
  } finally {
    window.clearTimeout(waitHint);
    refreshBusy = false;
    button.classList.remove('busy'); button.disabled = false; button.querySelector('.refresh-icon').textContent = '↻';
  }
}

function monitorTrendUpdate(commodityId, startedAt) {
  let checks = 0;
  const poll = async () => {
    if (Number($('commodity').value) !== commodityId || snapshot?.startedAt !== startedAt) return;
    try {
      const response = await fetch('/api/last-good?commodityId=' + commodityId, { cache: 'no-store' });
      if (response.ok) {
        const saved = await response.json();
        if (saved.startedAt === startedAt && !saved.trendsPending) {
          snapshot = saved;
          markets = aggregate(saved.rows || [], saved.trends || {}, saved.arrivals || [], saved.arrivalHistory || [], saved.latestDate || '');
          drawMarkets();
          $('feed-note').textContent = 'Daily report · ' + dateLabel(saved.latestDate) + ' · arrivals ' + (saved.arrivalRowsCount ?? (saved.arrivals || []).length) + '/' + directory.length + ' · history loaded ' + (saved.arrivalHistoryDaysCovered || 0) + '/' + (saved.arrivalHistoryWindowDays || 14) + ' dates';
          return;
        }
      }
    } catch { /* Keep the core daily report visible if this optional update fails. */ }
    checks += 1;
    if (checks < 12) window.setTimeout(poll, 5000);
    else $('feed-note').textContent = 'Daily prices and arrival history are current; weekly price trends could not be updated yet.';
  };
  window.setTimeout(poll, 5000);
}

function wireControls() {
  if ($('commodity-picker-popover').parentElement !== document.body) document.body.append($('commodity-picker-popover'));
  initializeSidebarWidth();
  wireSidebarResizing();
  window.addEventListener('resize', () => {
    setSidebarWidth(sidebarWidthCustomized ? sidebarWidth : (window.innerWidth <= 1180 ? 320 : 354));
  });
  const mobilePanelQuery = window.matchMedia('(max-width: 980px)');
  setPanelCollapsed(mobilePanelQuery.matches);
  mobilePanelQuery.addEventListener('change', (event) => setPanelCollapsed(event.matches));
  $('mobile-panel-toggle').addEventListener('click', () => {
    setPanelCollapsed(!document.body.classList.contains('panel-collapsed'));
  });
  $('sidebar-toggle').addEventListener('click', () => {
    setPanelCollapsed(!document.body.classList.contains('panel-collapsed'));
  });
  $('refresh').addEventListener('click', async () => { await refreshData({ force: true }); if(activeView==='seasonal') await loadSeasonalData(true); });
  $('commodity-picker-toggle').addEventListener('click',()=>setCommodityPickerOpen($('commodity-picker-popover').hidden));
  $('commodity-search').addEventListener('input',()=>renderCommodityOptions($('commodity-search').value));
  $('commodity-search').addEventListener('keydown',(event)=>{
    const options=[...document.querySelectorAll('.commodity-option')];
    if(event.key==='Escape') setCommodityPickerOpen(false);
    else if(event.key==='Enter') { event.preventDefault(); const exact=commodities.find((item)=>item.name.toLowerCase()===$('commodity-search').value.trim().toLowerCase()); const first=exact||commodities.find((item)=>item.name.toLowerCase().includes($('commodity-search').value.trim().toLowerCase())); if(first) selectCommodity(first); }
    else if(event.key==='ArrowDown') { event.preventDefault(); options[0]?.focus(); }
  });
  $('commodity-picker-popover').addEventListener('click',(event)=>{ if(event.target.classList.contains('commodity-option')) return; });
  document.addEventListener('pointerdown',(event)=>{ if(!$('commodity-picker-popover').hidden&&!event.target.closest('.commodity-picker')&&!event.target.closest('#commodity-picker-popover')) setCommodityPickerOpen(false); });
  $('panel-content').addEventListener('scroll',()=>{if(!$('commodity-picker-popover').hidden)positionCommodityPopover();},{passive:true});
  window.addEventListener('resize',()=>{if(!$('commodity-picker-popover').hidden)positionCommodityPopover();});
  document.addEventListener('keydown',(event)=>{ if(event.key==='Escape'){ $('info-popover').hidden=true; closeDetails(); setCommodityPickerOpen(false); } });
  $('commodity').addEventListener('change', () => {
    selectedGapId = null; manualPair = null; snapshot = null; markets = []; selectedMarket = null;
    closeDetails();
    if (styleReady) { renderMapMarkers(markets); renderGapRoute(); }
    refreshData({ force: false });
  });
  $('state').addEventListener('change', () => { drawMarkets(); if(activeView==='seasonal') loadSeasonalData(); });
  $('market-search').addEventListener('input', drawMarkets);
  $('reset-map').addEventListener('click', () => { selectedGapId = null; map?.easeTo({ center: [80.5, 22.7], zoom: 4.35, duration: 600 }); closeDetails(); });
  $('signals-tab').addEventListener('click', () => setActiveView('signals'));
  $('gaps-tab').addEventListener('click', () => setActiveView('gaps'));
  $('manual-tab').addEventListener('click', () => setActiveView('manual'));
  $('season-tab').addEventListener('click', () => setActiveView('seasonal'));
  $('manual-origin-state').addEventListener('change', () => { populateManualControls(); renderManualComparison(); });
  $('manual-destination-state').addEventListener('change', () => { populateManualControls(); renderManualComparison(); });
  $('manual-compare').addEventListener('click', runManualComparison);
  $('transport-cost').addEventListener('input', () => { renderGapPairs(); renderManualComparison(); });
  $('gap-fit-map').addEventListener('click', () => {
    const pair = gapPairs.find((item) => item.id === selectedGapId);
    if (pair) return selectGap(pair.id);
    map?.easeTo({ center: [80.5, 22.7], zoom: 4.35, duration: 600 });
  });
  $('gap-radius').addEventListener('change', () => { selectedGapId = null; drawMarkets(); });
  $('sort-markets').addEventListener('click', () => {
    sortMode = (sortMode + 1) % 3;
    $('sort-markets').innerHTML = ['Largest price move <span>⌄</span>', 'Price low to high <span>⌄</span>', 'Price high to low <span>⌄</span>'][sortMode];
    drawMarkets();
  });
  for (const button of document.querySelectorAll('.signal-chip')) button.addEventListener('click', () => {
    signalFilter = button.dataset.signal;
    for (const item of document.querySelectorAll('.signal-chip')) item.classList.toggle('active', item === button);
    drawMarkets();
  });
  $('signal-info').addEventListener('click', () => { $('info-popover').hidden = false; });
  $('info-popover').querySelector('.popover-close').addEventListener('click', () => { $('info-popover').hidden = true; });
  document.addEventListener('keydown', (event) => { if (event.key === 'Escape') { $('info-popover').hidden = true; closeDetails(); } });
}

async function boot() {
  makeMap();
  wireControls();
  try {
    const [marketResponse, cropResponse] = await Promise.all([fetch('/data/markets.json'), fetch('/data/commodities.json')]);
    const [marketData, cropData] = await Promise.all([marketResponse.json(), cropResponse.json()]);
    directory = marketData.markets || [];
    commodities = cropData.commodities || [];
    populateFilters();
    const selectedId = Number($('commodity').value);
    const savedResponse = await fetch('/api/last-good?commodityId=' + selectedId);
    if (savedResponse.ok) {
      snapshot = await savedResponse.json();
      markets = aggregate(snapshot.rows || [], snapshot.trends || {}, snapshot.arrivals || [], snapshot.arrivalHistory || [], snapshot.latestDate || '');
      drawMarkets();
      $('top-status-text').textContent = 'Showing saved ' + snapshot.commodity.name + ' report · checking for a newer report';
      $('top-status-text').className = 'stale-text';
      $('feed-note').textContent = 'Saved report · ' + dateLabel(snapshot.latestDate) + ' · refreshing daily prices and arrivals…';
      if (snapshot.trendsPending) monitorTrendUpdate(selectedId, snapshot.startedAt);
    }
    await refreshData({ force: true });
  } catch (error) {
    $('top-status-text').textContent = 'Could not load the market directory';
    notify(error.message || 'Start this project using npm start.', 'error');
  }
}

boot();
