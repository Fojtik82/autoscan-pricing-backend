import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { parseSkListing, SK_PASSENGER_SOURCES } from './sk_sources.js';
import { SK_PASSENGER_TYPE } from './market_routing.js';

const defaultCases = [
  { brand: 'Škoda', model: 'Octavia', year: 2020, fuel: 'diesel' },
  { brand: 'Volkswagen', model: 'Golf', year: 2020, fuel: 'diesel' },
  { brand: 'Volvo', model: 'XC90', year: 2021, fuel: 'diesel' },
];
const maxAgeMs = 48 * 60 * 60 * 1000;
const clockToleranceMs = 5 * 60 * 1000;
const sourceIds = SK_PASSENGER_SOURCES.map(({ id }) => id);
const positiveNumber = value => Number.isFinite(value) && value > 0;

async function verify() {
  const { values } = parseArgs({ options: {
    base: { type: 'string', default: 'https://carprice-pricing-sk.onrender.com' },
    cases: { type: 'string' },
    'require-source': { type: 'string', multiple: true },
    help: { type: 'boolean' },
  } });
  if (values.help) {
    console.log('node verify_sk_fresh_prices.mjs [--base URL] [--cases PATH] [--require-source ID ...]');
    console.log('Cases are a JSON array with brand, model, year, fuel and optional estimate filters.');
    console.log(`Fresh prices are required for all sources by default (${sourceIds.join(', ')}).`);
    return;
  }

  const requiredSources = values['require-source'] ?? sourceIds;
  assert(requiredSources.every(id => sourceIds.includes(id)), 'Unknown SK source');
  const cases = values.cases ? JSON.parse((await readFile(values.cases, 'utf8')).replace(/^\uFEFF/, '')) : defaultCases;
  assert(Array.isArray(cases) && cases.length > 0 && cases.every(input =>
    input && [input.brand, input.model, input.fuel].every(value => typeof value === 'string' && value.trim())
    && Number.isInteger(input.year)), 'Each case needs a brand, model, integer year and known fuel');

  async function getJson(path, options) {
    const response = await fetch(new URL(path, values.base), { ...options, signal: AbortSignal.timeout(90_000) });
    assert(response.ok, `${path} returned HTTP ${response.status}`);
    return response.json();
  }

  const failures = [];
  try {
    const status = await getJson('/market/status?market=SK');
    assert(status.ok && status.market === 'SK' && status.currency === 'EUR' && status.vehicle_scope === SK_PASSENGER_TYPE,
      'Expected a ready SK database scoped to passenger cars');
    const dateNow = Date.now();
    const publishedAt = Date.parse(status.import_status?.updated_at);
    assert(publishedAt >= dateNow - maxAgeMs && publishedAt <= dateNow + clockToleranceMs,
      'No SK import checkpoint published in the last 48 hours');
    const sources = status.import_status.sources;
    assert(Array.isArray(sources), 'Import checkpoint lacks per-source status');
    const byId = new Map(sources.map(source => [source.source, source]));
    for (const id of requiredSources) {
      const source = byId.get(id);
      const freshCount = source?.fresh_priced_records;
      const latest = Date.parse(source?.latest_price_observation_at);
      const fresh = Number.isInteger(freshCount) && freshCount > 0 &&
        latest >= dateNow - maxAgeMs && latest <= Math.min(dateNow, publishedAt) + clockToleranceMs;
      console.log(JSON.stringify({ source: id, fresh, fresh_count: freshCount ?? null,
        latest: source?.latest_price_observation_at ?? null, phase: source?.phase ?? null }));
      if (!fresh) failures.push(`${id} has no verified price observation within 48 hours`);
    }
  } catch (error) {
    failures.push(`Market status: ${error.message}`);
  }

  for (const input of cases) {
    const request = { ...input, market: 'SK' };
    const label = `${input.brand} ${input.model} ${input.year} (${input.fuel})`;
    try {
      const estimate = await getJson('/price/estimate', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(request),
      });
      assert(estimate.market === 'SK' && estimate.currency === 'EUR', 'Estimate market or currency is incorrect');
      assert(estimate.found && Number.isInteger(estimate.count) && estimate.count >= 3,
        `Estimate unavailable (${estimate.count ?? 0} offers, ${estimate.price_estimate_not_found_reason ?? 'no reason'})`);
      assert([estimate.low, estimate.price, estimate.high].every(positiveNumber) &&
        estimate.low <= estimate.price && estimate.price <= estimate.high, 'Estimate price range is invalid');

      const query = new URLSearchParams(Object.entries(request).filter(([, value]) => value != null));
      query.set('limit', '12');
      const comps = await getJson('/comps?' + query);
      assert(Array.isArray(comps) && comps.length >= 3, 'Fewer than three comparable offers returned');
      const identities = comps.map(offer => {
        assert(offer.market === 'SK' && offer.currency === 'EUR' && offer.vehicle_type === SK_PASSENGER_TYPE && positiveNumber(offer.price),
          'Comparable offer market, currency, vehicle type or price is incorrect');
        const listing = parseSkListing(offer.url);
        assert(listing && sourceIds.includes(listing.source), 'Comparable offer is not from an allowed Slovak passenger-car source');
        return listing;
      });
      assert(new Set(identities.map(({ key }) => key)).size === comps.length, 'Duplicate comparable listing');
      console.log(JSON.stringify({ vehicle: label, price: estimate.price, currency: 'EUR', count: estimate.count,
        source_counts: estimate.source_counts, preview_sources: [...new Set(identities.map(item => item.source))] }));
    } catch (error) {
      failures.push(`${label}: ${error.message}`);
    }
  }

  if (failures.length) {
    for (const failure of failures) console.error(failure);
    process.exitCode = 1;
  }
}

verify().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
