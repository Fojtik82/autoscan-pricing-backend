import { foldVariant } from './vehicle_variant.js';
import { isGL450Request } from './estimate_matching.js';
import { mileageBandwidth } from './mileage_pricing.js';
import { parseSautoListingId } from './sauto_lifecycle.js';
import { parseBazosListing } from './bazos_lifecycle.js';
import { parseNicheListing } from './source_identity.js';

export const carEvidencePolicy = 'car_evidence_v1';

function listingKey(raw) {
  if (!raw) return '';
  const sauto = parseSautoListingId(raw);
  if (sauto) return 'sauto:' + sauto;
  const known = parseBazosListing(raw) || parseNicheListing(raw);
  if (known?.key) return known.key;
  try {
    const url = new URL(raw);
    url.hash = '';
    for (const key of [...url.searchParams.keys()]) {
      if (/^(utm_|fbclid|gclid)/i.test(key)) url.searchParams.delete(key);
    }
    return url.hostname.replace(/^www\./, '') + url.pathname.replace(/\/$/, '') + url.search;
  } catch { return raw; }
}

// Perform this before weighting, counting sources or computing any percentiles.
// Neither the VIN nor these internal keys are part of the API result.
export function uniqueOffers(rows) {
  const seen = new Set();
  return rows.sort((a,b) => Number(a._inactive) - Number(b._inactive)).filter(row => {
    const keys = [];
    const vin = String(row._vin ?? '').trim().toUpperCase();
    if (/^[A-HJ-NPR-Z0-9]{17}$/.test(vin) && new Set(vin).size > 3) keys.push('vin:' + vin);
    if (row.url) keys.push('url:' + listingKey(row.url));
    if (row.mileage > 0 && row.kw > 0) {
      keys.push(['spec', row.year, row.mileage, row.kw, row.powertrain, row.price_czk].join(':'));
    }
    const duplicate = keys.some(key => seen.has(key));
    for (const key of keys) seen.add(key);
    return !duplicate;
  });
}

export function smallSample(request, selected, partialSpecs) {
  if (selected.length < 1 || selected.length > 2 || partialSpecs?.partial_count ||
      !request.fuelNorm || request.fuelNorm === 'hybrid' || request.powertrainInferred) return null;
  const gl = isGL450Request(request.brand, request.model) && request.fuelNorm === 'benzin';
  if (!gl && !request.motor) return null;
  const exactModel = foldVariant(request.model).replaceAll(' ', '');
  const scenic = request.brandNorm === 'renault' && ['scenic','grandscenic'].includes(exactModel);
  for (const row of selected) {
    if (!gl && !scenic && foldVariant(row.model).replaceAll(' ', '') !== exactModel) return null;
    if (row.powertrain !== request.fuelNorm || !row.url || !/^https?:\/\//i.test(row.url)) return null;
    if (request.mileageKm && (!row.mileage ||
        Math.abs(row.mileage - request.mileageKm) > mileageBandwidth(request.mileageKm))) return null;
  }
  const prices = selected.map(row => row.price_czk);
  return {
    kind: prices.length === 1 ? 'listing' : 'range',
    low_czk: Math.min(...prices), high_czk: Math.max(...prices),
    years: selected.map(row => row.year),
  };
}
