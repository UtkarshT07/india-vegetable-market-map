# HarvestLink

An interactive India map for exploring daily fruit and vegetable mandi prices and reported arrivals. Market pins use official AGMARKNET profile coordinates. Prices come from the Government of India Open Government Data feed generated through AGMARKNET; market-day arrivals and an arrival-weighted modal price come from AGMARKNET's market details dashboard.

## Open the dashboard

1. Install Node.js if it is not already available.
2. Double-click `Start.command`, or open Terminal in this folder and run:

   ```sh
   node server.mjs
   ```

3. Open [http://127.0.0.1:8787](http://127.0.0.1:8787). Keep the terminal window open while using the site.

## Host the app

### Vercel Hobby

Import the public GitHub repository into Vercel and keep the project root at the repository root. The checked-in `vercel.json` routes the site and API through a Node.js Function and bundles the `web/` assets with it. Choose the free Hobby plan; no build command is needed.

On Vercel, refreshed snapshots are written under the function's temporary `/tmp` directory. They can be reused by a warm function instance, but they are not durable across cold starts or separate instances. The dashboard fetches fresh AGMARKNET data on page load and when **Refresh data** is pressed, so if the official feed is unavailable after a cold start, there may be no saved fallback report. Durable snapshots would require a separate persistent store.


This app needs a Node web service for its `/api` refresh routes, so GitHub Pages by itself cannot host the working dashboard. The included `render.yaml` describes a Render web service that can deploy from the GitHub repository. In Render, create a new Blueprint from the repo or create a Web Service using `npm install --omit=dev` as the build command and `npm start` as the start command.

The free Render service can sleep after inactivity and its local filesystem is temporary. The app will fetch live data when it starts, but saved snapshots are lost when the service restarts or redeploys. To keep the per-crop fallback snapshots, attach a persistent disk mounted at `/var/data` and set `CACHE_DIR=/var/data/market-map`; Render persistent disks require a paid service.

The dashboard checks the official AGMARKNET market-detail report for the current India date and steps back up to 14 days to find the latest date with a reported price or arrival for the selected crop. Price and arrival values come from the same report; the displayed price is its weighted modal price converted from rupees per quintal to rupees per kilogram. This live report does not provide a min/max price range, so those fields remain unavailable rather than inferred. Use **Refresh data** to request the source again. The app saves a separate last successful snapshot for each crop in `.cache/snapshots/` and keeps `.cache/last-good.json` as the most recent snapshot. A refresh can only show data AGMARKNET has published.

## What the map means

- The displayed weighted modal price is converted from the source's rupees-per-quintal unit to rupees per kilogram by dividing by 100.
- A market pin's representative price is the unweighted median of that market's available variety/grade modal prices. Open a pin to see each reported variety and its exact converted modal price, plus the reported minimum and maximum range.
- Map circles are GeoJSON features rendered by MapLibre, so their positions use the same map projection as the tiles while zooming, panning, and resizing. Pin color shows the indicative market signal; the list and detail card show seven-day price direction separately.
- Arrival records show the official market-day quantity and its unit. An absent arrival row means **not reported**. It must not be interpreted as zero or as a shortage.
- The app keeps a rolling 14-calendar-day archive of AGMARKNET daily arrival reports for the selected produce. It compares each market's latest arrival and arrival-weighted modal price with that same market/crop's previous reports. A baseline needs at least four earlier report days spanning at least seven days; missing days are not filled with zero.
- **Surplus signal** requires arrivals at least 25% above the recent median and weighted modal price at least 5% below it. **Tight supply signal** requires arrivals at least 25% below the median and price at least 5% above it. **Demand pressure proxy** requires price at least 6% above the median while arrivals are no more than 15% below it. Larger conflicting movements are marked **mixed**; smaller changes are **balanced**. These are indicative short-term flags, not confirmed causes or measured volumes of excess demand.
- The directory is built from the full AGMARKNET market catalogue (not a hand-picked map subset). Daily OGD/AGMARKNET produce reports identify which markets currently have fruit or vegetable reports. Map markers require verified official market-profile coordinates; directory records without verified coordinates remain unmapped instead of being placed at guessed locations.
- Entries retain AGMARKNET market IDs, including separately listed yards and sub-yards. Reports are matched by state and market name, then district when names repeat; unresolved ambiguous rows are excluded and counted in the directory metadata.
- A GitHub Actions workflow refreshes the market catalogue and commodity list daily. It discovers reporting markets directly from AGMARKNET first and uses the OGD daily export as a fallback, then commits changed data so the connected Vercel deployment can publish it. OGD is generated through AGMARKNET, so it is not an independent confirmation. The updater leaves the last good directory untouched if both sources fail or the freshest report is more than 14 days old. Run it manually from the repository's Actions tab when needed.
- OGD's current mandi-price dataset is generated through AGMARKNET, so the two are treated as one underlying report stream, not independent confirmation. Arrivals are reported daily throughput and are not warehouse stock or buyer demand. eNAM and state-board reports are candidates for separate adapters; they must retain source/time/market identifiers and pass a market crosswalk before being combined, to avoid duplicates and false price gaps.
- The eNAM trading-details portal exposes market prices, arrivals, and traded quantities. A separate adapter can add traded quantity as stronger transaction evidence after its live feed and market crosswalk are validated. No inventory/stock feed is currently included.

## Cross-market gap candidates

The **Market gaps** tab pairs markets only when they report the same selected crop on the same latest report date. A source must have the surplus signal; a destination must have the demand-pressure proxy or tight-supply signal, a higher arrival-weighted modal price, and enough same-market history. The adjustable distance screen uses straight-line coordinates to avoid presenting distant price comparisons as nearby opportunities. Selecting a pair highlights its two markets and draws one temporary straight-line connector on the map.

Each pair shows two kinds of evidence: the current cross-market price edge, and the local arrival/price movements supporting the source and destination pressure labels. The price edge is a gross difference before freight, loading, market fees, spoilage or handling. It is not a profit estimate. Reported arrivals are the mandi's total inflow, not confirmed available stock that can be shipped. Demand is still a proxy because buyer transactions/traded quantities are not joined to this feed. A missing or non-comparable signal excludes the market from matching rather than producing a guessed connection.

## Supply and demand evidence standard

The short-term signal uses the closest consistently available public market feed in this app. A stronger assessment should add:

1. A longer seasonally comparable arrival baseline, with missing reports kept distinct from zero.
2. Crop-region production and harvest-season context. Annual district/state production is a prior, not proof that a mandi currently has a glut.
3. Dated, source-linked weather, transport, market closure or crop-event context. News can explain a signal but should not create it on its own.
4. Buyer-side sales, traded quantity, orders or stockout evidence for direct demand measurement.
5. Explicit coverage and freshness checks. Conflicting evidence is shown as mixed; inadequate history or missing reports remain insufficient.

The **Demand · proxy** category means prices are rising while market arrivals have not fallen materially. It is an indicative price-pressure pattern, not proof that buyers wanted or purchased more. The public [e-NAM trading details](https://enam.gov.in/web/trading-details) include commodity traded quantity for reporting mandis and would be a closer demand-side signal, but that feed is not connected here yet. The market indicators and gap candidates therefore remain proxies, not final supply/demand determinations.

The dashboard fetches the latest report-date arrival rows and weighted modal prices together, archives recent per-market arrival reports during refresh, and loads optional weekly price trends in the background. It keeps a separate saved snapshot for each produce item so a report for one crop is never shown as another crop. If the official feed cannot be reached and there is no saved report for the selected crop, the dashboard identifies the most recent saved crop and date instead of showing an empty map without context. It does not yet join seasonal production, harvest calendars, or verified news/weather context. Do not treat the short-term signal as a causal explanation or a complete national supply/demand measure.

## Sources

- [AGMARKNET](https://agmarknet.gov.in/) (live weighted modal price and arrival reporting)
- [Current daily mandi prices — Government of India OGD](https://data.gov.in/resource/current-daily-price-various-commodities-various-markets-mandi) (published source reference)
- [Variety-wise daily market prices — Government of India OGD](https://data.gov.in/resource/variety-wise-daily-market-prices-data-commodity)
- [AGMARKNET data-entry manual](https://agmarknet.gov.in/DailyDataEntry/UserManual.pdf) (market arrival quantities are recorded with prices; DMI reference units include tonnes and ₹/quintal)
- [e-NAM trading details](https://enam.gov.in/web/trading-details) (public trade table includes commodity arrivals and commodity traded quantities for participating mandis)
- [2025–26 third advance horticulture estimates — PIB](https://www.pib.gov.in/PressReleasePage.aspx?PRID=2337293&lang=2&reg=48) (national/state production context; not a daily mandi measure)
- Map tiles and labels by [OpenFreeMap](https://openfreemap.org/) and [OpenStreetMap contributors](https://www.openstreetmap.org/copyright); map rendering by [MapLibre GL JS](https://maplibre.org/).

The first-party map library and map tiles need an internet connection. The application server and saved last-good snapshot run locally on your computer.

## Refresh market locations

The checked-in `web/data/markets.json` directory was generated from current produce reports and AGMARKNET market profiles. To refresh that directory from official metadata, run:

```sh
node scripts/update-markets.mjs
```

The script keeps only market records with valid official profile coordinates.
