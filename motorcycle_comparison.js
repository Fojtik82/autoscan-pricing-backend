import { foldVariant } from './vehicle_variant.js';

export const MOTORCYCLE_COMPARISON_POLICY = 'motorcycle_make_model_year_v1';
export const MOTORCYCLE_TWO_EXACT_POLICY = 'motorcycle_two_exact_comparables_v1';

export function hondaCbr500RModel(brand, model) {
  return foldVariant(brand) === 'honda' && /^cbr500ra?$/.test(foldVariant(model).replace(/\s/g, ''))
    ? 'CBR500R' : '';
}

function hondaCbr500RText(value) {
  return foldVariant(value).replace(/\bcbr\s*500\s*r\s*a(?= |$)/g, 'cbr500r');
}

export function supportsTwoExactMotorcycleComparables(input) {
  const supported = input.supported_comparison_policies;
  return supportsMotorcycleComparison(input) && (supported === MOTORCYCLE_TWO_EXACT_POLICY
    || Array.isArray(supported) && supported.includes(MOTORCYCLE_TWO_EXACT_POLICY));
}

export function motorcycleModelNeedsDetail(brand, model) {
  return foldVariant(brand) === 'honda' && foldVariant(model).replace(/\s/g, '') === 'cbr';
}

export function motorcycleListingVin(row) {
  const vin = String(row.vin || '').replace(/\s/g, '').toUpperCase();
  return /^[A-HJ-NPR-Z0-9]{17}$/.test(vin) && !/^(.)\1{16}$/.test(vin) ? vin : '';
}

export function supportsMotorcycleComparison(input) {
  const supported = input.supported_comparison_policies;
  return input.comparison_policy === MOTORCYCLE_COMPARISON_POLICY
    || supported === MOTORCYCLE_COMPARISON_POLICY
    || Array.isArray(supported) && supported.includes(MOTORCYCLE_COMPARISON_POLICY);
}

// A caller-supplied type alone never turns a car into a motorcycle. Known car
// categories take precedence over a stale body or source tag on a record.
export function listingVehicleType(row) {
  const body = foldVariant(row.body);
  const description = foldVariant([row.model, row.title, row.body].join(' '));
  if (/^l7e\b/.test(body)) return 'other';
  if (/\b(?:ctyrkolk\w*|atv|utv|vodni skutr|snezn\w* skutr|snowmobile|jetski)\b/.test(description)) return 'other';
  let url;
  try { url = new URL(row.source_url); } catch { return 'unknown'; }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return 'unknown';
  const host = url.hostname.toLowerCase().replace(/^www\./, '');
  if (host === 'auto.bazos.cz' || host === 'sauto.cz' && /^\/(?:osobni|uzitkova)\//i.test(url.pathname)) return 'car';
  if (host === 'sauto.cz' && /^\/ctyrkolky\//i.test(url.pathname)) return 'other';
  if (host === 'sauto.cz' && /^\/motorky\/detail\//i.test(url.pathname)) return 'motorcycle';
  if (host === 'motorky.bazos.cz' && /^\/inzerat\/\d+\//i.test(url.pathname)) return 'motorcycle';
  if (host === 'motorkari.cz' && /^\/motobazar\/motorky\//i.test(url.pathname)) return 'motorcycle';
  if (host === 'motoinzerce.cz' && /^\/motorky\/[^/]+\/\d+-[^/]+\.html$/i.test(url.pathname)) return 'motorcycle';
  return /^(?:motorka|motocykl|motorcycle|skutr|moped|l[13]e(?: [a-z0-9 ]+)?)$/.test(body) ? 'motorcycle' : 'unknown';
}

export const isMotorcycleListing = row => listingVehicleType(row) === 'motorcycle';

// Motorcycle model codes are often split across fields: model="VT",
// motor="600 Shadow", or model="Shadow", title="Honda VT 600 C".
// Match separators consistently, while preserving numeric model boundaries.
export function matchesMotorcycleModel(requested, model, motor = '', title = '', brand = '') {
  const cbr500R = hondaCbr500RModel(brand, requested);
  let wanted = foldVariant(cbr500R || requested).replace(/\s/g, '');
  if (foldVariant(brand) === 'honda' && /^(?:vt600c?(?:shadow)?|shadow600)$/.test(wanted)) wanted = 'vt600';
  if (!wanted) return false;
  const observedModel = cbr500R ? hondaCbr500RText(model) : foldVariant(model);
  if (cbr500R) {
    const observedCbr = observedModel.match(/(?:^| )cbr\s*(\d+)\s*([a-z]+)?(?= |$)/);
    if (observedCbr && (observedCbr[1] !== '500' || observedCbr[2] && observedCbr[2] !== 'r')) return false;
  }
  // Compare the displacement in an observed model code, not decorations such
  // as "r.v. 2001" or "35 kW". A conflicting VT750 code still vetoes VT600.
  const requestedCode = wanted.match(/^([a-z]+)(\d+)/);
  const observedCode = observedModel.match(/(?:^| )([a-z]+)\s*(\d+)/);
  if (requestedCode && observedCode && requestedCode[1] === observedCode[1]
      && requestedCode[2] !== observedCode[2]) return false;
  const pattern = wanted.split('').join('\\s*');
  const end = /\d$/.test(wanted) ? '(?![0-9])' : '(?![a-z0-9])';
  const description = [model, motor, title].join(' ');
  return new RegExp('(?:^| )' + pattern + end).test(cbr500R ? hondaCbr500RText(description) : foldVariant(description));
}

export function motorcycleTypeRequested(input) {
  return ['motorcycle', 'motorka', 'motocykl'].includes(foldVariant(input.vehicle_type || input.vehicleType));
}
