import { ensurePriceLookupIndexes } from './price_db.js';
import fs from "node:fs";
import { registerSaleabilityApi } from "./saleability_api.js";
import { registerListingSaleDurationApi } from "./listing_sale_duration_api.js";
import { ensureListingSaleDurationIndexes } from "./listing_sale_duration_schema.js";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import Database from "better-sqlite3";
import { parseSautoListingId } from "./sauto_lifecycle.js";
import { parseBazosListing } from "./bazos_lifecycle.js";
import { parseNicheListing } from "./source_identity.js";
import { priceRefreshMetadata } from "./daily_price_refresh.js";
import "dotenv/config";
import express from "express";
import { initDb } from "./db.js";
import { decodeVinPipeline } from "./decoder_pipeline.js";
import { initVehicleDb } from "./price_db.js";
import { initSearchLogsDb } from "./search_logs.js";
import { initVehicleIngestDb, isAuthorizedIngestRequest } from "./vehicle_ingest.js";
import { normalizeVin, validateVin } from "./vin.js";
import { ensureVehicleDatabase } from "./vehicle_db_archive.js";
import { loadProviderEnvironment, createVehicleProvider, registerVehicleProvider } from "./vehicle_provider.js";

const PORT = Number(process.env.PORT || 3000);
const BIND_ADDRESS = String(process.env.BIND_ADDRESS || "").trim();
const SQLITE_PATH = process.env.SQLITE_PATH || "./vin_cache.db";
const NHTSA_TIMEOUT_MS = Number(process.env.NHTSA_TIMEOUT_MS || 8000);
const VEHICLES_DB_PATH =
  process.env.VEHICLES_DB_PATH || process.env.VEHICLE_DB_PATH || "./data/vehicles_ai.db";
const VEHICLE_INGEST_API_KEY = String(process.env.VEHICLE_INGEST_API_KEY || "");
const SEARCH_LOGS_ADMIN_KEY = String(process.env.SEARCH_LOGS_ADMIN_KEY || "");

const app = express();
app.use(express.json({ limit: "2mb" }));
app.use((req, res, next) => {
  res.setHeader("access-control-allow-origin", "*");
  res.setHeader("access-control-allow-methods", "GET, POST, OPTIONS");
  res.setHeader("access-control-allow-headers", "authorization, content-type");
  if (req.method === "OPTIONS") return res.sendStatus(204);
  return next();
});
app.use((req, res, next) => {
  req.setTimeout(90_000);
  res.setTimeout(90_000);
  next();
});

const cache = initDb(SQLITE_PATH);
loadProviderEnvironment();
registerVehicleProvider(app, createVehicleProvider({ databasePath: SQLITE_PATH }));
const searchLogs = initSearchLogsDb(SQLITE_PATH);
let vehicleDb = null;
let vehicleIngestDb = null;

try {
  await ensureVehicleDatabase(VEHICLES_DB_PATH);
  let durationIndexDb;
  try {
    durationIndexDb = new Database(VEHICLES_DB_PATH, { fileMustExist: true });
    ensurePriceLookupIndexes(durationIndexDb);
    ensureListingSaleDurationIndexes(durationIndexDb);
  } catch (error) {
    console.error("Listing duration index preparation failed:", error.message);
  } finally { durationIndexDb?.close(); }
  vehicleDb = initVehicleDb(VEHICLES_DB_PATH);
  if (VEHICLE_INGEST_API_KEY) vehicleIngestDb = initVehicleIngestDb(VEHICLES_DB_PATH);
  console.log("Vehicle price DB loaded", vehicleDb.health());
} catch (error) {
  console.error("Vehicle price DB was not loaded:", error.message);
}


// Export only public listing fields, never VIN cache or search-log data.
// This snapshot covers known ads confirmed in the latest complete source index;
// it is not a claim that every market listing or every asking price was refetched.
async function createMobileVehicleSnapshot(sourcePath, { includeNiche = false } = {}) {
  const source = new Database(path.resolve(sourcePath), {
    readonly: true, fileMustExist: true,
  });
  const fields = [
    "brand", "model", "year", "mileage", "fuel", "motor", "price",
    "transmission", "drive", "kw", "body", "source_url", "source_db",
    "title", "brand_norm", "model_norm", "fuel_norm", "transmission_norm",
    "drive_norm", "motor_norm", "engine_ccm", "engine_l", "trim_norm",
    "last_seen_at", "last_checked_at",
  ];
  const now = new Date();
  const maxAgeMs = 48 * 60 * 60 * 1000;
  const mainSources = ["sauto", "bazos"];
  const names = [...mainSources, ...(includeNiche ? ["sportovnivozy", "rajveteranu"] : [])];
  const latest = Object.fromEntries(names.map((name) => [name, null]));
  const counts = Object.fromEntries(names.map((name) => [name, 0]));
  let output = null;
  function sourceName(url) {
    if (parseSautoListingId(url)) return "sauto";
    if (parseBazosListing(url)) return "bazos";
    return includeNiche ? parseNicheListing(url)?.source ?? null : null;
  }
  function checkedDate(value) {
    if (typeof value !== "string" || !value.endsWith("Z")) return null;
    const result = new Date(value);
    return Number.isFinite(result.getTime()) ? result : null;
  }
  try {
    // Reconciliation records the complete index check. A later detail check
    // can update one withdrawn ad without changing the source's check time.
    if (source.prepare(
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name='listing_first_seen_runs'",
    ).get()) {
      const sourceRun = source.prepare("SELECT checked_at FROM listing_first_seen_runs WHERE source = ?");
      for (const name of mainSources) latest[name] = checkedDate(sourceRun.get(name)?.checked_at);
    } else {
      // Older archives predate complete-index markers.
      for (const row of source.prepare("SELECT source_url, last_checked_at FROM vehicle_app").iterate()) {
        const name = sourceName(row.source_url);
        const checked = checkedDate(row.last_checked_at);
        if (!mainSources.includes(name) || !checked) continue;
        if (!latest[name] || checked > latest[name]) latest[name] = checked;
      }
    }
    if (includeNiche && source.prepare(
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name='market_source_runs'",
    ).get()) {
      for (const run of source.prepare("SELECT source, completed_at FROM market_source_runs").all()) {
        if (!["sportovnivozy", "rajveteranu"].includes(run.source)) continue;
        const checked = checkedDate(run.completed_at);
        if (checked && checked.getTime() <= now.getTime() + 300000
            && now.getTime() - checked.getTime() <= maxAgeMs) latest[run.source] = checked;
      }
    }
    for (const name of mainSources) {
      if (latest[name]?.getTime() > now.getTime() + 300000) {
        throw new Error("Mobile snapshot source timestamp is in the future: " + name);
      }
      if (!latest[name] || now.getTime() - latest[name].getTime() > maxAgeMs) {
        throw new Error("Mobile snapshot source is missing or stale: " + name);
      }
    }
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "carprice-mobile-"));
    const temporaryPath = path.join(directory, "snapshot.tmp.db");
    output = new Database(temporaryPath);
    output.pragma("journal_mode = DELETE");
    output.exec(
      "CREATE TABLE vehicle_app (id INTEGER PRIMARY KEY, " +
      fields.map((field) => '"' + field + '" TEXT').join(", ") +
      ", is_active INTEGER NOT NULL DEFAULT 1, missing_checks INTEGER NOT NULL DEFAULT 0)",
    );
    const insert = output.prepare(
      "INSERT INTO vehicle_app (" + fields.map((field) => '"' + field + '"').join(", ") +
      ") VALUES (" + fields.map(() => "?").join(", ") + ")",
    );
    const candidates = source.prepare(
      "SELECT " + fields.map((field) => '"' + field + '"').join(", ") +
      " FROM vehicle_app WHERE is_active = 1 AND missing_checks = 0" +
      " AND last_seen_at IS NOT NULL AND last_seen_at = last_checked_at ORDER BY rowid",
    );
    const seen = new Set();
    output.transaction(() => {
      for (const row of candidates.iterate()) {
        const name = sourceName(row.source_url);
        const checked = checkedDate(row.last_checked_at);
        if (!name || !checked || !latest[name] || checked.getTime() !== latest[name].getTime()) continue;
        const key = name === "sauto"
          ? "sauto:" + parseSautoListingId(row.source_url)
          : name === "bazos" ? "bazos:" + parseBazosListing(row.source_url).key
          : parseNicheListing(row.source_url).key;
        if (seen.has(key)) continue;
        seen.add(key);
        insert.run(fields.map((field) => row[field] ?? null));
        counts[name] += 1;
      }
    })();
    const count = Object.values(counts).reduce((sum, value) => sum + value, 0);
    if (!counts.sauto || !counts.bazos || count > 1000000) {
      throw new Error("Mobile snapshot source counts are invalid");
    }
    output.exec(
      "CREATE INDEX idx_mobile_brand_model ON vehicle_app(brand_norm, model_norm);" +
      "CREATE INDEX idx_mobile_year ON vehicle_app(year);" +
      "CREATE INDEX idx_mobile_source_url ON vehicle_app(source_url);",
    );
    output.close();
    output = null;
    const bytes = fs.statSync(temporaryPath).size;
    if (bytes < 512 || bytes > 128 * 1024 * 1024) {
      throw new Error("Mobile snapshot exceeds the supported download size");
    }
    const hasher = createHash("sha256");
    for await (const chunk of fs.createReadStream(temporaryPath)) hasher.update(chunk);
    const hash = hasher.digest("hex");
    const filename = "vehicles-" + hash + ".db";
    const snapshotPath = path.join(directory, filename);
    fs.renameSync(temporaryPath, snapshotPath);
    const dataThrough = new Date(Math.min(...Object.values(latest).filter(Boolean).map((date) => date.getTime())));
    return {
      path: snapshotPath,
      manifest: {
        schema_version: 1,
        source_schema: includeNiche ? 2 : 1,
        file: filename,
        sha256: hash,
        size_bytes: bytes,
        row_count: count,
        generated_at: new Date().toISOString(),
        data_through: dataThrough.toISOString(),
        coverage: "known_listings_confirmed_by_latest_complete_source_index",
        price_freshness: "daily_refresh_see_per_source_status",
        price_refresh: {
          ...priceRefreshMetadata(source, now),
          ...(includeNiche ? Object.fromEntries(["sportovnivozy", "rajveteranu"].map((name) => [name, {
            complete: Boolean(latest[name]),
            checked_at: latest[name]?.toISOString() ?? null,
            reason: latest[name] ? "refreshed" : "not_imported_or_stale",
          }])) : {}),
        },
        sources: Object.fromEntries(Object.keys(counts).map((name) => [name, {
          complete: Boolean(latest[name]),
          row_count: counts[name],
          observed_at: latest[name]?.toISOString() ?? null,
          ...(!latest[name] ? { reason: "not_imported_or_stale" } : {}),
        }])),
      },
    };
  } finally {
    if (output) output.close();
    source.close();
  }
}

let mobileSnapshot = null;
try {
  if (vehicleDb) mobileSnapshot = await createMobileVehicleSnapshot(VEHICLES_DB_PATH);
  if (mobileSnapshot) {
    console.log("Mobile vehicle snapshot ready", mobileSnapshot.manifest);
  }
} catch (error) {
  // A snapshot failure must not take down pricing or publish an empty database.
  console.error("Mobile vehicle snapshot unavailable:", error.message);
}

// Keep the original two-source contract for older installed applications.
let multiSourceSnapshot = null;
try {
  if (vehicleDb) multiSourceSnapshot = await createMobileVehicleSnapshot(VEHICLES_DB_PATH, { includeNiche: true });
} catch (error) {
  console.error("Multi-source mobile snapshot unavailable:", error.message);
}

app.get("/mobile-db/manifest.json", (req, res) => {
  const snapshot = req.query.sources === "all" ? multiSourceSnapshot : mobileSnapshot;
  res.setHeader("Cache-Control", "no-store");
  if (!snapshot ||
      Date.now() - Date.parse(snapshot.manifest.data_through) > 48 * 60 * 60 * 1000) {
    return res.status(503).json({ error: "fresh_mobile_snapshot_unavailable" });
  }
  return res.json(snapshot.manifest);
});

app.get("/mobile-db/:filename", (req, res) => {
  const snapshot = [mobileSnapshot, multiSourceSnapshot].find((item) =>
    item && req.params.filename === item.manifest.file);
  if (!snapshot) {
    return res.status(404).json({ error: "mobile_snapshot_not_found" });
  }
  res.setHeader("Cache-Control", "public, max-age=86400, immutable");
  res.type("application/vnd.sqlite3");
  return res.sendFile(snapshot.path, (error) => {
    if (error && !res.headersSent) res.status(503).end();
  });
});

function vehicleDbRequired(res) {
  if (vehicleDb) {
    return true;
  }

  res.status(503).json({
    found: false,
    error: "Cenova databaze neni na serveru nastavena.",
  });
  return false;
}

function requireSearchLogAdmin(req, res) {
  if (!SEARCH_LOGS_ADMIN_KEY) {
    res.status(503).json({
      ok: false,
      error: "SEARCH_LOGS_ADMIN_KEY neni nastaven.",
    });
    return false;
  }

  if (req.headers.authorization !== `Bearer ${SEARCH_LOGS_ADMIN_KEY}`) {
    res.status(401).json({
      ok: false,
      error: "Neplatne opravneni pro cteni search logs.",
    });
    return false;
  }

  return true;
}

function mapLegacyEstimatePayload(input = {}) {
  return {
    brand: input.brand,
    model: input.model,
    year: input.year,
    mileage: input.mileage,
    mileageKm: input.mileageKm || input.mileage,
    fuel: input.fuel,
    motor: input.motor || input.engine,
    modelDetail: input.modelDetail || input.trim || input.equipment,
    kw: input.kw || input.powerKw,
    drive: input.drive,
    transmission: input.transmission,
  };
}

function legacyEstimateResponse(result, input = {}) {
  return {
    price_estimate: Number(result.price_czk || 0),
    low: Number(result.low_czk || 0),
    high: Number(result.high_czk || 0),
    count: Number(result.count || 0),
    found: Boolean(result.found),
    reasoning: result.found
      ? `Odhad podle ${result.count} podobnych vozu z aktualni databaze CarPrice.`
      : "Pro zadane parametry nebylo nalezeno dost podobnych vozu.",
    used_data: {
      brand: String(input.brand || ""),
      model: String(input.model || ""),
      year: Number(input.year || 0),
      mileage: Number(input.mileageKm || input.mileage || 0),
      fuel: String(input.fuel || ""),
      engine: String(input.engine || input.motor || ""),
      vin: input.vin || null,
    },
  };
}

app.get("/", (_req, res) => {
  res.json({
    ok: true,
    service: "AutoScan Pricing Backend",
    version: "2.0.0",
    vehicleDb: vehicleDb ? vehicleDb.health() : null,
  });
});

app.get("/health", (_req, res) => {
  res.json({
    ok: true,
    ts: Date.now(),
    vehicleDb: vehicleDb ? vehicleDb.health() : null,
  });
});

app.get("/healthz", (_req, res) => {
  res.json({
    status: "ok",
    ts: Date.now(),
    vehicleDbReady: Boolean(vehicleDb),
  });
});

app.get("/price/health", (_req, res) => {
  if (!vehicleDb) {
    return res.status(503).json({
      ok: false,
      error: "VEHICLES_DB_PATH neni nastaven nebo databaze nejde otevrit.",
    });
  }
  return res.json(vehicleDb.health());
});

registerSaleabilityApi(app, VEHICLES_DB_PATH);
registerListingSaleDurationApi(app, VEHICLES_DB_PATH);

app.post("/price/estimate", (req, res) => {
  if (!vehicleDbRequired(res)) return;

  try {
    return res.json(vehicleDb.estimatePrice(req.body || {}));
  } catch (error) {
    return res.status(500).json({
      found: false,
      error: error.message,
    });
  }
});

app.post(["/search-logs", "/api/search-logs"], (req, res) => {
  try {
    const result = searchLogs.insert(req.body || {}, {
      userAgent: req.headers["user-agent"],
    });
    return res.json({ ok: true, ...result });
  } catch (error) {
    return res.status(400).json({
      ok: false,
      error: error.message,
    });
  }
});

app.get(["/search-logs", "/api/search-logs"], (req, res) => {
  if (!requireSearchLogAdmin(req, res)) return;

  return res.json({
    ok: true,
    items: searchLogs.list({
      limit: req.query.limit,
      offset: req.query.offset,
    }),
  });
});

app.get(["/search-logs/summary", "/api/search-logs/summary"], (req, res) => {
  if (!requireSearchLogAdmin(req, res)) return;

  return res.json({
    ok: true,
    summary: searchLogs.summary({
      days: req.query.days,
      limit: req.query.limit,
    }),
  });
});

app.post("/vehicle-ai/missing", (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  if (!VEHICLE_INGEST_API_KEY || !vehicleIngestDb) {
    return res.status(503).json({ ok: false, error: "Vehicle ingest neni nakonfigurovan." });
  }
  if (!isAuthorizedIngestRequest(req.headers.authorization, VEHICLE_INGEST_API_KEY)) {
    return res.status(401).json({ ok: false, error: "Neplatne opravneni pro cteni." });
  }
  if (!req.body || !Object.hasOwn(req.body, "keys") || Object.keys(req.body).length !== 1) {
    return res.status(400).json({ ok: false, error: "Ocekavano pouze pole keys." });
  }
  try {
    return res.json({ ok: true, ...vehicleIngestDb.missing(req.body.keys) });
  } catch (error) {
    if (error instanceof TypeError) {
      return res.status(400).json({ ok: false, error: "Neplatne klice vozidel." });
    }
    return res.status(503).json({ ok: false, error: "Kontrola vozidel neni dostupna." });
  }
});

// Separate route: a retry reaching an older instance must never overwrite a newer price.
app.post("/vehicle-ai/restore", (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  if (!VEHICLE_INGEST_API_KEY || !vehicleIngestDb) {
    return res.status(503).json({ ok: false, error: "Vehicle ingest neni nakonfigurovan." });
  }
  if (!isAuthorizedIngestRequest(req.headers.authorization, VEHICLE_INGEST_API_KEY)) {
    return res.status(401).json({ ok: false, error: "Neplatne opravneni pro zapis." });
  }
  if (!req.body || Object.keys(req.body).length !== 1 || !Array.isArray(req.body.records) ||
      req.body.records.length < 1 || req.body.records.length > 250) {
    return res.status(400).json({ ok: false, error: "Neplatna davka vozidel." });
  }
  try {
    return res.json({ ok: true, ...vehicleIngestDb.upsert(req.body.records, true) });
  } catch {
    return res.status(503).json({ ok: false, error: "Obnova vozidel neni dostupna." });
  }
});

app.post("/vehicle-ai/upsert", (req, res) => {
  if (!VEHICLE_INGEST_API_KEY || !vehicleIngestDb) {
    return res.status(503).json({ ok: false, error: "Vehicle ingest neni nakonfigurovan." });
  }
  if (!isAuthorizedIngestRequest(req.headers.authorization, VEHICLE_INGEST_API_KEY)) {
    return res.status(401).json({ ok: false, error: "Neplatne opravneni pro zapis." });
  }
  try {
    const result = vehicleIngestDb.upsert(req.body?.records);
    return res.json({ ok: true, ...result });
  } catch (error) {
    return res.status(400).json({ ok: false, error: error.message });
  }
});

app.post("/vehicle-ai/lookup", (req, res) => {
  if (!VEHICLE_INGEST_API_KEY || !vehicleIngestDb) {
    return res.status(503).json({ ok: false, error: "Vehicle lookup neni nakonfigurovan." });
  }
  if (!isAuthorizedIngestRequest(req.headers.authorization, VEHICLE_INGEST_API_KEY)) {
    return res.status(401).json({ ok: false, error: "Neplatne opravneni pro cteni." });
  }
  try {
    const vehicle = vehicleIngestDb.lookup(req.body?.vin);
    if (!vehicle) return res.status(404).json({ ok: false, found: false });
    return res.json({ ok: true, found: true, vehicle });
  } catch (error) {
    return res.status(400).json({ ok: false, error: error.message });
  }
});

app.post(["/estimate", "/api/estimate"], (req, res) => {
  if (!vehicleDbRequired(res)) return;

  try {
    const payload = mapLegacyEstimatePayload(req.body || {});
    const result = vehicleDb.estimatePrice(payload);
    return res.json(legacyEstimateResponse(result, req.body || {}));
  } catch (error) {
    return res.status(500).json({
      error: "Estimate failed",
      detail: error.message,
    });
  }
});

app.get("/comps", (req, res) => {
  if (!vehicleDb) {
    return res.status(503).json({
      error: "Cenova databaze neni na serveru nastavena.",
      items: [],
    });
  }

  try {
    const limit = req.query.limit ? Number(req.query.limit) : 12;
    return res.json(vehicleDb.findComps(req.query || {}, limit));
  } catch (error) {
    return res.status(500).json({
      error: error.message,
      items: [],
    });
  }
});

app.get("/vin/decode/:vin", async (req, res) => {
  const vinInput = req.params.vin;
  const modelYear = req.query.modelYear ? Number(req.query.modelYear) : null;
  const refresh = String(req.query.refresh || "0") === "1";

  const v = validateVin(normalizeVin(vinInput));
  if (!v.ok) {
    return res.status(400).json({
      vin: v.vin,
      valid: false,
      reason: v.reason,
      source: "local",
      confidence: 1.0,
    });
  }

  if (!refresh) {
    const cached = cache.get(v.vin);
    if (cached) return res.json(JSON.parse(cached.payload_json));
  }

  try {
    const payload = await decodeVinPipeline(v.vin, {
      modelYear,
      timeoutMs: NHTSA_TIMEOUT_MS,
    });

    cache.upsert({
      vin: v.vin,
      valid: 1,
      payload_json: JSON.stringify(payload),
      source: payload.source || "mixed",
      confidence: payload.confidence || 0.5,
      now: Date.now(),
    });

    return res.json(payload);
  } catch (error) {
    return res.status(500).json({
      vin: v.vin,
      valid: false,
      reason: error.message,
      source: "backend",
      confidence: 0,
    });
  }
});

app.listen(PORT, BIND_ADDRESS || undefined, () => {
  console.log(`AutoScan Pricing Backend listening on ${BIND_ADDRESS || "all interfaces"} port ${PORT}`);
});
