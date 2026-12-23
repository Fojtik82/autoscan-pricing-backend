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
    'last_seen_at', 'last_checked_at', 'missing_checks', 'engine_ccm', 'engine_l'];
  db.exec('CREATE TABLE vehicle_app (' + columns.join(',') + ')');
  const insert = db.prepare('INSERT INTO vehicle_app VALUES (' + columns.map(k => '@' + k).join(',') + ')');
  const now = new Date().toISOString();
  const populate = db.transaction(() => rows.forEach((patch, index) => {
    const row = {
      brand: spec.brand, model: spec.model, year: spec.year, mileage: 220000 + index * 100,
      fuel: spec.fuel ?? 'Nafta', motor: spec.motor ?? '', price: 180000 + index * 10000,
      transmission: spec.transmission ?? '', drive: spec.drive ?? '', kw: spec.kw ?? 75,
      source_db: 'sauto', source_url: sauto(210000001 + index), trim_norm: '', vin: null,
      is_active: 1, last_seen_at: now, last_checked_at: now, missing_checks: 0,
      engine_ccm: null, engine_l: null, ...patch,
    };
    for (const key of ['brand', 'model', 'fuel', 'transmission', 'drive', 'motor']) {
      row[key + '_norm'] ??= foldVariant(row[key]);
    }
    row.title ??= [row.brand, row.model, row.motor].join(' ');
    insert.run(row);
  }));
  populate();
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

test('opt-in exposes exactly the 120 priced offers, without leaking private or browsing-only data', t => {
  const rows = Array.from({ length: 122 }, (_, i) => ({
    price: 180000 + i * 1000,
    source_url: i >= 119 ? bazos(220000000 + i) : sauto(210000001 + i),
  }));
  rows[0].vin = 'TMBABCDE123456789';
  rows[0].title = 'Renault Scenic 1.5 dCi confidential';
  rows[0].source_url += '?contact=private#tracking';
  rows[1].source_url = 'https://unknown.example/private';
  rows[2].source_url = 'javascript:alert(1)';
  rows[3].source_url = 'https://user:pass@www.sauto.cz/osobni/detail/renault/scenic/111';
  const estimate = fixture(t, scenic, rows);
  const original = estimate();
  assert.equal(original.found, true);
  assert.equal(original.count, 120);
  assert.ok(!('comparables' in original));
  assert.deepEqual(estimate({ include_comparables: 'true' }), original);
  const { comparables, ...rest } = estimate({ include_comparables: true });
  assert.deepEqual(rest, original);
  assert.equal(comparables.length, original.count);
  assert.deepEqual(comparables.map(row => row.price_czk), rows.slice(0, 120).map(row => row.price));
  assert.deepEqual(comparables.map(row => row.source).filter(id => id !== 'sauto'), ['bazos']);
  assert.equal(comparables.at(-1).url, bazos(220000119));
  assert.ok(comparables.every(row => row.active === true));
  assert.deepEqual(comparables.slice(0, 4).map(row => row.url), [sauto(210000001), null, null, null]);
  assert.deepEqual(Object.keys(comparables[0]).sort(), [
    'active', 'brand', 'drive', 'fuel', 'kw', 'mileage', 'model', 'motor', 'price_czk',
    'source', 'transmission', 'url', 'year',
  ]);
  assert.doesNotMatch(JSON.stringify(comparables), /TMBABCDE|confidential|private|tracking|user:pass/);
});

test('one and two offer evidence retains the original records and omits inactive links', t => {
  for (const n of [1, 2]) {
    const estimate = fixture(t, scenic, [{ is_active: 0 }, {}].slice(0, n));
    const { comparables, ...original } = estimate({ include_comparables: true });
    assert.deepEqual(original, estimate());
    assertEvidence(original, n, 0, 180000, n === 1 ? 180000 : 190000);
    assert.equal(comparables.length, n);
    assert.equal(comparables.find(row => !row.active).url, null);
    if (n === 2) assert.equal(comparables.find(row => row.active).url, sauto(210000002));
  }
});

const cx7 = { ...policy, brand: 'MAZDA', model: 'Cx 7', year: 2009, mileage: 0,
  fuel: 'Nafta', powertrain: 'diesel', motor: '2.2', kw: 127 };
const cx7History = [
  { motor: '2.2 CD / 2 184 ccm / 127 kW', engine_ccm: '2184', engine_l: '2.2', price: 94900, is_active: 0 },
  { model: 'CX-7', motor: '2.2D 127KW 4x4', title: 'Mazda CX-7,2.2D STK 5.2027', price: 89990, is_active: 0 },
];
const cx7MissingSize = { model: 'CX-7', motor: '127 kW / Diesel', title: 'Mazda CX-7 4x4',
  kw: '127', fuel: 'Diesel', price: 58000 };

test('CX-7 2.2D uses a verified 127 kW diesel only to complete the exact-year sample', t => {
  const estimate = fixture(t, cx7, [...cx7History, cx7MissingSize,
    { fuel: null, motor: '127 kW', title: 'Mazda CX-7 2,2 127kW', price: 95000 }]);
  for (const car_price_policy of [policy.car_price_policy, undefined]) {
    const result = estimate({ car_price_policy });
    assert.equal(result.found, true);
    assert.equal(result.count, 3);
    assert.equal(result.price_czk, 90000);
    assert.equal(result.matching.engine_applied, true);
    assert.equal(result.matching.engine_inferred_count, 1);
    assert.equal(result.matching.historical_fallback, true);
    assert.equal(result.matching.year_window, 0);
    assert.equal(result.matching.confidence, 'low');
    assert.equal(result.matching.powertrain, 'diesel');
  }
  for (const filter of [{ drive: '4x4' }, { transmission: 'Manuál' }, { trim: 'Sport' },
    { mileage: 20000 }, { kw: 128 }, { kw: null }, { motor: '2.3' }, { fuel: 'Benzín' }]) {
    assert.equal(estimate(filter).found, false);
  }
});

test('CX-7 respects explicit displacement, conflicting text, model, fuel and exact power', t => {
  const invalid = [{ model: 'CX-70' }, { title: 'Mazda CX-70' }, { year: 2010 }, { fuel: 'Nafta / Benzín' },
    { fuel: 'Benzín' }, { fuel: '' }, { kw: 128 }, { kw: '127.5' }, { title: 'Mazda CX-7 120 kW' },
    { motor: '2,3T 127kW' }, { motor: '2.0' }, { title: 'CX7 2.2 / 2 261 ccm' },
    { engine_ccm: 2261 }, { engine_l: 2.3 }, { title: 'CX7 LPG' }, { title: 'CX7 Benzín' }];
  const estimate = fixture(t, cx7, [...cx7History, ...invalid.map(row => ({ ...cx7MissingSize, ...row }))]);
  assertEvidence(estimate(), 2, 0, 89990, 94900);
  assertUnavailable(estimate({ car_price_policy: undefined }));
});

test('CX-7 prefers three direct sizes and never counts a duplicate or an inferred fuel', t => {
  const direct = { ...cx7MissingSize, engine_ccm: 2184, price: 85000 };
  const estimate = fixture(t, cx7, [...cx7History, direct, cx7MissingSize]);
  assert.equal(estimate().count, 3);
  assert.equal(estimate().matching.engine_inferred_count, undefined);
  const duplicate = fixture(t, cx7, [...cx7History,
    { ...cx7MissingSize, source_url: sauto(210000001) }]);
  assertEvidence(duplicate(), 2, 0, 89990, 94900);
  assertUnavailable(duplicate({ car_price_policy: undefined }));
  const active = fixture(t, cx7, [{}, {}, cx7MissingSize]);
  assert.equal(active({ fuel: '', powertrain: '' }).found, false);
  assert.equal(active({ model: 'CX-7', motor: '2,2' }).matching.confidence, 'low');
  assert.equal(active({ engine_ccm: 2261 }).found, false);
});

test('CX-7 rejects incompatible engines before the candidate limit', t => {
  const incorrect = Array.from({ length: 5000 }, () => ({ kw: 125, motor: '2.2' }));
  const estimate = fixture(t, cx7, [...incorrect, ...cx7History, cx7MissingSize]);
  assert.equal(estimate().price_czk, 90000);
});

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
