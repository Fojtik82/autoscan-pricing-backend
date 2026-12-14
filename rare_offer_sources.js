import fs from 'node:fs';
import { foldVariant, normalizePowertrain } from './vehicle_variant.js';

// This is a local, operator-curated manifest. A host entry is an explicit
// approval of that independent supplier, never discovered from an ad/URL.
// Do not accept client uploads or pass request parameters as the file path.
const MAX_BYTES = 1024 * 1024;
const MAX_OFFERS = 1000;
const MAX_AGE = 48 * 60 * 60 * 1000;
const excluded = /caroffice|carprice|fojtik|sauto|bazos|sportovnivozy|rajveteranu|motoinzerce/i;
const fields = ['url', 'active', 'checked_at', 'currency', 'brand', 'model', 'year',
  'mileage', 'fuel', 'motor', 'price', 'transmission', 'drive', 'kw', 'trim'];

function onlyKeys(object, allowed) {
  return object && typeof object === 'object' && !Array.isArray(object)
    && Object.keys(object).every(key => allowed.includes(key));
}

function validSource(source) {
  return onlyKeys(source, ['host', 'kind', 'offers'])
    && ['dealer', 'specialist'].includes(source.kind)
    && typeof source.host === 'string' && source.host.length <= 253
    && /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+cz$/.test(source.host)
    && !excluded.test(source.host) && Array.isArray(source.offers);
}

// Strict structured data only. Do not copy VINs, seller text, free-form titles,
// query strings, user credentials or tracking parameters into SQLite.
function identifying(value) {
  const compact = value.replace(/[ .()+_-]/g, '');
  return /[a-hj-npr-z0-9]{17}/i.test(value) || /^[a-hj-npr-z0-9]{13}\d{4}$/i.test(compact)
    || /\d{9}/.test(compact);
}

function label(value) {
  return typeof value === 'string' && value.length <= 60 && value.trim() === value
    && /^[\p{L}\d][\p{L}\d .,+()-]*$/u.test(value) && !identifying(value)
    && !/\b(?:www|kontakt|tel|telefon|vin|eur|usd|gbp|czk)\b/i.test(value)
    && !excluded.test(foldVariant(value));
}

function listingUrl(url, host) {
  const prefix = 'https://' + host;
  if (typeof url !== 'string' || url.length > 300 || !url.startsWith(prefix + '/')) return null;
  const path = url.slice(prefix.length).replace(/\/$/, '');
  if (!/^(?:\/[a-z0-9][a-z0-9_-]*)+(?:\.html?)?$/i.test(path)
      || !/\d/.test(path) || identifying(path) || excluded.test(path)) return null;
  return prefix + path;
}

function prepareOffer(offer, source, now) {
  if (!onlyKeys(offer, fields) || offer.active !== true || offer.currency !== 'CZK') return null;
  const { checked_at, brand, model, year, fuel, motor, price, mileage, transmission, drive, kw, trim = '' } = offer;
  if (typeof checked_at !== 'string') return null;
  const date = Date.parse(checked_at);
  if (!Number.isFinite(date) || date > now || date < now - MAX_AGE) return null;
  const iso = new Date(date).toISOString();
  if (checked_at !== iso && checked_at !== iso.replace('.000Z', 'Z')) return null;
  const source_url = listingUrl(offer.url, source.host);
  if (!source_url || ![brand, model, motor].every(label) || trim !== '' && !label(trim)
      || ![year, mileage, price, kw].every(Number.isSafeInteger)
      || year < 1886 || year > new Date(now).getUTCFullYear() + 1
      || mileage < 0 || mileage > 3000000 || price < 10000 || price > 20000000 || kw < 1 || kw > 3000
      || !['fwd', 'rwd', '4x4'].includes(drive)
      || !['manual', 'automat'].includes(transmission)
      || typeof fuel !== 'string' || !['benzin', 'nafta', 'diesel', 'mhev', 'hev', 'phev',
        'elektro', 'lpg', 'cng'].includes(foldVariant(fuel))) return null;

  const fuel_norm = normalizePowertrain({ fuel });
  const title = [brand, model, motor, trim].filter(Boolean).join(' ');
  if (!fuel_norm || normalizePowertrain({ fuel, title }) !== fuel_norm) return null;
  return {
    brand, model, year, mileage, fuel, motor, price, transmission, drive,
    source_url, source_db: 'rare_' + source.kind, title, trim_norm: foldVariant(trim), kw,
    transmission_norm: transmission, drive_norm: drive, brand_norm: foldVariant(brand),
    model_norm: foldVariant(model), motor_norm: foldVariant(motor), fuel_norm,
    is_active: 1, last_seen_at: checked_at, last_checked_at: checked_at, missing_checks: 0, vin: null,
  };
}

function readOffers(file) {
  if (!file || typeof file !== 'string' || /^[\\/]{2}/.test(file)) return [];
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.size > MAX_BYTES) return [];
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!onlyKeys(data, ['sources']) || !Array.isArray(data.sources)) return [];
  const rows = [];
  const urls = new Set();
  const fingerprints = new Set();
  const now = Date.now();
  let examined = 0;
  for (const source of data.sources) {
    if (!validSource(source)) continue;
    examined += source.offers.length;
    if (examined > MAX_OFFERS) return [];
    for (const offer of source.offers) {
      const row = prepareOffer(offer, source, now);
      if (!row || urls.has(row.source_url)) continue;
      const key = [row.brand_norm, row.model_norm, row.year, row.kw, row.fuel_norm,
        row.mileage, row.price].join('|');
      if (fingerprints.has(key)) continue;
      urls.add(row.source_url);
      fingerprints.add(key);
      rows.push(row);
    }
  }
  return rows;
}

// Only the estimate query may read these connection-local rows. Recheck
// last_checked_at in that query, since this connection can outlive the feed.
export function installRareOffers(db, file) {
  let rows;
  try {
    rows = readOffers(file);
  } catch {
    // Invalid/missing optional files must not prevent normal estimates.
    return false;
  }
  if (!rows.length) return false;
  db.transaction(() => {
    db.exec('CREATE TEMP TABLE IF NOT EXISTS carprice_rare_offers (' + Object.keys(rows[0]).join(',') + ')');
    db.exec('DELETE FROM temp.carprice_rare_offers');
    const placeholders = Object.keys(rows[0]).map(key => '@' + key).join(',');
    const insert = db.prepare('INSERT INTO temp.carprice_rare_offers VALUES (' + placeholders + ')');
    for (const row of rows) insert.run(row);
  })();
  return true;
}
