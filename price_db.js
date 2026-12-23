import path from "node:path";
import { normalizePowertrain, matchesEdition, matchesEngine } from "./vehicle_variant.js";
import { countMarketSources, marketSourceId } from "./source_identity.js";
import { estimateSpec, generationYears, isGL450Request, matchesGL450, matchesEstimateEngine,
  isCX7DieselRequest, cx7EngineEvidence } from './estimate_matching.js';
import { installRareOffers } from './rare_offer_sources.js';
import { uniqueOffers, smallSample, carEvidencePolicy } from './car_evidence.js';
import { ANNOTATED_SPECS_POLICY, assessSpec, unknownSpecs, summarizePartialSpecs } from "./comparison_policy.js";
import { parseMileage, mileageBandwidth, mileageWeight, weightedPercentile,
  effectiveComparables, MIN_EFFECTIVE_COMPARABLES, MILEAGE_PRICE_METHOD,
  MILEAGE_EXTRAPOLATION_METHOD, extrapolationBandwidth, extrapolationWeight,
  robustMileageSlope } from "./mileage_pricing.js";
import Database from "better-sqlite3";
import { MOTORCYCLE_COMPARISON_POLICY, isMotorcycleListing, listingVehicleType, matchesMotorcycleModel,
  motorcycleTypeRequested, supportsMotorcycleComparison, supportsTwoExactMotorcycleComparables,
  motorcycleModelNeedsDetail, motorcycleListingVin, hondaCbr500RModel } from './motorcycle_comparison.js';

// Select a rule once from the original client input. Retries may supply
// inferred fuel and must not enable engine inference on that basis.
const verifyCX7 = Symbol('verifyCX7');

function engineConfidence(vehicles) {
  const count = vehicles.filter(row => row._engineInferred).length;
  return count ? { engine_inferred_count: count, confidence: 'low' } : {};
}

const TABLE_CANDIDATES = [
  "vehicle_app",
  "vehicles_app",
  "vehicles_clean",
  "vehicles_ai",
  "vehicle",
  "vehicles",
];

function fold(value) {
  return String(value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function compact(value) {
  return fold(value).replace(/\s+/g, "");
}

function parseNumber(value) {
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }

  const text = String(value).replace(/\s+/g, "");
  const match = text.match(/\d+(?:[.,]\d+)?/);
  if (!match) {
    return null;
  }

  const numeric = Number(match[0].replace(",", "."));
  return Number.isFinite(numeric) ? numeric : null;
}

function parseMoney(value) {
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return value >= 10000 && value <= 20000000 ? Math.round(value) : null;
  }

  // SQLite TEXT can store an integer bound as REAL as "819000.0".
  // Preserve three-digit thousands groups such as "819.000".
  const text = String(value).trim();
  const digits = text.match(/^(\d+)\.0{1,2}$/)?.[1] ?? text.match(/\d+/g)?.join("");
  if (!digits) {
    return null;
  }

  const numeric = Number(digits);
  if (!Number.isFinite(numeric) || numeric < 10000 || numeric > 20000000) {
    return null;
  }
  return Math.round(numeric);
}

function parseYear(value) {
  const numeric = parseNumber(value);
  if (!numeric) {
    return null;
  }
  const year = Math.round(numeric);
  return year >= 1886 && year <= new Date().getUTCFullYear() + 1 ? year : null;
}

function percentile(values, p) {
  if (!values.length) {
    return null;
  }
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(
    sorted.length - 1,
    Math.max(0, Math.round((sorted.length - 1) * p)),
  );
  return sorted[index];
}

function roundPrice(value) {
  if (!Number.isFinite(value)) {
    return null;
  }
  return Math.round(value / 1000) * 1000;
}

function detectTable(db) {
  const existing = new Set(
    db.prepare("select name from sqlite_master where type = 'table'")
      .all()
      .map((row) => row.name),
  );
  return TABLE_CANDIDATES.find((table) => existing.has(table));
}

function rowToVehicle(row) {
  const price = parseMoney(row.price);
  const year = parseYear(row.year);
  const mileage = parseMileage(row.mileage);
  const kw = parseNumber(row.kw);

  return {
    source: row.source_db || "vehicles_ai",
    url: row.source_url || "",
    brand: row.brand || "",
    model: row.model || "",
    year,
    mileage: mileage ? Math.round(mileage) : null,
    fuel: row.fuel || "",
    powertrain: normalizePowertrain(row),
    trim: row.trim || row.trim_norm || "",
    motor: row.motor || "",
    transmission: row.transmission || "",
    drive: row.drive || "",
    kw: kw ? Math.round(kw) : null,
    price_czk: price,
    title: row.title || "",
    source_db: row.source_db || "",
    _active: row._active ?? row.is_active,
    _transmission_norm: row.transmission_norm || "",
    _drive_norm: row.drive_norm || "",
  };
}

// A marketplace detail URL is optional. Do not expose tracking parameters,
// unknown hosts or links to offers already marked as inactive.
function comparableUrl(raw) {
  try {
    const url = new URL(raw);
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.port) return null;
    url.search = '';
    url.hash = '';
    url.protocol = 'https:';
    const source = marketSourceId(url.href);
    if (source === 'other' && !(/^(?:www\.)?motorkari\.cz$/i.test(url.hostname)
        && /^\/motobazar\/motorky\/[a-z0-9-]+\/[a-z0-9-]+\/[a-z0-9-]+-[1-9]\d*\.html$/i.test(url.pathname))) return null;
    if (source === 'sauto' && !/\/\d+\/?$/.test(url.pathname)) return null;
    return url.href;
  } catch { return null; }
}

// Project the very same rows that supplied the prices, before any browsing
// filters or source balancing. Never copy a full DB row, VIN or ad copy.
function comparableDetails(input, vehicles, motorcycle = false) {
  if (input.include_comparables !== true) return {};
  return { comparables: vehicles.map(vehicle => {
    const active = vehicle._active == null ? null : Number(vehicle._active) !== 0;
    return {
      source: marketSourceId(vehicle.url, vehicle.source_db),
      url: active === false ? null : comparableUrl(vehicle.url),
      active,
      brand: vehicle.brand, model: vehicle.model, year: vehicle.year,
      mileage: vehicle.mileage, fuel: vehicle.fuel, motor: vehicle.motor,
      kw: vehicle.kw, transmission: vehicle.transmission, drive: vehicle.drive,
      price_czk: vehicle.price_czk,
      ...(motorcycle ? { vehicle_type: 'motorcycle' } : {}),
    };
  }) };
}

function scoreVehicle(vehicle, request) {
  let score = 0;

  if (request.year && vehicle.year) {
    score += Math.abs(vehicle.year - request.year) * 12;
  }
  if (request.mileageKm) {
    score += vehicle.mileage > 0
      ? Math.abs(vehicle.mileage - request.mileageKm) / mileageBandwidth(request.mileageKm) * 12
      : 1000000;
  }
  if (request.kw && vehicle.kw) {
    score += Math.abs(vehicle.kw - request.kw) * 0.7;
  }
  if (request.fuelNorm && vehicle.powertrain !== request.fuelNorm) {
    score += 35;
  }
  if (request.transmissionNorm && fold(vehicle.transmission) !== request.transmissionNorm) {
    score += 20;
  }
  if (request.driveNorm && fold(vehicle.drive) !== request.driveNorm) {
    score += 16;
  }

  const text = compact(
    `${vehicle.brand} ${vehicle.model} ${vehicle.motor} ${vehicle.title}`,
  );
  if (request.modelCompact && !text.includes(request.modelCompact)) {
    score += 25;
  }

  return score;
}

function renaultScenicAlias(model) {
  switch (compact(model)) {
    case "scenic":
    case "meganescenic":
      return "Scenic";
    case "grandscenic":
    case "meganegrandscenic":
    case "grandmeganescenic":
      return "Grand Scenic";
    default:
      return "";
  }
}

function renaultScenicListing(model, title) {
  const variant = renaultScenicAlias(model);
  if (variant === "Grand Scenic") return variant;
  if (!variant && !["", "megane"].includes(fold(model))) return "";

  // Some sources file a Scenic under Megane or omit Grand from the model field.
  const heading = fold(title);
  if (/\b(?:grand ?(?:megane ?)?scenic|scenic grand)\b/.test(heading)) return "Grand Scenic";
  if (variant || /\b(?:megane ?)?scenic\b/.test(heading)) return "Scenic";
  return "";
}

function normalizeModelInput(brand, model) {
  const brandNorm = fold(brand);
  const modelNorm = fold(model);
  const cbr500R = hondaCbr500RModel(brand, model);
  if (cbr500R) return cbr500R;
  if (brandNorm === "renault") return renaultScenicAlias(model) || model;
  if (["mercedes benz", "mercedes"].includes(brandNorm)) {
    const match = modelNorm.match(/^(gle|glc|gls|cla|cls|gla|glb)\b/);
    if (match) return match[1].toUpperCase();
  }
  if (brandNorm === "ford") {
    const match = modelNorm.match(/^f\s*(\d{3})\b/);
    if (match) return `F-${match[1]}`;
  }
  if (brandNorm === "saab") {
    const match = modelNorm.match(/^9\s*([357])\b/);
    if (match) return `9-${match[1]}`;
  }
  return model;
}

function normalizeRequest(input = {}) {
  const brand = input.brand || input.make || "";
  const model = normalizeModelInput(brand, input.model || "");
  const modelDetail = input.modelDetail || input.equipment || input.trim || "";
  const rawMileage = input.mileageKm ?? input.mileage ?? input.odometerKm;
  const mileageKm = parseMileage(rawMileage);

  return {
    brand,
    model,
    modelDetail,
    motor: input.motor || input.engine || "",
    brandNorm: fold(brand),
    modelNorm: fold(model),
    modelCompact: compact(model),
    detailNorm: fold(modelDetail),
    detailCompact: compact(modelDetail),
    year: parseYear(input.year),
    exactYear: input.exact_year === true || input.exact_year === 'true',
    mileageKm: mileageKm ? Math.round(mileageKm) : null,
    invalidMileage: rawMileage != null && String(rawMileage).trim() !== '' && mileageKm === null,
    fuelNorm: normalizePowertrain({ ...input, motor: input.motor || input.engine, title: modelDetail }),
    fuelSpecified: Boolean(input.fuel || input.powertrain),
    transmissionNorm: fold(input.transmission),
    driveNorm: fold(input.drive),
    kw: parseNumber(input.kw || input.powerKw || input.power),
    comparisonPolicy: input.comparison_policy === ANNOTATED_SPECS_POLICY ? ANNOTATED_SPECS_POLICY : '',
  };
}

function buildWhere(request, attempt, supportsActiveFlag = false, supportsFreshness = false,
  includeInactive = false) {
  const where = [
    "price IS NOT NULL",
    "TRIM(price) <> ''",
    `(source_db IS NULL OR lower(source_db) NOT IN (
      'caroffice-dealer-inzerat',
      'caroffice-dealer-prodano',
      'caroffice-anonymized-purchase'
    ))`,
  ];
  const params = {};
  const niche = "(lower(coalesce(source_db,'')) LIKE '%sportovnivozy%'"
    + " OR lower(coalesce(source_db,'')) LIKE '%rajveteranu%'"
    + " OR lower(coalesce(source_db,'')) LIKE '%motoinzerce%'"
    + " OR lower(coalesce(source_url,'')) LIKE '%sportovnivozy.cz/%'"
    + " OR lower(coalesce(source_url,'')) LIKE '%rajveteranu.cz/%'"
    + " OR lower(coalesce(source_url,'')) LIKE '%motoinzerce.cz/%')";
  where.push(supportsFreshness
    ? "(NOT " + niche + " OR (is_active=1 AND missing_checks=0"
      + " AND last_seen_at=last_checked_at"
      + " AND julianday(last_checked_at) BETWEEN julianday('now','-48 hours') AND julianday('now','+5 minutes')))"
    : "NOT " + niche);

  if (supportsActiveFlag && !includeInactive) {
    where.push("COALESCE(CAST(is_active AS INTEGER), 1) <> 0");
  }

  const gl450 = request.forEstimate && request.fuelNorm === 'benzin'
    && isGL450Request(request.brand, request.model);
  if (gl450) {
    const aliases = "('mercedes', 'mercedes benz', 'mercedes-benz', 'mercedesbenz')";
    where.push(`(brand_norm IN ${aliases} OR lower(brand) IN ${aliases})`);
  } else if (request.brandNorm) {
    where.push("(brand_norm = @brandNorm OR lower(brand) = @brandNorm)");
    params.brandNorm = request.brandNorm;
  }

  const scenicVariant = request.brandNorm === "renault" && renaultScenicAlias(request.model);
  if (gl450) {
    where.push("carprice_gl450(COALESCE(NULLIF(TRIM(model), ''), model_norm), motor, title) = 1");
  } else if (scenicVariant) {
    where.push("carprice_scenic_model(COALESCE(NULLIF(TRIM(model_norm), ''), model), title) = @scenicVariant");
    params.scenicVariant = scenicVariant;
  } else if (hondaCbr500RModel(request.brand, request.model)) {
    // The registration name CBR500RA is the narrow Honda CBR500R alias.
    // Apply it to legacy searches too, retaining every technical constraint.
    where.push("carprice_motorcycle_model('CBR500R', COALESCE(NULLIF(TRIM(model), ''), model_norm), motor, title, 'Honda') = 1");
  } else if (request.modelNorm) {
    where.push(`(
      model_norm LIKE @modelLike
      OR replace(model_norm, ' ', '') LIKE @modelCompactLike
      OR motor_norm LIKE @modelLike
      OR trim_norm LIKE @modelLike
      OR lower(title) LIKE @modelLike
      OR lower(title) LIKE @modelCompactLike
    )`);
    params.modelLike = `%${request.modelNorm.replace(/\s+/g, "%")}%`;
    params.modelCompactLike = `%${request.modelCompact}%`;
  }

  if (request.detailNorm) {
    where.push("carprice_edition(@detail, COALESCE(trim_norm,'') || ' ' || COALESCE(motor,'') || ' ' || COALESCE(model,'') || ' ' || COALESCE(title,'')) = 1");
    params.detail = request.modelDetail;
  }

  if (request.year && attempt.yearWindow !== null) {
    where.push("CAST(year AS INTEGER) BETWEEN @yearFrom AND @yearTo");
    params.yearFrom = request.year - attempt.yearWindow;
    params.yearTo = request.year + attempt.yearWindow;
    if (request.generation) {
      params.yearFrom = Math.max(params.yearFrom, request.generation[0]);
      params.yearTo = Math.min(params.yearTo, request.generation[1]);
    }
  }

  if (request.fuelSpecified && (!request.fuelNorm || request.fuelNorm === 'hybrid')) {
    where.push("0"); // A generic hybrid label cannot identify PHEV, HEV or MHEV.
  } else if (request.fuelNorm) {
    where.push("carprice_powertrain(COALESCE(NULLIF(fuel,''),fuel_norm),motor,model,title) = @powertrain");
    params.powertrain = request.fuelNorm;
  }
  // Some lookups supply the GL designation in the engine field. The model
  // predicate above already verifies it, including ads written as GL450.
  // A variant rule validates structured displacement and text together
  // on the candidate rows instead of using the text-only predicate.
  if (request.motor && !request.verifyCX7 && !(gl450 && /^450(?: ?4 ?matic)?$/.test(fold(request.motor)))) {
    const engineFn = request.forEstimate ? 'carprice_estimate_engine' : 'carprice_engine';
    where.push(`${engineFn}(@motor, COALESCE(motor,'') || ' ' || COALESCE(title,'')) = 1`);
    params.motor = request.motor;
  }

  if (request.transmissionNorm) {
    if (request.comparisonPolicy) {
      where.push("carprice_partial_spec('transmission', @transmission, transmission, transmission_norm, title) = 1");
      params.transmission = request.transmissionNorm;
    } else if (request.forEstimate) {
      where.push("carprice_estimate_spec('transmission', @transmission, transmission, transmission_norm, title) = 1");
      params.transmission = request.transmissionNorm;
    } else {
      where.push("(transmission_norm LIKE @transmissionLike OR lower(transmission) LIKE @transmissionLike)");
      params.transmissionLike = `%${request.transmissionNorm}%`;
    }
  }

  if (request.driveNorm) {
    if (request.comparisonPolicy) {
      where.push("carprice_partial_spec('drive', @drive, drive, drive_norm, title) = 1");
      params.drive = request.driveNorm;
    } else if (request.forEstimate) {
      where.push("carprice_estimate_spec('drive', @drive, drive, drive_norm, title) = 1");
      params.drive = request.driveNorm;
    } else {
      where.push("(drive_norm LIKE @driveLike OR lower(drive) LIKE @driveLike)");
      params.driveLike = `%${request.driveNorm}%`;
    }
  }

  if (request.kw) {
    where.push("CAST(kw AS INTEGER) BETWEEN @kwFrom AND @kwTo");
    params.kwFrom = Math.max(1, Math.round(request.kw - 18));
    params.kwTo = Math.round(request.kw + 18);
  }

  return { where: where.join(" AND "), params };
}

// Some portals omit fuel on otherwise well-described ads.  Treat it as an
// inferred constraint only if it is supported by at least two listings and
// every listing that does name a powertrain agrees.  This never guesses
// between petrol, diesel or hybrid variants.
function consensusPowertrain(vehicles) {
  const counts = new Map();
  for (const vehicle of vehicles) {
    const powertrain = vehicle.powertrain;
    if (!powertrain || powertrain === 'hybrid') continue;
    counts.set(powertrain, (counts.get(powertrain) || 0) + 1);
  }
  if (counts.size !== 1) return null;
  const [powertrain, count] = counts.entries().next().value;
  return count >= 2 ? powertrain : null;
}

// Both branches of the brand OR need an index; otherwise SQLite scans the
// whole listings table and repeatedly evaluates expensive variant functions.
export function ensurePriceLookupIndexes(db) {
  const table = detectTable(db);
  if (!table) return;
  const name = JSON.stringify(table);
  db.exec(`CREATE INDEX IF NOT EXISTS carprice_brand_year ON ${name}(brand_norm, CAST(year AS INTEGER));
    CREATE INDEX IF NOT EXISTS carprice_raw_brand_year ON ${name}(lower(brand), CAST(year AS INTEGER));`);
}

export function initVehicleDb(dbPath, { rareOffersFile = process.env.CARPRICE_RARE_OFFERS_FILE } = {}) {
  const resolvedPath = path.resolve(dbPath);
  const db = new Database(resolvedPath, { readonly: true, fileMustExist: true });
  const rareOffers = installRareOffers(db, rareOffersFile);
  db.function('carprice_gl450', { deterministic: true }, (model, motor, title) =>
    Number(matchesGL450(model, motor, title)));
  db.function('carprice_cx7_engine', { deterministic: true },
    (brand, model, year, kw, fuel, motor, title, engine_ccm, engine_l) =>
      cx7EngineEvidence({ brand, model, year, kw, fuel, motor, title, engine_ccm, engine_l }));
  db.function('carprice_estimate_engine', { deterministic: true }, (requested, text) =>
    Number(matchesEstimateEngine(requested, text)));
  db.function('carprice_estimate_spec', { deterministic: true }, (kind, requested, raw, normalized, title) =>
    Number(estimateSpec(kind, requested, raw, normalized, title)));
  db.function('carprice_scenic_model', { deterministic: true }, renaultScenicListing);
  db.function('carprice_powertrain', { deterministic: true }, (fuel, motor, model, title) =>
    normalizePowertrain({ fuel, motor, model, title }));
  db.function('carprice_edition', { deterministic: true }, (requested, text) => Number(matchesEdition(requested, text)));
  db.function('carprice_engine', { deterministic: true }, (requested, text) => Number(matchesEngine(requested, text)));
  db.function('carprice_partial_spec', { deterministic: true }, (kind, requested, raw, normalized, title) =>
    Number(assessSpec(kind, requested, raw, normalized, title).include));
  db.function('carprice_mileage', { deterministic: true }, parseMileage);
  const table = detectTable(db);

  if (!table) {
    throw new Error(`V databazi ${resolvedPath} nebyla nalezena tabulka s vozidly.`);
  }
  const columns = new Set(
    db.prepare(`PRAGMA table_info(${JSON.stringify(table)})`).all().map((row) => row.name),
  );
  const supportsActiveFlag = columns.has("is_active");
  const supportsFreshness = ["is_active", "last_seen_at", "last_checked_at", "missing_checks"]
    .every((column) => columns.has(column));
  db.function('carprice_motorcycle_model', { deterministic: true }, (requested, model, motor, title, brand) =>
    Number(matchesMotorcycleModel(requested, model, motor, title, brand)));
  db.function('carprice_motorcycle_type', { deterministic: true }, (source_url, body, model, title) =>
    Number(isMotorcycleListing({ source_url, body, model, title })));
  const motorcyclePresence = new Map();
  let motorcycleDataVersion = db.pragma('data_version', { simple: true });

  function motorcycleCandidates(input, { includeInactive = false, trend = false } = {}) {
    if (!supportsMotorcycleComparison(input)) return null;
    const request = normalizeRequest(input);
    if (!request.brandNorm || !request.modelNorm || !request.year) return null;
    // Keep source eligibility/freshness and brand/year filtering in SQL. Only
    // that small cohort needs model/category classification in JavaScript.
    const identity = { ...request, modelNorm: '', detailNorm: '', fuelNorm: '', fuelSpecified: false,
      motor: '', transmissionNorm: '', driveNorm: '', kw: null };
    const detectionWindow = trend && !request.exactYear ? 8 : 2;
    const { where, params } = buildWhere(identity, { yearWindow: detectionWindow },
      supportsActiveFlag, supportsFreshness, true);
    const dataVersion = db.pragma('data_version', { simple: true });
    if (dataVersion !== motorcycleDataVersion) { motorcyclePresence.clear(); motorcycleDataVersion = dataVersion; }
    const cacheKey = JSON.stringify([request.brandNorm, request.modelNorm, request.year, detectionWindow]);
    if (!motorcyclePresence.has(cacheKey)) {
      const body = columns.has('body') ? "COALESCE(body,'')" : "''";
      const present = db.prepare(`SELECT 1 FROM ${JSON.stringify(table)} WHERE ${where}
        AND (lower(source_url) LIKE '%sauto.cz/motorky/detail/%'
          OR lower(source_url) LIKE '%motorky.bazos.cz/inzerat/%'
          OR lower(source_url) LIKE '%motorkari.cz/motobazar/motorky/%'
          OR lower(source_url) LIKE '%motoinzerce.cz/motorky/%'
          OR lower(${body}) IN ('motorka','motocykl','motorcycle','skutr','moped')
          OR lower(${body}) LIKE 'l1e%' OR lower(${body}) LIKE 'l3e%')
        AND carprice_motorcycle_model(@motoModel, model, motor, title, @motoBrand)=1
        AND carprice_motorcycle_type(source_url, ${body}, model, title)=1 LIMIT 1`)
        .get({ ...params, motoModel: request.model, motoBrand: request.brand });
      if (motorcyclePresence.size >= 256) motorcyclePresence.delete(motorcyclePresence.keys().next().value);
      motorcyclePresence.set(cacheKey, Boolean(present));
    }
    if (!motorcyclePresence.get(cacheKey)) return null;
    const rows = db.prepare(`SELECT * FROM ${JSON.stringify(table)} WHERE ${where}`).all(params)
      .filter(row => matchesMotorcycleModel(request.model, row.model, row.motor, row.title, request.brand));
    const motorcycles = rows.filter(isMotorcycleListing);
    if (!motorcycles.length || !motorcycleTypeRequested(input) && rows.some(row => ['car', 'unknown'].includes(listingVehicleType(row)))) return null;
    const windows = request.exactYear ? [0] : trend ? [8] : [1, 2];
    if (motorcycleModelNeedsDetail(request.brand, request.model)) {
      return { request, vehicles: [], yearWindow: windows[windows.length - 1], modelUnconfirmed: true };
    }
    let vehicles = [];
    let yearWindow = windows[windows.length - 1];
    for (const window of windows) {
      const seen = new Set();
      const seenVins = new Set();
      vehicles = motorcycles.filter(row => (includeInactive || !supportsActiveFlag || row.is_active == null || Number(row.is_active) !== 0)
          && Math.abs(parseYear(row.year) - request.year) <= window)
        .sort((a, b) => Number(b.is_active ?? 1) - Number(a.is_active ?? 1)
          || String(b.last_checked_at || '').localeCompare(String(a.last_checked_at || ''))
          || String(a.source_url).localeCompare(String(b.source_url)))
        .filter(row => {
          if (!parseMoney(row.price) || !parseYear(row.year)) return false;
          const url = new URL(row.source_url); url.search = ''; url.hash = '';
          url.protocol = 'https:'; url.hostname = url.hostname.replace(/^www\./, '');
          const key = url.href;
          const vin = motorcycleListingVin(row);
          if (seen.has(key) || vin && seenVins.has(vin)) return false;
          seen.add(key); if (vin) seenVins.add(vin); return true;
        }).map(rowToVehicle);
      yearWindow = window;
      if (vehicles.length >= 20) break;
    }
    vehicles.sort((a, b) => Math.abs(a.year - request.year) - Math.abs(b.year - request.year)
      || a.url.localeCompare(b.url));
    return { request, vehicles, yearWindow };
  }

  function motorcycleEstimate(input, cohort, historical = false) {
    const { request, yearWindow } = cohort;
    const selected = cohort.vehicles.slice(0, 120);
    const prices = selected.map(vehicle => vehicle.price_czk);
    const minimumComparables = request.exactYear && yearWindow === 0 && supportsTwoExactMotorcycleComparables(input) ? 2 : 3;
    const found = !cohort.modelUnconfirmed && prices.length >= minimumComparables;
    const lowSample = found && prices.length === 2;
    const sortedPrices = [...prices].sort((a, b) => a - b);
    const midpoint = Math.floor(sortedPrices.length / 2);
    const median = sortedPrices.length % 2 ? sortedPrices[midpoint]
      : (sortedPrices[midpoint - 1] + sortedPrices[midpoint]) / 2;
    return {
      found, count: prices.length, source_counts: countMarketSources(selected),
      ...comparableDetails(input, selected, true),
      vehicle_type: 'motorcycle', comparison_policy: MOTORCYCLE_COMPARISON_POLICY,
      matching: {
        schema_version: 1, vehicle_type: 'motorcycle', comparison_policy: MOTORCYCLE_COMPARISON_POLICY,
        brand_applied: true, model_applied: !cohort.modelUnconfirmed, year_applied: true, year: request.year,
        powertrain: null, powertrain_inferred: false, powertrain_applied: false,
        engine: null, engine_applied: false, trim: null, trim_applied: false,
        power_applied: false, transmission_applied: false, drive_applied: false,
        mileage_applied: false, mileage_km: null, year_window: yearWindow,
        minimum_comparables: minimumComparables, historical_fallback: historical, price_method: 'median',
        ...(lowSample ? { confidence: 'low', low_sample: true }
          : historical ? { confidence: 'historical' } : {}),
      },
      ...(!found ? { price_estimate_not_found_reason: cohort.modelUnconfirmed ? 'missing_input'
        : 'insufficient_comparable_vehicles', ...(cohort.modelUnconfirmed ? { invalid_fields: ['model'] } : {}) } : {}),
      price_czk: found ? roundPrice(median) : null,
      low_czk: found ? roundPrice(percentile(prices, 0.15)) : null,
      high_czk: found ? roundPrice(percentile(prices, 0.85)) : null,
      source: historical ? 'backend_db_historical_fallback' : 'backend_db', table,
      used_filters: { yearWindow, useFuel: false, useKw: false, useTransmission: false,
        useDrive: false, useDetail: false, useMileage: false, useEngine: false },
      request: { brand: request.brand, model: request.model, year: request.year },
    };
  }

  function fetchCandidates(input, limit = 5000, forEstimate = false,
    mileageDistanceMultiplier = 3, includeInactive = false, policy = null) {
    const request = normalizeRequest(input);
    request.forEstimate = forEstimate;
    request.verifyCX7 = forEstimate && input[verifyCX7];
    const deduplicate = policy || request.verifyCX7;
    request.generation = policy?.generation;
    const attempts = request.exactYear && request.year ? [
      { yearWindow: policy?.window ?? 0, useFuel: true, useKw: true, useTransmission: true, useDrive: true, useDetail: true },
    ] : [
      { yearWindow: 1, useFuel: true, useKw: true, useTransmission: true, useDrive: true, useDetail: true },
      { yearWindow: 2, useFuel: true, useKw: true, useTransmission: true, useDrive: true, useDetail: true },
    ];

    let bestRows = [];
    let usedAttempt = attempts[attempts.length - 1];

    if (request.invalidMileage) return { request, vehicles: [], usedAttempt, table };

    for (const attempt of attempts) {
      // For rare cars, one small cohort covers exact year, neighbouring
      // years, active/history passes and the wider mileage retry. This cache
      // belongs to a single estimate with a fixed engine and powertrain.
      const cohort = policy?.cohort;
      const { where, params } = buildWhere(
        request, cohort ? { ...attempt, yearWindow: 2 } : attempt,
        supportsActiveFlag, supportsFreshness, cohort ? true : includeInactive,
      );
      // Filter before LIMIT and before deciding whether to widen the year
      // window. Unknown mileage cannot crowd out usable price evidence.
      let mileageWhere = '';
      let mileageOrder = '';
      if (request.mileageKm) {
        params.targetMileage = request.mileageKm;
        mileageOrder = `ORDER BY CASE WHEN carprice_mileage(mileage) > 0 THEN 0 ELSE 1 END,
          ABS(carprice_mileage(mileage) - @targetMileage), source_url`;
        if (forEstimate) {
          params.maxMileageDistance = mileageBandwidth(request.mileageKm) *
            (cohort ? 6 : mileageDistanceMultiplier);
          mileageWhere = `AND carprice_mileage(mileage) > 0
            AND ABS(carprice_mileage(mileage) - @targetMileage) <= @maxMileageDistance`;
        }
      }
      const readRows = (source, extraWhere = '') => {
        if (cohort?.has(source)) return cohort.get(source);
        // Include the variant check in WHERE before LIMIT. Not every
        // source has separate fields for displacement.
        const column = name => source === JSON.stringify(table) && columns.has(name) ? name : 'NULL';
        const cx7Check = request.verifyCX7 && `carprice_cx7_engine(brand, model, year, kw,
          fuel, motor, title, ${column('engine_ccm')}, ${column('engine_l')})`;
        const rows = db.prepare(`
          SELECT brand, model, year, mileage, fuel, motor, price, transmission, drive,
            ${cx7Check ? cx7Check + ' AS _cx7Evidence,' : ''}
            source_url, source_db, title, trim_norm AS trim, kw, transmission_norm, drive_norm
            ${deduplicate && columns.has('vin') ? ', vin AS _vin' : ''}
            ${(deduplicate || input.include_comparables === true) && supportsActiveFlag ? ', is_active AS _active' : ''}
          FROM ${source}
          WHERE ${where}
          ${cx7Check ? 'AND _cx7Evidence IS NOT NULL' : ''}
          ${extraWhere}
          ${mileageWhere}
          ${mileageOrder}
          LIMIT @limit
          `).all({ ...params, limit });
        cohort?.set(source, rows);
        return rows;
      };
      const primary = readRows(JSON.stringify(table));
      if (cohort && primary.length === limit) {
        // Avoid losing same-year cars to SQL LIMIT on a broad sample.
        return fetchCandidates(input, limit, forEstimate, mileageDistanceMultiplier,
          includeInactive, { ...policy, cohort: null });
      }
      const rows = policy?.supplement ? primary.concat(readRows('temp.carprice_rare_offers',
        "AND julianday(last_checked_at) BETWEEN julianday('now','-48 hours') AND julianday('now')")) : primary;

      const valid = rows.map(row => {
        const vehicle = rowToVehicle(row);
        if (row._cx7Evidence === 'inferred') vehicle._engineInferred = true;
        if (deduplicate) {
          vehicle._vin = row._vin;
          vehicle._inactive = String(row._active) === '0';
        }
        return vehicle;
      }).filter(row => {
        if (!row.price_czk || !row.year) return false;
        if (!cohort) return true;
        return (includeInactive || !row._inactive) &&
          Math.abs(row.year - request.year) <= attempt.yearWindow &&
          (!request.mileageKm || Math.abs(row.mileage - request.mileageKm) <=
            mileageBandwidth(request.mileageKm) * mileageDistanceMultiplier);
      });
      let mapped;
      if (request.verifyCX7) {
        const direct = uniqueOffers(valid.filter(row => !row._engineInferred));
        // Never displace a sufficient direct sample or use inferred rows
        // as one- or two-offer evidence when an estimate is unavailable.
        const combined = direct.length < 3 ? uniqueOffers(valid) : direct;
        mapped = combined.length >= 3 ? combined : direct;
      } else {
        mapped = policy ? uniqueOffers(valid) : valid;
      }

      if (mapped.length > bestRows.length) {
        bestRows = mapped;
        usedAttempt = attempt;
      }

      if (mapped.length >= 20) {
        bestRows = mapped;
        usedAttempt = attempt;
        break;
      }
    }

    bestRows.sort((a, b) => scoreVehicle(a, request) - scoreVehicle(b, request));
    return { request, vehicles: bestRows, usedAttempt, table };
  }

  function estimateFromListings(input, { includeInactive = false, policy = null } = {}) {
    let queryInput = input;
    let { request, vehicles, usedAttempt } = fetchCandidates(queryInput, 5000, true, 3, includeInactive, policy);
    // A missing user-supplied powertrain remains a blocker unless the initial
    // set provides unambiguous evidence.  Re-run with the inferred constraint
    // so all subsequent mileage fallbacks remain variant-safe.
    if (!request.fuelNorm && !request.fuelSpecified) {
      const inferredPowertrain = consensusPowertrain(vehicles.slice(0, 120));
      if (inferredPowertrain) {
        // `normalizePowertrain` accepts user-facing fuel labels; pass the
        // canonical value there as well so the SQL constraint is applied.
        queryInput = { ...input, fuel: inferredPowertrain, powertrain: inferredPowertrain };
        ({ request, vehicles, usedAttempt } = fetchCandidates(queryInput, 5000, true, 3, includeInactive, policy));
        request.powertrainInferred = true;
      }
    }
    if (policy?.inferredFuel) request.powertrainInferred = true;
    const selected = vehicles.slice(0, 120);
    const prices = selected.map(vehicle => vehicle.price_czk).filter(Boolean);
    const weighted = request.mileageKm ? selected.map(vehicle => ({
      value: vehicle.price_czk, weight: mileageWeight(vehicle.mileage, request.mileageKm),
    })) : null;
    const effectiveCount = weighted ? effectiveComparables(weighted) : prices.length;
    const insufficientMileageSupport = weighted && effectiveCount < MIN_EFFECTIVE_COMPARABLES;
    const priceAt = quantile => weighted
      ? weightedPercentile(weighted, quantile) : percentile(prices, quantile);
    const sourceCounts = countMarketSources(selected);
    const partialSpecs = request.comparisonPolicy ? summarizePartialSpecs(selected, request) : null;
    const powertrains = new Set(selected.map(vehicle => vehicle.powertrain).filter(Boolean));
    const approximatePowertrain = input.indicative_without_powertrain === true && (request.powertrainInferred || !request.fuelSpecified && !request.fuelNorm);
    const unconfirmed = !approximatePowertrain && (request.fuelNorm === 'hybrid' ||
      request.fuelSpecified && !request.fuelNorm ||
      !request.fuelNorm && selected.length > 0 && (powertrains.size !== 1 || selected.some(vehicle => !vehicle.powertrain || vehicle.powertrain === 'hybrid')));

    // High-mileage cars are rare. When the normal local neighbourhood has too
    // little evidence, extend it while preserving every variant constraint,
    // then normalize observed prices to the requested mileage from the
    // observed median mileage slope. This is deliberately low confidence.
    if (!includeInactive && !request.invalidMileage && request.mileageKm &&
        (prices.length < 3 || insufficientMileageSupport) && !unconfirmed && !approximatePowertrain) {
      const extended = fetchCandidates(queryInput, 5000, true, 6, false, policy);
      const candidates = extended.vehicles.slice(0, 120)
        .filter(vehicle => vehicle.price_czk && vehicle.mileage > 0);
      const mileageValues = candidates.map(vehicle => vehicle.mileage);
      const minimumMileage = Math.min(...mileageValues);
      const maximumMileage = Math.max(...mileageValues);
      const outsideRange = Math.max(minimumMileage - request.mileageKm, request.mileageKm - maximumMileage, 0);
      const slope = robustMileageSlope(candidates.map(vehicle => ({ mileage: vehicle.mileage, price: vehicle.price_czk })));
      const adjusted = slope === null ? [] : candidates.map(vehicle => ({
        value: vehicle.price_czk + slope * (request.mileageKm - vehicle.mileage),
        weight: extrapolationWeight(vehicle.mileage, request.mileageKm),
      })).filter(item => item.value > 0 && item.weight > 0);
      const extrapolatedEffectiveCount = effectiveComparables(adjusted);
      if (candidates.length >= 4 && maximumMileage - minimumMileage >= 100000 &&
          outsideRange <= 180000 && extrapolatedEffectiveCount >= MIN_EFFECTIVE_COMPARABLES) {
        const sourceCounts = countMarketSources(candidates);
        const extendedPartialSpecs = request.comparisonPolicy
          ? summarizePartialSpecs(candidates, request) : null;
        return {
          found: true,
          matching: {
            schema_version: 1, powertrain: request.fuelNorm || null,
            powertrain_inferred: Boolean(request.powertrainInferred),
            powertrain_applied: Boolean(request.fuelNorm), engine: request.motor || null,
            engine_applied: Boolean(request.motor), trim: request.modelDetail || null,
            trim_applied: Boolean(request.detailNorm), power_applied: Boolean(request.kw),
            transmission_applied: Boolean(request.transmissionNorm), drive_applied: Boolean(request.driveNorm),
            year_window: extended.usedAttempt.yearWindow, minimum_comparables: 3,
            historical_fallback: false,
            mileage_applied: true, mileage_km: request.mileageKm,
            mileage_extrapolated: true, mileage_extrapolation_slope_czk_per_km: slope,
            mileage_bandwidth_km: extrapolationBandwidth(request.mileageKm),
            mileage_max_distance_km: mileageBandwidth(request.mileageKm) * 6,
            mileage_effective_comparables: Math.round(extrapolatedEffectiveCount * 100) / 100,
            mileage_minimum_effective_comparables: MIN_EFFECTIVE_COMPARABLES,
            price_method: MILEAGE_EXTRAPOLATION_METHOD, confidence: 'low',
            ...engineConfidence(candidates),
            ...(extendedPartialSpecs ? { comparison_policy: request.comparisonPolicy,
              transmission_fully_confirmed: extendedPartialSpecs.transmission_unknown === 0,
              drive_fully_confirmed: extendedPartialSpecs.drive_unknown === 0 } : {}),
          },
          count: candidates.length, source_counts: sourceCounts,
          ...comparableDetails(input, candidates),
          ...(extendedPartialSpecs ? { comparison_policy: request.comparisonPolicy,
            partial_specs: extendedPartialSpecs } : {}),
          price_czk: roundPrice(weightedPercentile(adjusted, 0.5)),
          low_czk: roundPrice(weightedPercentile(adjusted, 0.15)),
          high_czk: roundPrice(weightedPercentile(adjusted, 0.85)),
          source: "backend_db", table, used_filters: extended.usedAttempt,
          request: { brand: request.brand, model: request.model, year: request.year,
            mileage_km: request.mileageKm, fuel: request.fuelNorm },
        };
      }
    }

    const matching = {
      schema_version: 1, powertrain: request.fuelNorm || null,
      ...engineConfidence(selected),
      ...(approximatePowertrain ? { powertrain_unspecified: true, confidence: 'low',
        accuracy_warning: 'missing_powertrain', price_method: 'mixed_powertrain_indicative_v1' } : {}),
      powertrain_inferred: Boolean(request.powertrainInferred),
      powertrain_applied: Boolean(request.fuelNorm) && !unconfirmed,
      engine: request.motor || null, engine_applied: Boolean(request.motor),
      trim: request.modelDetail || null, trim_applied: Boolean(request.detailNorm),
      power_applied: Boolean(request.kw), transmission_applied: Boolean(request.transmissionNorm),
      drive_applied: Boolean(request.driveNorm), year_window: usedAttempt.yearWindow,
      minimum_comparables: 3,
      mileage_applied: Boolean(request.mileageKm),
      mileage_km: request.mileageKm,
      historical_fallback: false,
      price_method: approximatePowertrain ? 'mixed_powertrain_indicative_v1' : weighted ? MILEAGE_PRICE_METHOD : 'median',
      ...(weighted ? {
        mileage_bandwidth_km: mileageBandwidth(request.mileageKm),
        mileage_max_distance_km: mileageBandwidth(request.mileageKm) * 3,
        mileage_effective_comparables: Math.round(effectiveCount * 100) / 100,
        mileage_minimum_effective_comparables: MIN_EFFECTIVE_COMPARABLES,
      } : {}),
      ...(partialSpecs ? { comparison_policy: request.comparisonPolicy,
        transmission_fully_confirmed: partialSpecs.transmission_unknown === 0,
        drive_fully_confirmed: partialSpecs.drive_unknown === 0 } : {}),
    };

    if (request.invalidMileage || prices.length < 3 || insufficientMileageSupport || unconfirmed) {
      const evidence = policy && !request.invalidMileage && !unconfirmed && !approximatePowertrain
        ? smallSample(request, selected, partialSpecs) : null;
      return {
        found: false,
        ...(evidence ? { evidence } : {}),
        matching,
        price_estimate_not_found_reason: request.invalidMileage ? 'missing_input'
          : unconfirmed ? 'powertrain_unconfirmed' : 'insufficient_comparable_vehicles',
        ...(request.invalidMileage ? { invalid_fields: ['mileage'] } : {}),
        count: prices.length,
        source_counts: sourceCounts,
        ...comparableDetails(input, selected),
        ...(partialSpecs ? { comparison_policy: request.comparisonPolicy, partial_specs: partialSpecs } : {}),
        price_czk: null,
        low_czk: null,
        high_czk: null,
        source: "backend_db",
        table,
        used_filters: usedAttempt,
      };
    }

    return {
      found: true,
      matching,
      count: prices.length,
      source_counts: sourceCounts,
      ...comparableDetails(input, selected),
      ...(partialSpecs ? { comparison_policy: request.comparisonPolicy, partial_specs: partialSpecs } : {}),
      price_czk: roundPrice(priceAt(0.5)),
      low_czk: roundPrice(approximatePowertrain ? Math.min(...prices) : priceAt(0.15)),
      high_czk: roundPrice(approximatePowertrain ? Math.max(...prices) : priceAt(0.85)),
      source: "backend_db",
      table,
      used_filters: usedAttempt,
      request: {
        brand: request.brand,
        model: request.model,
        year: request.year,
        mileage_km: request.mileageKm,
        fuel: request.fuelNorm,
      },
    };
  }

  // Only clients that can explain a weaker result may request these tiers.
  // Try the same year first. Never widen into an unverified generation.
  function estimateCarEvidence(input, request) {
    const gl = isGL450Request(request.brand, request.model) && request.fuelNorm === 'benzin';
    const generation = (gl || (request.motor && request.fuelNorm && request.fuelNorm !== 'hybrid'))
      ? generationYears(request.brand, request.model, request.year) : null;
    const cohort = generation ? new Map() : null;
    let best;
    let inferredFuel = false;
    for (const window of generation ? [0, 1, 2] : [0]) {
      for (const [supplement, includeInactive] of [
        [false, false], ...(rareOffers ? [[true, false]] : []),
        ...(supportsActiveFlag ? [[rareOffers, true]] : []),
      ]) {
        const result = estimateFromListings(input, {
          policy: { window, generation, supplement, inferredFuel, cohort }, includeInactive,
        });
        const match = result.matching;
        match.car_price_policy = carEvidencePolicy;
        match.target_year = request.year;
        if (window) {
          match.generation_confirmed = true;
          match.year_from = Math.max(request.year - window, generation[0]);
          match.year_to = Math.min(request.year + window, generation[1]);
        }
        if (includeInactive) {
          match.historical_fallback = true;
          result.source = 'backend_db_historical_fallback';
        }
        if (window || result.count < 5 || includeInactive) match.confidence = 'low';
        if (result.found) return result;
        if (result.price_estimate_not_found_reason !== 'insufficient_comparable_vehicles') {
          return best ?? result;
        }
        // A visible offer is useful but must never become a point estimate.
        if (!best || (result.evidence && (!best.evidence || result.count > best.count)) ||
            (!best.evidence && result.count > best.count)) best = result;
        if (match.powertrain_inferred && !input.fuel && !input.powertrain) {
          inferredFuel = true;
          input = { ...input, powertrain: match.powertrain, fuel: match.powertrain };
        }
      }
    }
    return best;
  }

  function estimatePrice(input) {
    const motorcycle = motorcycleCandidates(input);
    if (motorcycle) {
      const active = motorcycleEstimate(input, motorcycle);
      if (active.found || motorcycle.modelUnconfirmed || !supportsActiveFlag) return active;
      const historical = motorcycleCandidates(input, { includeInactive: true });
      if (historical) {
        const result = motorcycleEstimate(input, historical, true);
        if (result.found) return result;
      }
      return active;
    }
    if (fold(input.model) === 'gl' && isGL450Request(input.brand || input.make, 'GL ' + input.motor) &&
        normalizePowertrain(input) === 'benzin') {
      input = { ...input, model: 'GL 450' };
    }
    if (isCX7DieselRequest(input)) input = { ...input, [verifyCX7]: true };
    if (input.car_price_policy === carEvidencePolicy && input.market === 'CZ' && input.exact_year === true) {
      const request = normalizeRequest(input);
      if (request.brandNorm && request.modelNorm && request.year) return estimateCarEvidence(input, request);
    }
    const active = estimateFromListings(input);
    if (!supportsActiveFlag ||
        active.price_estimate_not_found_reason !== 'insufficient_comparable_vehicles') {
      return active;
    }

    // Keep an inferred powertrain from the active sample as a constraint.
    const { powertrain, powertrain_inferred: inferred } = active.matching;
    const historicalInput = inferred ? { ...input, fuel: powertrain, powertrain } : input;
    const historical = estimateFromListings(historicalInput, { includeInactive: true });
    if (!historical.found) return active;

    return {
      ...historical,
      matching: {
        ...historical.matching,
        powertrain_inferred: inferred || historical.matching.powertrain_inferred,
        historical_fallback: true,
        confidence: historical.matching.powertrain_unspecified || historical.matching.engine_inferred_count
          ? 'low' : 'historical',
      },
      source: "backend_db_historical_fallback",
    };
  }

  function findComps(input, limit = 12) {
    const comparisonRequest = normalizeRequest(input);
    const requested = Number(limit);
    const cap = Number.isFinite(requested) ? Math.max(1, Math.min(Math.floor(requested), 5000)) : 12;
    let vehicles;
    const motorcycleCohort = motorcycleCandidates(input, { trend: input.mode === 'trend' });
    // Generic CBR remains usable for browsing through the legacy filtered
    // listing search, but cannot create a mixed-model price or trend.
    const motorcycle = motorcycleCohort?.modelUnconfirmed && input.mode !== 'trend' ? null : motorcycleCohort;
    if (motorcycle) {
      vehicles = motorcycle.vehicles;
    } else if (input.mode === "trend") {
      const request = normalizeRequest(input);
      if (!request.brandNorm || !request.modelNorm || !request.year) return [];
      const { where, params } = buildWhere(request, {
        yearWindow: 8, useFuel: true, useKw: false,
        useTransmission: false, useDrive: false, useDetail: false,
      }, supportsActiveFlag, supportsFreshness);
      // Sample every model year independently: the closest year must not
      // consume the entire chart budget.
      vehicles = db.prepare(`SELECT * FROM (
        SELECT *, ROW_NUMBER() OVER (
          PARTITION BY CAST(year AS INTEGER) ORDER BY source_url
        ) AS year_rank FROM ${JSON.stringify(table)} WHERE ${where}
      ) WHERE year_rank <= 290 ORDER BY year_rank, CAST(year AS INTEGER)`)
        .all(params).map(rowToVehicle).filter(row => row.price_czk && row.year);
    } else {
      ({ vehicles } = fetchCandidates(input));
    }
    const seen = new Set();
    vehicles = vehicles.filter(vehicle => {
      try {
        const url = new URL(vehicle.url);
        if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return false;
        url.search = ""; url.hash = "";
        const key = url.toString();
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      } catch { return false; }
    });
    // Preserve ranking within each source, while exposing each available
    // source even in the short preview requested by older app versions.
    const groups = new Map();
    for (const vehicle of vehicles) {
      const key = marketSourceId(vehicle.url, vehicle.source_db);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(vehicle);
    }
    const selected = [];
    for (let index = 0; selected.length < cap; index++) {
      let added = false;
      for (const group of groups.values()) {
        if (index < group.length && selected.length < cap) {
          selected.push(group[index]); added = true;
        }
      }
      if (!added) break;
    }
    return selected.map((vehicle) => ({
      source: vehicle.source,
      url: vehicle.url,
      brand: vehicle.brand,
      model: vehicle.model,
      year: vehicle.year,
      mileage: vehicle.mileage,
      fuel: vehicle.fuel,
      powertrain: vehicle.powertrain,
      title: vehicle.title,
      trim: vehicle.trim,
      motor: vehicle.motor,
      transmission: vehicle.transmission,
      drive: vehicle.drive,
      kw: vehicle.kw,
      price_czk: vehicle.price_czk,
      scraped_at: vehicle.source_db,
      ...(motorcycle ? { vehicle_type: 'motorcycle', comparison_policy: MOTORCYCLE_COMPARISON_POLICY }
        : comparisonRequest.comparisonPolicy ? { comparison_unknown: unknownSpecs(vehicle, comparisonRequest) } : {}),
    }));
  }

  function health() {
    const count = supportsActiveFlag
      ? db.prepare(
        `SELECT COUNT(*) AS count,
                SUM(CASE WHEN COALESCE(CAST(is_active AS INTEGER), 1) <> 0 THEN 1 ELSE 0 END)
                  AS active_count,
                SUM(CASE WHEN COALESCE(CAST(is_active AS INTEGER), 1) = 0 THEN 1 ELSE 0 END)
                  AS inactive_count
           FROM ${JSON.stringify(table)}`,
      ).get()
      : db.prepare(`SELECT COUNT(*) AS count FROM ${JSON.stringify(table)}`).get();
    return {
      ok: true,
      path: resolvedPath,
      table,
      count: count.count,
      active_count: supportsActiveFlag ? count.active_count : count.count,
      inactive_count: supportsActiveFlag ? count.inactive_count : 0,
      active_filter: supportsActiveFlag,
    };
  }

  return {
    estimatePrice,
    findComps,
    health,
    close() {
      db.close();
    },
  };
}
