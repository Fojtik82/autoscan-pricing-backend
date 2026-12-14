import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { initVehicleDb } from './price_db.js';
import { foldVariant } from './vehicle_variant.js';

const policy = { market: 'CZ', car_price_policy: 'car_evidence_v1', exact_year: true };
const scenic = { ...policy, brand: 'Renault', model: 'Scénic', year: 2018, fuel: 'Nafta',
  motor: '1.5 dCi', kw: 81, transmission: 'Manuál', drive: 'Přední', mileageKm: 220000 };
const gl = { ...policy, brand: 'Mercedes-Benz', model: 'GL 450', year: 2008,
  fuel: 'Benzín', kw: 250, transmission: 'Automat', drive: '4x4' };
const caddy = { ...policy, brand: 'Volkswagen', model: 'Caddy', year: 2020,
  indicative_without_powertrain: true };
const sauto = id => 'https://www.sauto.cz/osobni/detail/renault/scenic/' + id;
const bazos = id => 'https://auto.bazos.cz/inzerat/' + id + '/scenic.php';

function fixture(t, spec, rows) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'carprice-evidence-'));
  const file = path.join(dir, 'vehicles.db');
  const db = new Database(file);
  let api;
  t.after(() => {
    api?.close();
    if (db.open) db.close();
    fs.unlinkSync(file);
    fs.rmdirSync(dir);
  });
  const columns = ['brand', 'model', 'year', 'mileage', 'fuel', 'motor', 'price', 'transmission', 'drive',
    'source_url', 'source_db', 'title', 'kw', 'brand_norm', 'model_norm', 'fuel_norm',
    'transmission_norm', 'drive_norm', 'motor_norm', 'trim_norm', 'vin', 'is_active',
    'last_seen_at', 'last_checked_at', 'missing_checks'];
  db.exec('CREATE TABLE vehicle_app (' + columns.join(',') + ')');
  const insert = db.prepare('INSERT INTO vehicle_app VALUES (' + columns.map(k => '@' + k).join(',') + ')');
  const now = new Date().toISOString();
  rows.forEach((patch, index) => {
    const row = {
      brand: spec.brand, model: spec.model, year: spec.year, mileage: 220000 + index * 100,
      fuel: spec.fuel ?? 'Nafta', motor: spec.motor ?? '', price: 180000 + index * 10000,
      transmission: spec.transmission ?? '', drive: spec.drive ?? '', kw: spec.kw ?? 75,
      source_db: 'sauto', source_url: sauto(210000001 + index), trim_norm: '', vin: null,
      is_active: 1, last_seen_at: now, last_checked_at: now, missing_checks: 0, ...patch,
    };
    for (const key of ['brand', 'model', 'fuel', 'transmission', 'drive', 'motor']) {
      row[key + '_norm'] ??= foldVariant(row[key]);
    }
    row.title ??= [row.brand, row.model, row.motor].join(' ');
    insert.run(row);
  });
  db.close();
  api = initVehicleDb(file);
  return overrides => api.estimatePrice({ ...spec, ...overrides });
}

function assertEvidence(result, count, window, low, high) {
  assert.equal(result.found, false);
  assert.equal(result.price_czk, null);
  assert.equal(result.count, count);
  assert.equal(result.matching.year_window, window);
  assert.equal(result.evidence?.kind, count === 1 ? 'listing' : 'range');
  assert.equal(result.evidence.low_czk, low);
  assert.equal(result.evidence.high_czk, high);
}

function assertUnavailable(result) {
  assert.equal(result.found, false);
  assert.equal(result.price_czk, null);
  assert.ok(result.evidence == null);
}

test('three or four exact-year matches take priority, with low confidence', t => {
  for (const count of [3, 4]) {
    const exact = [{ motor: '1.5DCi', drive: 'Pohon předních kol', drive_norm: 'fwd' },
      { model: 'Mégane Scénic' }, {}, {}].slice(0, count);
    const estimate = fixture(t, scenic, [...exact, { year: 2017 }, { year: 2019 }, { year: 2020 }]);
    const result = estimate();
    assert.equal(result.found, true);
    assert.equal(result.count, count);
    assert.equal(result.matching.year_window, 0);
    assert.equal(result.matching.confidence, 'low');
    assert.ok(result.evidence == null);
  }
});

test('expand one year before two, stay inside the generation and preserve engine and body', t => {
  for (const window of [1, 2]) {
    const estimate = fixture(t, scenic, [
      {}, { year: 2017 }, { year: 2018 + window },
      ...(window === 1 ? [{ year: 2020 }] : []),
      { year: 2016 }, { year: 2017, model: 'Grand Scénic' }, { year: 2018, motor: '1.6 dCi' },
      { year: 2019, fuel: 'Benzín', motor: '1.5 TCe' }, { year: 2017, transmission: 'Automat' },
    ]);
    const result = estimate();
    assert.equal(result.found, true);
    assert.equal(result.count, 3);
    assert.equal(result.matching.year_window, window);
    assert.equal(result.matching.confidence, 'low');
    assertUnavailable(estimate({ car_price_policy: undefined }));
    assertUnavailable(estimate({ motor: '' }));
  }
});

test('one or two verified ads provide asking prices only for opted-in estimates', t => {
  for (const count of [1, 2]) {
    const estimate = fixture(t, scenic, [{ price: 210000 }, { price: 190000 }].slice(0, count));
    assertEvidence(estimate(), count, 0, count === 1 ? 210000 : 190000, 210000);
    assertUnavailable(estimate({ car_price_policy: undefined }));
    assertUnavailable(estimate({ car_price_policy: 'unknown' }));
  }
});

test('GL 450 gasoline can use nearby years without accepting CDI, GL 500, GLK, LPG or 2006', t => {
  const estimate = fixture(t, gl, [
    { year: 2007, brand_norm: 'mercedes-benz', model: 'GL', title: 'Mercedes GL450', price: 299000 },
    { year: 2009, model: 'GL 450', price: 315000 },
    { year: 2006 }, { model: 'GL 500' }, { model: 'GLK 450' }, { model: 'GL 450 CDI' },
    { fuel: 'LPG' }, { fuel: 'Nafta' }, { model: 'GL', motor: '250 kW' },
  ]);
  assertEvidence(estimate(), 2, 1, 299000, 315000);
  assertEvidence(estimate({ model: 'GL', motor: '450' }), 2, 1, 299000, 315000);
});

test('a GL with a split 450 engine label cannot admit a GL 550 or GLE', t => {
  const estimate = fixture(t, gl, [
    { brand: 'Mercedes', model: 'GL', motor: '450 4MATIC / 250 kW', price: 295000 },
    { model: 'GL550', motor: '450 kW' },
    { model: 'GLE 450', motor: '450' },
  ]);
  assertEvidence(estimate({ model: 'GL', motor: '450' }), 1, 0, 295000, 295000);
});

test('identical Sportage drive labels share a sample, without blending hybrid types', t => {
  const sportage = { ...policy, brand: 'Kia', model: 'Sportage', year: 2023,
    fuel: 'MHEV', motor: '1.6 CRDi', kw: 100, drive: 'Přední', transmission: 'Automat' };
  const estimate = fixture(t, sportage, [
    { drive_norm: 'fwd' }, { drive: 'FWD' }, { drive: 'Pohon předních kol' },
    { drive: 'RWD' }, { drive: '4x4' }, { fuel: 'PHEV' }, { fuel: 'HEV' },
  ]);
  assert.equal(estimate().count, 3);
  assert.equal(estimate().found, true);
  assert.deepEqual(estimate({ drive: 'fwd' }), estimate());
  assert.equal(estimate({ fuel: 'Hybrid' }).price_estimate_not_found_reason, 'powertrain_unconfirmed');
});

test('canonical URL, VIN and cross-portal duplicates cannot create a third comparable', t => {
  const vin = 'VF1RFA00012345678';
  const duplicates = [
    [{ source_url: sauto(210000001) }, { source_url: sauto(210000001) + '?ref=search' }],
    [{ vin }, { vin, source_db: 'bazos', source_url: bazos(190000001) }],
    [{ mileage: 217000, price: 192000 }, { mileage: 217000, price: 192000,
      source_db: 'bazos', source_url: bazos(190000002) }],
  ];
  for (const pair of duplicates) {
    const result = fixture(t, scenic, [...pair, { price: 212000 }])();
    assert.equal(result.found, false);
    assert.equal(result.price_czk, null);
    assert.equal(result.count, 2);
    assert.equal(result.evidence?.kind, 'range');
    assert.ok(!JSON.stringify(result).includes(vin));
  }
});

test('unverified or distant ads never become single-offer evidence', t => {
  for (const patch of [
    { mileage: 95000 }, { mileage: null }, { motor: '1.6 dCi' }, { transmission: 'Automat' },
    { drive: '4x4' }, { model: 'Grand Scénic' }, { year: 2016 },
  ]) assertUnavailable(fixture(t, scenic, [patch])());
  const partial = fixture(t, scenic, [{ transmission: '', drive: '' }]);
  assertUnavailable(partial({ comparison_policy: 'annotated_missing_specs_v1' }));
});

test('Caddy with unspecified powertrain still needs three offers for an indicative result', t => {
  const rows = [{ fuel: 'Nafta' }, { fuel: 'Benzín' }, { fuel: 'Nafta' }];
  for (const count of [1, 2]) assertUnavailable(fixture(t, caddy, rows.slice(0, count))());
  // Consensus among two ads must not become explicit fuel on a later pass.
  const inferred = fixture(t, caddy, [{ motor: '2.0' }, { motor: '2.0' }]);
  assertUnavailable(inferred({ motor: '2.0' }));
  const history = fixture(t, caddy, [{}, {}, { is_active: 0 }])();
  assert.equal(history.found, true);
  assert.equal(history.matching.powertrain_inferred, true);
  assert.equal(history.matching.powertrain_unspecified, true);
  const result = fixture(t, caddy, rows)();
  assert.equal(result.found, true);
  assert.equal(result.count, 3);
  assert.equal(result.matching.confidence, 'low');
  assert.equal(result.matching.powertrain_unspecified, true);
  assert.ok(result.evidence == null);
});
