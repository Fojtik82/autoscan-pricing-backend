import path from "node:path";
import { normalizePowertrain, matchesEdition, matchesEngine } from "./vehicle_variant.js";
import { countMarketSources, marketSourceId } from "./source_identity.js";
import { extractSkBazosYear } from "./sk_bazos_year.js";
import { isSkMonthlyPrice } from "./sk_listing_price.js";
import { SK_PASSENGER_SQL, SK_PASSENGER_TYPE } from "./market_routing.js";
import Database from "better-sqlite3";

const TABLE_CANDIDATES = [
  "vehicle_app",
  "vehicles_app",
  "vehicles_clean",
  "vehicles_ai",
  "vehicle",
  "vehicles",
];
const isSkBazos = row => row.source_db === 'bazos_sk' || row.source_db === 'bazos_moto_sk';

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

function parseMoney(value, currency = 'CZK') {
  if (currency === 'EUR') {
    const n = Number(String(value ?? '').replace(/\s/g, '').replace(',', '.'));
    return Number.isFinite(n) && n >= 100 && n <= 2000000 ? n : null;
  }
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return value >= 10000 && value <= 20000000 ? Math.round(value) : null;
  }

  const digits = String(value).match(/\d+/g)?.join("") || "";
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

function rowToVehicle(row, currency = 'CZK') {
  const price = parseMoney(row.price, currency);
  const year = parseYear(row.year);
  const mileage = parseNumber(row.mileage);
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
    description: row.description || '', equipment: row.equipment || '',
    other_equipment: row.other_equipment || '', equipment_json: row.equipment_json || '[]',
    vehicle_type: row.vehicle_type || '', category: row.category || '',
    source_db: row.source_db || "",
    vin: row.vin || '',
  };
}

function scoreVehicle(vehicle, request) {
  let score = 0;

  if (request.year && vehicle.year) {
    score += Math.abs(vehicle.year - request.year) * 12;
  }
  if (request.mileageKm && vehicle.mileage) {
    score += Math.abs(vehicle.mileage - request.mileageKm) / 12000;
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

function normalizeModelInput(brand, model) {
  const brandNorm = fold(brand);
  const modelNorm = fold(model);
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
  const mileageKm = parseNumber(input.mileageKm || input.mileage || input.odometerKm);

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
    mileageKm: mileageKm ? Math.round(mileageKm) : null,
    fuelNorm: normalizePowertrain({ ...input, motor: input.motor || input.engine, title: modelDetail }),
    fuelSpecified: Boolean(input.fuel || input.powertrain),
    transmissionNorm: fold(input.transmission),
    driveNorm: fold(input.drive),
    kw: parseNumber(input.kw || input.powerKw || input.power),
  };
}

function buildWhere(request, attempt, supportsActiveFlag = false, supportsFreshness = false) {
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
    + " OR lower(coalesce(source_url,'')) LIKE '%sportovnivozy.cz/%'"
    + " OR lower(coalesce(source_url,'')) LIKE '%rajveteranu.cz/%')";
  where.push(supportsFreshness
    ? "(NOT " + niche + " OR (is_active=1 AND missing_checks=0"
      + " AND last_seen_at=last_checked_at"
      + " AND julianday(last_checked_at) BETWEEN julianday('now','-48 hours') AND julianday('now','+5 minutes')))"
    : "NOT " + niche);

  if (supportsActiveFlag) {
    where.push("COALESCE(CAST(is_active AS INTEGER), 1) <> 0");
  }

  if (request.brandNorm) {
    where.push("(brand_norm = @brandNorm OR lower(brand) = @brandNorm)");
    params.brandNorm = request.brandNorm;
  }

  if (request.modelNorm) {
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
  }

  if (request.fuelSpecified && (!request.fuelNorm || request.fuelNorm === 'hybrid')) {
    where.push("0"); // A generic hybrid label cannot identify PHEV, HEV or MHEV.
  } else if (request.fuelNorm) {
    where.push("carprice_powertrain(COALESCE(NULLIF(fuel,''),fuel_norm),motor,model,title) = @powertrain");
    params.powertrain = request.fuelNorm;
  }
  if (request.motor) {
    where.push("carprice_engine(@motor, COALESCE(motor,'') || ' ' || COALESCE(title,'')) = 1");
    params.motor = request.motor;
  }

  if (request.transmissionNorm) {
    where.push("(transmission_norm LIKE @transmissionLike OR lower(transmission) LIKE @transmissionLike)");
    params.transmissionLike = `%${request.transmissionNorm}%`;
  }

  if (request.driveNorm) {
    where.push("(drive_norm LIKE @driveLike OR lower(drive) LIKE @driveLike)");
    params.driveLike = `%${request.driveNorm}%`;
  }

  if (request.kw) {
    where.push("CAST(kw AS INTEGER) BETWEEN @kwFrom AND @kwTo");
    params.kwFrom = Math.max(1, Math.round(request.kw - 18));
    params.kwTo = Math.round(request.kw + 18);
  }

  return { where: where.join(" AND "), params };
}

export function initVehicleDb(dbPath, { market = 'CZ' } = {}) {
  if (!['CZ', 'SK'].includes(market)) throw new Error('Unsupported market');
  const currency = market === 'SK' ? 'EUR' : 'CZK';
  const resolvedPath = path.resolve(dbPath);
  const db = new Database(resolvedPath, { readonly: true, fileMustExist: true });
  db.function('carprice_powertrain', { deterministic: true }, (fuel, motor, model, title) =>
    normalizePowertrain({ fuel, motor, model, title }));
  db.function('carprice_edition', { deterministic: true }, (requested, text) => Number(matchesEdition(requested, text)));
  db.function('carprice_engine', { deterministic: true }, (requested, text) => Number(matchesEngine(requested, text)));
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
  if (market === 'SK' && (!supportsFreshness || !columns.has('market') || !columns.has('currency')))
    throw new Error('SK database requires market, currency and lifecycle fields');
  const skScope = columns.has('vehicle_type') && columns.has('source_db') ? SK_PASSENGER_SQL : '0';
  function marketWhere(where) {
    if (market === 'SK') return where + ` AND ${skScope} AND market='SK' AND currency='EUR'
      AND (source_url LIKE 'https://auto.bazos.sk/inzerat/%'
        OR source_url LIKE 'https://www.autobazar.eu/detail/%'
        OR source_url LIKE 'https://www.autobazar.eu/detail-nove-auto/%'
        OR source_url LIKE 'https://www.autovia.sk/detail/%'
        OR source_url LIKE 'https://www.autovia.sk/detail-nove-auto/%')
      AND missing_checks=0 AND last_seen_at=last_checked_at
      AND julianday(last_checked_at) BETWEEN julianday('now','-48 hours') AND julianday('now','+5 minutes')`
      + (columns.has('category') ? ` AND (source_db NOT IN ('bazos_sk','bazos_moto_sk')
        OR lower(trim(COALESCE(category,''))) NOT IN ('havarovana','havarovanauzitkova'))` : '')
      + (columns.has('condition') ? " AND lower(trim(COALESCE(condition,''))) NOT IN ('havarované','havarovane')" : '');
    return where + (columns.has('market') ? " AND COALESCE(market,'CZ')='CZ'" : '')
      + (columns.has('currency') ? " AND COALESCE(currency,'CZK')='CZK'" : '')
      + " AND lower(COALESCE(source_url,'')) NOT LIKE '%bazos.sk/%'"
      + " AND lower(COALESCE(source_url,'')) NOT LIKE '%autobazar.eu/%'"
      + " AND lower(COALESCE(source_url,'')) NOT LIKE '%autovia.sk/%'";
  }
  function isComparableRow(row) {
    if (market !== 'SK') return true;
    // Older SK Bazoš snapshots may contain an inferred publication year.
    const reliableYear = !isSkBazos(row) || extractSkBazosYear(row) === String(row.year);
    return reliableYear && !isSkMonthlyPrice(row.price, row.description);
  }
  function uniqueVehicles(rows) {
    if (market !== 'SK') return rows;
    const seen = new Set();
    return rows.filter(row => {
      const portal = /^(?:autobazar_eu|autovia)$/.test(marketSourceId(row.url));
      const key = row.vin || (portal ? 'portal:' + row.url.split('/').filter(Boolean).at(-1) : row.url);
      if (seen.has(key)) return false;
      seen.add(key); return true;
    });
  }
  const roundMarketPrice = value => currency === 'EUR' ? Math.round(value / 10) * 10 : roundPrice(value);

  function fetchCandidates(input, limit = 5000) {
    const request = normalizeRequest(input);
    const attempts = [
      { yearWindow: 1, useFuel: true, useKw: true, useTransmission: true, useDrive: true, useDetail: true },
      { yearWindow: 2, useFuel: true, useKw: true, useTransmission: true, useDrive: true, useDetail: true },
    ];

    let bestRows = [];
    let usedAttempt = attempts[attempts.length - 1];

    for (const attempt of attempts) {
      const { where, params } = buildWhere(request, attempt, supportsActiveFlag, supportsFreshness);
      const rows = db
        .prepare(
          `
          SELECT
            brand, model, year, mileage, fuel, motor, price, transmission, drive,
            source_url, source_db, title, trim_norm AS trim, kw, ${columns.has('vin') ? 'vin' : 'NULL AS vin'},
            ${['description','equipment','other_equipment','equipment_json','vehicle_type','category'].map(c => columns.has(c) ? c : `NULL AS ${c}`).join(',')}
          FROM ${JSON.stringify(table)}
          WHERE ${marketWhere(where)}
          ${market === 'SK' ? 'ORDER BY rowid' : ''}
          LIMIT @limit
          `,
        )
        .all({ ...params, limit });

      const mapped = rows
        .filter(isComparableRow)
        .map(row => rowToVehicle(row, currency))
        .filter((row) => row.price_czk && row.year);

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
    return { request, vehicles: uniqueVehicles(bestRows), usedAttempt, table };
  }

  function estimatePriceInternal(input) {
    const { request, vehicles, usedAttempt } = fetchCandidates(input);
    const selected = vehicles.slice(0, Math.min(120, Math.max(vehicles.length, 0)));
    const prices = selected.map((vehicle) => vehicle.price_czk).filter(Boolean);
    const sourceCounts = countMarketSources(selected, market);
    const powertrains = new Set(selected.map(vehicle => vehicle.powertrain).filter(Boolean));
    const unconfirmed = request.fuelNorm === 'hybrid' ||
      request.fuelSpecified && !request.fuelNorm ||
      !request.fuelNorm && selected.length > 0 && (powertrains.size !== 1 || selected.some(vehicle => !vehicle.powertrain || vehicle.powertrain === 'hybrid'));
    const matching = {
      schema_version: 1, powertrain: request.fuelNorm || null,
      powertrain_applied: Boolean(request.fuelNorm) && !unconfirmed,
      engine: request.motor || null, engine_applied: Boolean(request.motor),
      trim: request.modelDetail || null, trim_applied: Boolean(request.detailNorm),
      power_applied: Boolean(request.kw), transmission_applied: Boolean(request.transmissionNorm),
      drive_applied: Boolean(request.driveNorm), year_window: usedAttempt.yearWindow,
      minimum_comparables: 3,
    };

    if (prices.length < 3 || unconfirmed) {
      return {
        found: false,
        matching,
        price_estimate_not_found_reason: unconfirmed ? 'powertrain_unconfirmed' : 'insufficient_comparable_vehicles',
        count: prices.length,
        source_counts: sourceCounts,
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
      price_czk: roundMarketPrice(percentile(prices, 0.5)),
      low_czk: roundMarketPrice(percentile(prices, 0.15)),
      high_czk: roundMarketPrice(percentile(prices, 0.85)),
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

  function estimatePrice(input) {
    const result = estimatePriceInternal(input);
    if (market === 'CZ') return result;
    const { price_czk, low_czk, high_czk, ...rest } = result;
    return { ...rest, market, currency, price: price_czk, low: low_czk, high: high_czk };
  }

  function findComps(input, limit = 12) {
    const requested = Number(limit);
    const cap = Number.isFinite(requested) ? Math.max(1, Math.min(Math.floor(requested), 5000)) : 12;
    let vehicles;
    if (input.mode === "trend") {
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
        ) AS year_rank FROM ${JSON.stringify(table)} WHERE ${marketWhere(where)}
      ) WHERE year_rank <= 290 ORDER BY year_rank, CAST(year AS INTEGER)`)
        .all(params).filter(isComparableRow).map(row => rowToVehicle(row, currency))
        .filter(row => row.price_czk && row.year);
    } else {
      ({ vehicles } = fetchCandidates(input));
    }
    vehicles = uniqueVehicles(vehicles);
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
      ...(market === 'CZ' ? { price_czk: vehicle.price_czk }
        : { price: vehicle.price_czk, currency, market, title: vehicle.title,
            vehicle_type: vehicle.vehicle_type, category: vehicle.category,
            description: vehicle.description, equipment: vehicle.equipment,
            other_equipment: vehicle.other_equipment, equipment_json: vehicle.equipment_json }),
      scraped_at: vehicle.source_db,
    }));
  }

  function health() {
    const scope = market === 'SK' ? ` WHERE ${skScope}` : '';
    const count = supportsActiveFlag
      ? db.prepare(
        `SELECT COUNT(*) AS count,
                SUM(CASE WHEN COALESCE(CAST(is_active AS INTEGER), 1) <> 0 THEN 1 ELSE 0 END)
                  AS active_count,
                SUM(CASE WHEN COALESCE(CAST(is_active AS INTEGER), 1) = 0 THEN 1 ELSE 0 END)
                  AS inactive_count
           FROM ${JSON.stringify(table)}${scope}`,
      ).get()
      : db.prepare(`SELECT COUNT(*) AS count FROM ${JSON.stringify(table)}${scope}`).get();
    return {
      ok: true,
      path: resolvedPath,
      table,
      count: count.count,
      active_count: supportsActiveFlag ? count.active_count : count.count,
      inactive_count: supportsActiveFlag ? count.inactive_count : 0,
      active_filter: supportsActiveFlag,
      ...(market === 'SK' ? { vehicle_scope: SK_PASSENGER_TYPE, search_index_ready: Boolean(db.prepare(
        "SELECT 1 FROM sqlite_master WHERE type='index' AND name='sk_vehicle_brand_lower'"
      ).get()) } : {}),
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
