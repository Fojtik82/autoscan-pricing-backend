import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import { initVehicleDb, ensurePriceLookupIndexes } from "./price_db.js";

test("price estimates and comps exclude inactive rows", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "carprice-active-filter-"));
  const dbPath = path.join(directory, "vehicles.db");
  const db = new Database(dbPath);
  db.exec(`
    CREATE TABLE vehicle_app (
      brand TEXT, model TEXT, year TEXT, mileage TEXT, fuel TEXT, motor TEXT,
      price TEXT, transmission TEXT, drive TEXT, source_url TEXT, source_db TEXT,
      title TEXT, kw TEXT, brand_norm TEXT, model_norm TEXT, fuel_norm TEXT,
      transmission_norm TEXT, drive_norm TEXT, motor_norm TEXT, trim_norm TEXT,
      is_active INTEGER
    )
  `);
  const insert = db.prepare(`
    INSERT INTO vehicle_app VALUES (
      'Skoda', 'Octavia', '2020', '100000', 'Benzin', '1.5 TSI', ?,
      'manual', 'Predni', ?, 'sauto_1den', 'Skoda Octavia', '110',
      'skoda', 'octavia', 'benzin', 'manual', 'fwd', '1 5 tsi', '', ?
    )
  `);
  insert.run("100000", "https://www.sauto.cz/osobni/detail/skoda/octavia/210000001", 1);
  insert.run("200000", "https://www.sauto.cz/osobni/detail/skoda/octavia/210000002", 1);
  insert.run("300000", "https://www.sauto.cz/osobni/detail/skoda/octavia/210000003", 1);
  insert.run("5000000", "https://www.sauto.cz/osobni/detail/skoda/octavia/210000004", 0);
  insert.run("6000000", "https://www.sauto.cz/osobni/detail/skoda/octavia/210000005", 0);
  insert.run("7000000", "https://www.sauto.cz/osobni/detail/skoda/octavia/210000006", 0);
  db.close();

  const vehicleDb = initVehicleDb(dbPath);
  const input = { brand: "Skoda", model: "Octavia", year: 2020, fuel: "benzin" };
  const estimate = vehicleDb.estimatePrice(input);
  assert.equal(estimate.found, true);
  assert.equal(estimate.count, 3);
  assert.equal(estimate.price_czk, 200000);
  assert.deepEqual(
    vehicleDb.findComps(input, 10).map((vehicle) => vehicle.price_czk).sort((a, b) => a - b),
    [100000, 200000, 300000],
  );
  assert.deepEqual(vehicleDb.health(), {
    ok: true,
    path: path.resolve(dbPath),
    table: "vehicle_app",
    count: 6,
    active_count: 3,
    inactive_count: 3,
    active_filter: true,
  });
  vehicleDb.close();
  fs.rmSync(directory, { recursive: true, force: true });
});

test('SQLite TEXT prices with zero decimal places keep the same CZK value in estimates and listings', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'carprice-price-text-'));
  const file = path.join(directory, 'vehicles.db');
  const db = new Database(file);
  let api;
  t.after(() => {
    api?.close();
    if (db.open) db.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  db.exec('CREATE TABLE vehicle_app (brand, model, year, mileage, fuel, motor, price TEXT, '
    + 'transmission, drive, source_url, source_db, title, kw, brand_norm, model_norm, fuel_norm, '
    + 'transmission_norm, drive_norm, motor_norm, trim_norm, is_active, last_seen_at, last_checked_at, missing_checks)');
  const insert = db.prepare("INSERT INTO vehicle_app VALUES ('Skoda', 'Octavia', 2023, 50000, 'Benzin', "
    + "'1.5 TSI', ?, 'manual', 'Predni', ?, 'sportovnivozy', 'Skoda Octavia', 110, 'skoda', 'octavia', "
    + "'benzin', 'manual', 'fwd', '1 5 tsi', '', 1, ?, ?, 0)");
  const now = new Date().toISOString();
  // The niche importer binds JS numbers. SQLite stores this as '819000.0' in TEXT.
  const raw = [819000, '620000.00', '819.000', '789 000 Kč', '695000', '9000.0', '20000001.00'];
  raw.forEach((value, i) => insert.run(value, 'https://www.sportovnivozy.cz/' + (501 + i) + '-skoda-octavia', now, now));
  assert.equal(db.prepare('SELECT price FROM vehicle_app WHERE rowid=1').get().price, '819000.0');
  db.close();
  api = initVehicleDb(file);
  const input = { brand: 'Skoda', model: 'Octavia', year: 2023, exact_year: true, fuel: 'Benzin' };
  const { comparables, ...estimate } = api.estimatePrice({ ...input, include_comparables: true });
  const prices = rows => rows.map(row => row.price_czk).sort((a, b) => a - b);
  const expected = [620000, 695000, 789000, 819000, 819000];
  assert.deepEqual(prices(comparables), expected);
  assert.deepEqual(prices(api.findComps(input)), expected);
  assert.equal(estimate.count, expected.length);
  assert.equal(estimate.price_czk, 789000);
  assert.equal(estimate.high_czk, 819000);
  assert.deepEqual(estimate, api.estimatePrice(input));
});

test('exact-year estimates never widen the year or borrow adjacent-year prices', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'carprice-exact-year-'));
  const file = path.join(directory, 'vehicles.db');
  const db = new Database(file);
  db.exec(`CREATE TABLE vehicle_app (
    brand, model, year, mileage, fuel, motor, price, transmission, drive,
    source_url, source_db, title, kw, brand_norm, model_norm, fuel_norm,
    transmission_norm, drive_norm, motor_norm, trim_norm, is_active)`);
  const insert = db.prepare(`INSERT INTO vehicle_app VALUES (
    'Skoda','Octavia',?,'100000','Benzin','1.5 TSI',?,'manual','Predni',?,
    'sauto','Skoda Octavia','110','skoda','octavia','benzin','manual','fwd','1 5 tsi','',1)`);
  let id = 210000000;
  for (const year of [2016, 2017, 2018, 2019, 2020]) {
    for (const price of year === 2018 ? [270000, 280000, 290000] : [900000, 950000, 990000, 1000000, 1100000, 1200000]) {
      insert.run(String(year), String(price), `https://www.sauto.cz/osobni/detail/skoda/octavia/${++id}`);
    }
  }
  db.close();
  const api = initVehicleDb(file);
  t.after(() => { api.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  const input = { brand: 'Skoda', model: 'Octavia', year: 2018, fuel: 'Benzin', exact_year: true };
  const result = api.estimatePrice(input);
  assert.equal(result.found, true);
  assert.equal(result.price_czk, 280000);
  assert.equal(result.count, 3);
  assert.equal(result.matching.year_window, 0);
  assert.equal(result.used_filters.yearWindow, 0);
  assert.ok(api.findComps(input, 5000).every(row => row.year === 2018));
  const absent = api.estimatePrice({ ...input, year: 2021 });
  assert.equal(absent.found, false);
  assert.equal(absent.count, 0);
  assert.equal(absent.matching.year_window, 0);
});

test('Renault Megane Scenic and Scenic share comparables, separate from Grand Scenic', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'carprice-scenic-alias-'));
  const file = path.join(directory, 'vehicles.db');
  const db = new Database(file);
  db.exec(`CREATE TABLE vehicle_app (
    brand, model, year, mileage, fuel, motor, price, transmission, drive,
    source_url, source_db, title, kw, brand_norm, model_norm, fuel_norm,
    transmission_norm, drive_norm, motor_norm, trim_norm, is_active)`);
  const insert = db.prepare(`INSERT INTO vehicle_app VALUES (
    'Renault',?,'2009','210000','Nafta','1.5 dCi',?,'manual','Predni',?,
    'sauto',?,'78','renault',?,'diesel','manual','fwd','1 5 dci','',1)`);
  const listings = [
    ['Scenic', 'scenic', 'Renault Scénic 1.5 dCi', 60000],
    ['Megane Scenic', 'megane scenic', 'Renault Mégane Scénic 1.5 dCi', 65000],
    ['Megane', 'megane', 'Renault Mégane Scénic 1.5 dCi', 70000],
    ['GrandScenic', 'grandscenic', 'Renault GrandScénic 1.5 dCi', 90000],
    ['Grand Scenic', 'grand scenic', 'Renault Grand Scénic 1.5 dCi', 95000],
    ['Scenic', 'scenic', 'Renault Grand Scénic 1.5 dCi', 100000],
    ['Megane', 'megane', 'Renault Mégane 1.5 dCi', 20000],
  ];
  listings.forEach(([model, modelNorm, title, price], index) => {
    insert.run(model, String(price), `https://www.sauto.cz/detail/${index}`, title, modelNorm);
  });
  db.close();

  const api = initVehicleDb(file);
  t.after(() => { api.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  const base = { brand: 'Renault', year: 2009, fuel: 'nafta', exact_year: true };
  for (const [model, prices] of [
    ['Mégane Scénic', [60000, 65000, 70000]],
    ['Scenic', [60000, 65000, 70000]],
    ['Grand Scénic', [90000, 95000, 100000]],
  ]) {
    const input = { ...base, model };
    const estimate = api.estimatePrice(input);
    assert.equal(estimate.found, true, model);
    assert.equal(estimate.count, prices.length, model);
    assert.equal(estimate.price_czk, prices[1], model);
    assert.deepEqual(api.findComps(input).map(row => row.price_czk).sort((a, b) => a - b), prices);
  }
});


test('missing powertrain returns indicative range, preserves explicit fuel and exact year', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'indicative-price-'));
  const file = path.join(dir, 'vehicles.db');
  const db = new Database(file);
  db.exec(`CREATE TABLE vehicle_app (
    brand, model, year, mileage, fuel, motor, price, transmission, drive,
    source_url, source_db, title, kw, brand_norm, model_norm, fuel_norm,
    transmission_norm, drive_norm, motor_norm, trim_norm, is_active)`);
  const insert = db.prepare(`INSERT INTO vehicle_app VALUES (
    'Volkswagen','Touran',?,'220000',?,'',?,'manual','Predni',?,
    'sauto','Volkswagen Touran','100','volkswagen','touran',?,'manual','fwd','','',1)`);
  let id = 210000000;
  for (const [fuel, price] of [['Benzin',80000],['Nafta',100000],['Nafta',120000]]) {
    insert.run('2007',fuel,price,`https://www.sauto.cz/osobni/detail/vw/touran/${++id}`,fuel);
  }
  insert.run('2008','Benzin',900000,'https://www.sauto.cz/osobni/detail/vw/touran/210000004','benzin');
  ensurePriceLookupIndexes(db);
  const plan = db.prepare(`EXPLAIN QUERY PLAN SELECT * FROM vehicle_app
    WHERE (brand_norm = ? OR lower(brand) = ?) AND CAST(year AS INTEGER) BETWEEN ? AND ?`)
    .all('volkswagen','volkswagen',2007,2007).map(r=>r.detail).join(' ');
  assert.match(plan, /carprice_brand_year/);
  assert.match(plan, /carprice_raw_brand_year/);
  assert.doesNotMatch(plan, /SCAN vehicle_app/);
  db.close();
  const api = initVehicleDb(file);
  t.after(()=>{api.close();fs.rmSync(dir,{recursive:true,force:true});});
  const input = {brand:'Volkswagen',model:'Touran',year:2007,exact_year:true,indicative_without_powertrain:true};
  const result = api.estimatePrice(input);
  assert.equal(result.found,true);
  assert.equal(result.count,3);
  assert.equal(result.price_czk,100000);
  assert.equal(result.low_czk,80000);
  assert.equal(result.high_czk,120000);
  assert.equal(result.matching.powertrain_unspecified,true);
  assert.equal(result.matching.confidence,'low');
  assert.equal(api.estimatePrice({...input,fuel:'Benzin'}).found,false);
  assert.equal(api.estimatePrice({...input,fuel:'Hybrid'}).found,false);
  assert.equal(api.estimatePrice({...input,year:2010}).found,false);
});
