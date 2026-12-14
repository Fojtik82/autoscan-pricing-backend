import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import Database from "better-sqlite3";
import { initVehicleIngestDb, isAuthorizedIngestRequest } from "./vehicle_ingest.js";

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

function requestJson(port, authorization, records) {
  return postJson(port, authorization, "/vehicle-ai/upsert", { records });
}

function postJson(port, authorization, route, body) {
  const payload = JSON.stringify(body);
  return new Promise((resolve) => {
    const request = http.request({
      hostname: "127.0.0.1",
      port,
      path: route,
      method: "POST",
      headers: {
        authorization,
        "content-type": "application/json",
        "content-length": Buffer.byteLength(payload),
      },
    }, (response) => {
      const chunks = [];
      response.on("data", (chunk) => chunks.push(chunk));
      response.on("end", () => resolve({
        status: response.statusCode,
        cacheControl: response.headers["cache-control"],
        body: JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"),
      }));
    });
    request.on("error", (error) => resolve({ status: 0, body: { error: error.message } }));
    request.end(payload);
  });
}

function lookupJson(port, authorization, vin) {
  const payload = JSON.stringify({ vin });
  return new Promise((resolve) => {
    const request = http.request({
      hostname: "127.0.0.1",
      port,
      path: "/vehicle-ai/lookup",
      method: "POST",
      headers: {
        authorization,
        "content-type": "application/json",
        "content-length": Buffer.byteLength(payload),
      },
    }, (response) => {
      const chunks = [];
      response.on("data", (chunk) => chunks.push(chunk));
      response.on("end", () => resolve({
        status: response.statusCode,
        body: JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"),
      }));
    });
    request.on("error", (error) => resolve({ status: 0, body: { error: error.message } }));
    request.end(payload);
  });
}

function getJson(port, requestPath) {
  return new Promise((resolve) => {
    http.get({ hostname: "127.0.0.1", port, path: requestPath }, (response) => {
      const chunks = [];
      response.on("data", (chunk) => chunks.push(chunk));
      response.on("end", () => resolve({
        status: response.statusCode,
        body: JSON.parse(Buffer.concat(chunks).toString("utf8") || "null"),
      }));
    }).on("error", (error) => resolve({ status: 0, body: { error: error.message } }));
  });
}

test("authenticated anonymous observations upsert without account data", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "carprice-ingest-"));
  const dbPath = path.join(root, "vehicles_ai.db");
  try {
    assert.equal(isAuthorizedIngestRequest("Bearer shared-secret", "shared-secret"), true);
    assert.equal(isAuthorizedIngestRequest("Bearer wrong", "shared-secret"), false);
    const ingest = initVehicleIngestDb(dbPath);
    const base = {
      vin: "TMBJJ7NE0J0123456",
      brand: "Skoda",
      model: "Octavia",
      year: 2020,
      fuel: "Nafta",
      motor: "2.0 TDI",
      transmission: "Automat",
      drive: "4x4",
      kw: 110,
      engine_ccm: 1968,
      body: "Kombi",
      trim: "Style",
      color: "Modra",
      first_registration: "2020-03-12",
      doors: 5,
      seats: 5,
      equipment: "Adaptivni tempomat",
      tenant_id: "dealer-a",
      customer_name: "Zakaznik",
      seller_name: "Prodavajici",
      source_url: "https://example.invalid/private",
    };
    assert.deepEqual(ingest.upsert([
      { ...base, source_db: "caroffice-anonymized-vehicle" },
      { ...base, source_db: "caroffice-anonymized-purchase", price: 250000 },
      { ...base, source_db: "caroffice-anonymized-asking", price: 400000 },
      { ...base, source_db: "caroffice-anonymized-sold", price: 380000 },
    ]), { upserted: 4, rejected: 0 });
    assert.deepEqual(ingest.upsert([
      { ...base, source_db: "caroffice-anonymized-asking", price: 410000 },
    ]), { upserted: 1, rejected: 0 });
    const remembered = ingest.lookup(base.vin);
    assert.deepEqual(remembered, {
      vin: base.vin,
      brand: "Skoda",
      model: "Octavia",
      year: "2020",
      fuel: "Nafta",
      motor: "2.0 TDI",
      transmission: "Automat",
      drive: "4x4",
      kw: "110",
      body: "Kombi",
      engine_ccm: "1968",
      trim: "Style",
      equipment: "Adaptivni tempomat",
      color: "Modra",
      first_registration: "2020-03-12",
      doors: "5",
      seats: "5",
    });
    for (const forbidden of ["price", "mileage", "source_db", "source_url", "tenant_id", "customer_name"]) {
      assert.ok(!(forbidden in remembered), `Forbidden lookup field: ${forbidden}`);
    }
    ingest.close();

    const db = new Database(dbPath, { readonly: true });
    const columns = db.prepare("PRAGMA table_info(vehicle_app)").all().map((row) => row.name);
    const rows = db.prepare("SELECT * FROM vehicle_app ORDER BY source_db").all();
    db.close();
    assert.equal(rows.length, 4);
    assert.ok(rows.every((row) => row.source_url === ""));
    assert.equal(rows.find((row) => row.source_db === "caroffice-anonymized-asking").price, "410000");
    for (const forbidden of ["tenant_id", "user_id", "customer_name", "seller_name", "account_id"]) {
      assert.ok(!columns.includes(forbidden));
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("missing checks track source pairs, handle a reset and never modify the database", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "carprice-missing-"));
  const file = path.join(dir, "vehicles.db");
  const ingest = initVehicleIngestDb(file);
  const db = new Database(file);
  t.after(() => {
    ingest.close();
    db.close();
    fs.unlinkSync(file);
    fs.rmdirSync(dir);
  });
  const vin = "TMBJJ7NE0J0123456";
  const keys = ["vehicle", "purchase", "asking", "sold"].map(type => ({
    vin, source_db: "caroffice-anonymized-" + type,
  }));
  db.prepare("INSERT INTO vehicle_app (vin, source_db) VALUES (?, 'sauto')").run(vin);
  const version = () => db.pragma("data_version", { simple: true });
  const before = version();
  assert.deepEqual(ingest.missing(keys), { checked: 4, missing: [0, 1, 2, 3] });
  const batch = Array.from({ length: 2000 }, (_, i) => ({
    ...keys[0], vin: "TMBJJ7NE0J" + String(i).padStart(7, "0"),
  }));
  assert.deepEqual(ingest.missing(batch), { checked: 2000, missing: batch.map((_, i) => i) });
  for (const invalid of [null, [], [...batch, keys[0]], [null], [[]], [{}],
    [keys[0], { ...keys[1], price: 250000 }], [{ ...keys[0], vin: vin + "9" }],
    [{ ...keys[0], vin: [vin] }], [{ ...keys[0], source_db: "sauto" }]]) {
    assert.throws(() => ingest.missing(invalid), TypeError);
  }
  assert.equal(version(), before);
  const records = keys.map(key => ({ ...key, price: 250000 }));
  assert.deepEqual(ingest.upsert(records, true), { upserted: 4, rejected: 0, skipped: 0 });
  assert.deepEqual(ingest.missing(keys), { checked: 4, missing: [] });
  // Keep the total unchanged but replace one observation with an unrelated VIN.
  db.prepare("UPDATE vehicle_app SET vin = ? WHERE source_db = ?").run(batch[0].vin, keys[1].source_db);
  assert.deepEqual(ingest.missing([...keys, keys[1]]), { checked: 5, missing: [1, 4] });
  db.prepare("DELETE FROM vehicle_app WHERE source_db LIKE 'caroffice-anonymized-%'").run();
  assert.deepEqual(ingest.missing(keys), { checked: 4, missing: [0, 1, 2, 3] });
  assert.deepEqual(ingest.upsert(records, true), { upserted: 4, rejected: 0, skipped: 0 });
  assert.deepEqual(ingest.missing(keys), { checked: 4, missing: [] });
});

test("a concurrent normal sync wins between check and repair, including duplicate repair rows", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "carprice-repair-"));
  const file = path.join(dir, "vehicles.db");
  const repair = initVehicleIngestDb(file);
  const normal = initVehicleIngestDb(file);
  const db = new Database(file, { readonly: true });
  t.after(() => {
    db.close();
    normal.close();
    repair.close();
    fs.unlinkSync(file);
    fs.rmdirSync(dir);
  });
  const key = { vin: "TMBJJ7NE0J0123456", source_db: "caroffice-anonymized-asking" };
  const old = { ...key, price: 310000 };
  const other = { ...old, source_db: "caroffice-anonymized-sold" };
  assert.deepEqual(repair.missing([key]).missing, [0]);
  assert.deepEqual(normal.upsert([{ ...key, price: 330000 }]), { upserted: 1, rejected: 0 });
  assert.deepEqual(repair.upsert([old, other, other, null, { ...old, vin: key.vin + "9" }], true),
    { upserted: 1, skipped: 2, rejected: 2 });
  const before = db.pragma("data_version", { simple: true });
  assert.deepEqual(repair.upsert([old, other], true), { upserted: 0, skipped: 2, rejected: 0 });
  assert.equal(db.pragma("data_version", { simple: true }), before);
  assert.deepEqual(db.prepare("SELECT price FROM vehicle_app ORDER BY source_db").pluck().all(), ["330000", "310000"]);
  assert.deepEqual(normal.upsert([old], false), { upserted: 1, rejected: 0 });
  assert.equal(db.prepare("SELECT price FROM vehicle_app WHERE source_db = ?").pluck().get(key.source_db), "310000");
});

test("HTTP ingest endpoint rejects a wrong key and accepts the shared key", { timeout: 15000 }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "carprice-http-ingest-"));
  const dbPath = path.join(root, "vehicles_ai.db");
  const bootstrap = initVehicleIngestDb(dbPath);
  bootstrap.close();
  const port = await freePort();
  const child = spawn(process.execPath, [path.resolve("server.js")], {
    cwd: path.resolve("."),
    env: {
      ...process.env,
      BIND_ADDRESS: "127.0.0.1",
      PORT: String(port),
      VEHICLES_DB_PATH: dbPath,
      SQLITE_PATH: path.join(root, "vin-cache.db"),
      VEHICLE_INGEST_API_KEY: "shared-secret",
    },
    windowsHide: true,
    stdio: "ignore",
  });
  const record = {
    vin: "TMBJJ7NE0J0123456",
    brand: "Skoda",
    model: "Octavia",
    year: 2020,
    source_db: "caroffice-anonymized-asking",
    price: 400000,
  };
  try {
    let ready = false;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const probe = await requestJson(port, "Bearer wrong", [record]);
      if (probe.status === 401) {
        ready = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(ready, true);
    const denied = await requestJson(port, "Bearer wrong", [record]);
    assert.equal(denied.status, 401);
    const key = { vin: record.vin, source_db: record.source_db };
    const auth = "Bearer shared-secret";
    const check = (body, authorization = auth) => postJson(port, authorization, "/vehicle-ai/missing", body);
    const fill = (authorization = auth) => postJson(port, authorization, "/vehicle-ai/restore", { records: [{ ...record, price: 420000 }] });
    const forbidden = await check({ keys: [key] }, "Bearer wrong");
    assert.equal(forbidden.status, 401);
    assert.equal(forbidden.cacheControl, "no-store");
    assert.equal((await fill("Bearer wrong")).status, 401);
    for (const body of [{}, { keys: [] }, { keys: [record] }, { keys: [key], records: [record] }]) {
      const bad = await check(body);
      assert.equal(bad.status, 400);
      assert.equal(bad.cacheControl, "no-store");
      assert.ok(!JSON.stringify(bad.body).includes(record.vin));
      assert.ok(!JSON.stringify(bad.body).includes(String(record.price)));
    }
    for (const body of [{}, { records: [] }, { records: [record], only_missing: false }]) assert.equal((await postJson(port, auth, "/vehicle-ai/restore", body)).status, 400);
    const absent = await check({ keys: [key] });
    assert.equal(absent.status, 200);
    assert.equal(absent.cacheControl, "no-store");
    assert.deepEqual(absent.body, { ok: true, checked: 1, missing: [0] });
    assert.deepEqual((await fill()).body, { ok: true, upserted: 1, rejected: 0, skipped: 0 });
    const accepted = await requestJson(port, "Bearer shared-secret", [record]);
    assert.equal(accepted.status, 200);
    assert.deepEqual(accepted.body, { ok: true, upserted: 1, rejected: 0 });
    assert.deepEqual((await fill()).body, { ok: true, upserted: 0, rejected: 0, skipped: 1 });
    assert.deepEqual((await check({ keys: [key] })).body, { ok: true, checked: 1, missing: [] });
    const lookupDenied = await lookupJson(port, "Bearer wrong", record.vin);
    assert.equal(lookupDenied.status, 401);
    const lookupAccepted = await lookupJson(port, "Bearer shared-secret", record.vin);
    assert.equal(lookupAccepted.status, 200);
    assert.equal(lookupAccepted.body.vehicle.vin, record.vin);
    assert.equal(lookupAccepted.body.vehicle.brand, "Skoda");
    assert.ok(!("price" in lookupAccepted.body.vehicle));
    assert.ok(!("mileage" in lookupAccepted.body.vehicle));
    const comps = await getJson(port, "/comps?brand=Skoda&model=Octavia&year=2020&limit=5");
    assert.equal(comps.status, 200);
    assert.deepEqual(comps.body, [], "Private observations without a public URL are excluded");
    const db = new Database(dbPath, { readonly: true, fileMustExist: true });
    try {
      const stored = db.prepare("SELECT price, source_db FROM vehicle_app WHERE vin = ?").get(record.vin);
      assert.equal(Number(stored?.price), record.price);
      assert.equal(stored?.source_db, record.source_db);
    } finally {
      db.close();
    }
  } finally {
    if (child.exitCode === null) child.kill("SIGTERM");
    await Promise.race([
      new Promise((resolve) => child.once("exit", resolve)),
      new Promise((resolve) => setTimeout(resolve, 2000)),
    ]);
    if (child.exitCode === null) child.kill("SIGKILL");
    fs.rmSync(root, { recursive: true, force: true });
  }
});
