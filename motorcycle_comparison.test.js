import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import Database from 'better-sqlite3';
import { initVehicleDb } from './price_db.js';
import { MOTORCYCLE_COMPARISON_POLICY, MOTORCYCLE_TWO_EXACT_POLICY, isMotorcycleListing,
  matchesMotorcycleModel, supportsMotorcycleComparison, supportsTwoExactMotorcycleComparables } from './motorcycle_comparison.js';

const fold = value => String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const input = { brand: 'HONDA', model: 'Vt600', year: 2001, exact_year: true,
  supported_comparison_policies: [MOTORCYCLE_COMPARISON_POLICY] };

function fixture(t, rows) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'carprice-motorcycles-'));
  const file = path.join(directory, 'vehicles.db');
  const db = new Database(file);
  const columns = ['brand', 'model', 'year', 'mileage', 'fuel', 'motor', 'price', 'transmission', 'drive',
    'source_url', 'source_db', 'title', 'kw', 'brand_norm', 'model_norm', 'fuel_norm', 'transmission_norm',
    'drive_norm', 'motor_norm', 'trim_norm', 'body', 'is_active', 'last_seen_at', 'last_checked_at', 'missing_checks', 'vin'];
  db.exec('CREATE TABLE vehicle_app (' + columns.join(',') + ')');
  const insert = db.prepare('INSERT INTO vehicle_app VALUES (' + columns.map(() => '?').join(',') + ')');
  const now = new Date().toISOString();
  rows.forEach((row, index) => {
    const value = { brand: 'Honda', model: 'VT 600 Shadow', year: '2001', price: String(50000 + index * 10000),
      title: 'Honda VT 600 Shadow', source_url: `https://motorky.bazos.cz/inzerat/${210000000 + index}/honda-vt600.php`,
      source_db: 'bazos_motorky', is_active: 1, missing_checks: 0, last_seen_at: now, last_checked_at: now, ...row };
    for (const [field, raw] of [['brand_norm', 'brand'], ['model_norm', 'model'], ['fuel_norm', 'fuel'],
      ['motor_norm', 'motor'], ['transmission_norm', 'transmission'], ['drive_norm', 'drive']]) value[field] = fold(value[raw]);
    insert.run(...columns.map(column => value[column] ?? null));
  });
  db.close();
  const api = initVehicleDb(file);
  t.after(() => { api.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  return api;
}

test('model codes handle source separators and keep distinct displacements and suffixes separate', () => {
  for (const row of [['VT', '600 Shadow', 'Honda VT, 600 Shadow'], ['Shadow', '', 'Honda VT 600 C Shadow'],
    ['VT 600 Shadow', '', 'Honda Shadow'], ['VT600C', '', 'Honda VT600C']]) {
    assert.equal(matchesMotorcycleModel('VT600', ...row), true, JSON.stringify(row));
  }
  for (const row of [['VT750', '', 'Honda VT750 Shadow'], ['Shadow', '', 'Honda VT6000'],
    ['VT750', '', 'Honda VT600 bargain'], ['VTR600', '', 'Honda VTR600']]) {
    assert.equal(matchesMotorcycleModel('VT600', ...row), false, JSON.stringify(row));
  }
  assert.equal(matchesMotorcycleModel('R1250GS', 'R 1250 GS', '', 'BMW R 1250 GS Adventure'), true);
  assert.equal(matchesMotorcycleModel('XT660R', 'XT660Z', '', ''), false);
  assert.equal(matchesMotorcycleModel('Shadow', 'Shadow', '', ''), true);
  assert.equal(matchesMotorcycleModel('VT', 'VTX', '', ''), false);
  assert.equal(matchesMotorcycleModel('VT600', 'VT600 r.v. 2001'), true);
  assert.equal(matchesMotorcycleModel('MT07', 'MT07 35kW'), true);
  for (const alias of ['VT600', 'VT 600 Shadow', 'VT600C Shadow']) {
    assert.equal(matchesMotorcycleModel(alias, 'VT', '600 Shadow', '', 'Honda'), true);
    assert.equal(matchesMotorcycleModel(alias, 'Shadow', '', 'Honda VT600C Shadow', 'Honda'), true);
    assert.equal(matchesMotorcycleModel(alias, 'VT750', '', 'Honda VT750 Shadow', 'Honda'), false);
  }
});

test('classification requires motorcycle evidence and excludes car categories and other powersports', () => {
  assert.equal(isMotorcycleListing({ source_url: 'https://motorky.bazos.cz/inzerat/123/honda.php' }), true);
  assert.equal(isMotorcycleListing({ source_url: 'https://www.sauto.cz/osobni/detail/honda/vt600/123', body: 'Motorka' }), false);
  assert.equal(isMotorcycleListing({ source_url: 'https://motorky.bazos.cz/inzerat/123/honda.php', title: 'Honda ATV ctyrkolka' }), false);
  assert.equal(isMotorcycleListing({ source_url: 'https://example.com/123', source_db: 'motorcycle' }), false);
  assert.equal(isMotorcycleListing({ source_url: 'https://example.com/123', body: 'L3e' }), true);
  assert.equal(isMotorcycleListing({ source_url: 'https://example.com/123', body: 'L7e' }), false);
  assert.equal(isMotorcycleListing({ source_url: 'https://motorky.bazos.cz/inzerat/123/honda.php', title: 'Honda VT600 vodni chlazeni' }), true);
  assert.equal(isMotorcycleListing({ source_url: 'javascript:alert(1)', body: 'Motorka' }), false);
});

test('new matching is opt-in for both POST arrays and GET strings; legacy motorcycle requests stay strict', t => {
  for (const supported of [MOTORCYCLE_COMPARISON_POLICY, [MOTORCYCLE_COMPARISON_POLICY]]) {
    assert.equal(supportsMotorcycleComparison({ supported_comparison_policies: supported }), true);
  }
  assert.equal(supportsMotorcycleComparison({ comparison_policy: MOTORCYCLE_COMPARISON_POLICY }), true);
  assert.equal(supportsMotorcycleComparison({ vehicle_type: 'motorcycle' }), false);
  const api = fixture(t, [{}, {}, {}]);
  const legacy = { ...input, supported_comparison_policies: undefined, fuel: 'Benzin', kw: 29 };
  assert.equal(api.estimatePrice(legacy).found, false);
  assert.equal(api.findComps(legacy).length, 0);
  assert.equal(api.estimatePrice({ ...legacy, supported_comparison_policies: MOTORCYCLE_COMPARISON_POLICY }).found, true);
  assert.equal(api.findComps({ ...legacy, supported_comparison_policies: MOTORCYCLE_COMPARISON_POLICY }).length, 3);
});

test('motorcycles compare brand/model/year with missing or conflicting technical data; exact year stays exact', t => {
  const api = fixture(t, [
    { model: 'VT', motor: '600 Shadow / 583 ccm', title: 'Honda VT, 600 Shadow',
      source_url: 'https://www.sauto.cz/motorky/detail/honda/vt/123', source_db: 'sauto_motorky' },
    { model: 'Shadow', title: 'Honda VT 600 C', fuel: 'Diesel', kw: '999', mileage: 'invalid' },
    { model: 'VT 600 Shadow', source_url: 'https://www.motorkari.cz/motobazar/motorky/honda/honda-vt-600-shadow/123.html', source_db: 'motorkari_motorky' },
    { model: 'VT750', title: 'Honda VT750', price: '990000' },
    { model: 'VT6000', title: 'Honda VT6000', price: '990000' },
    { year: '2000', price: '990000' },
    { brand: 'Suzuki', price: '990000' },
    { price: '990000', is_active: 0 },
    { source_url: 'https://www.sauto.cz/ctyrkolky/detail/honda/vt600/456', price: '990000' },
  ]);
  const dirty = { ...input, fuel: 'Hybrid', motor: '1.4 TSI', modelDetail: 'Sport', kw: 1,
    transmission: 'automatic', drive: '4x4', mileage: 'not a mileage', comparison_policy: 'annotated_missing_specs_v1' };
  const result = api.estimatePrice(dirty);
  assert.equal(result.found, true);
  assert.equal(result.count, 3);
  assert.equal(result.price_czk, 60000);
  assert.equal(result.comparison_policy, MOTORCYCLE_COMPARISON_POLICY);
  assert.equal(result.matching.vehicle_type, 'motorcycle');
  assert.equal(result.matching.year_window, 0);
  for (const field of ['brand_applied', 'model_applied', 'year_applied']) assert.equal(result.matching[field], true);
  for (const field of ['powertrain_applied', 'engine_applied', 'trim_applied', 'power_applied', 'transmission_applied', 'drive_applied', 'mileage_applied']) assert.equal(result.matching[field], false, field);
  assert.equal(result.matching.year, 2001);
  const comps = api.findComps(dirty, 50);
  assert.equal(comps.length, 3);
  assert.ok(comps.every(row => row.year === 2001 && row.vehicle_type === 'motorcycle'));
  assert.deepEqual(comps.map(row => row.price_czk).sort((a, b) => a - b), [50000, 60000, 70000]);
  assert.equal(api.findComps({ ...dirty, mode: 'trend' }, 50).length, 3);
});

test('ambiguous models keep the car policy unless explicit type has positive motorcycle matches', t => {
  const api = fixture(t, [{}, {}, {}, { source_url: 'https://www.sauto.cz/osobni/detail/honda/vt600/456',
    model: 'VT600', fuel: 'Benzin', kw: '100', motor: '1.5 TSI', mileage: '100000', body: 'Motorka' }]);
  const dirty = { ...input, fuel: 'Diesel', kw: 1 };
  assert.equal(api.estimatePrice(dirty).found, false);
  assert.notEqual(api.estimatePrice(dirty).matching.vehicle_type, 'motorcycle');
  const explicit = api.estimatePrice({ ...dirty, vehicle_type: 'motorcycle' });
  assert.equal(explicit.found, true);
  assert.equal(explicit.count, 3);
  assert.equal(api.findComps({ ...dirty, vehicle_type: 'motorcycle' }).length, 3);
});

test('a caller cannot bypass strict car constraints with motorcycle flags', t => {
  const api = fixture(t, [0, 1, 2].map((id) => ({ brand: 'Skoda', model: 'Octavia', title: 'Skoda Octavia',
    source_url: `https://www.sauto.cz/osobni/detail/skoda/octavia/${id + 1}`, source_db: 'sauto',
    fuel: 'Benzin', motor: '1.5 TSI', kw: '110', mileage: '100000' })));
  const car = { brand: 'Skoda', model: 'Octavia', year: 2001, exact_year: true, fuel: 'Benzin', kw: 110 };
  assert.equal(api.estimatePrice(car).found, true);
  for (const query of [{ ...car, fuel: 'Diesel' }, { ...car, kw: 300 }, { ...car, motor: '2.0 TDI' },
    { ...car, drive: '4x4' }, { ...car, transmission: 'automatic' }, { ...car, mileage: 'invalid' }]) {
    const result = api.estimatePrice({ ...query, vehicle_type: 'motorcycle', comparison_policy: MOTORCYCLE_COMPARISON_POLICY });
    assert.equal(result.found, false, JSON.stringify(query));
    assert.notEqual(result.matching.vehicle_type, 'motorcycle');
  }
});

test('opt-in motorcycle comparables are deduplicated and preserve mixed active/historical status', t => {
  const api = fixture(t, [{}, {}, { is_active: 0 }, { source_url: 'https://motorky.bazos.cz/inzerat/210000000/honda-vt600.php' }]);
  const { comparables, ...original } = api.estimatePrice({ ...input, include_comparables: true });
  assert.deepEqual(original, api.estimatePrice(input));
  assert.equal(original.found, true);
  assert.equal(original.count, 3);
  assert.equal(comparables.length, original.count);
  assert.ok(comparables.every(row => row.vehicle_type === 'motorcycle' && row.source === 'bazos'));
  assert.equal(comparables.filter(row => row.active && row.url).length, 2);
  assert.equal(comparables.find(row => row.active === false).url, null);
});

test('motorcycle estimates still require three distinct ads and preserve historical fallback', t => {
  const few = fixture(t, [{}, {}, { year: '2000' }]);
  const result = few.estimatePrice(input);
  assert.equal(result.found, false);
  assert.equal(result.count, 2);
  assert.equal(result.matching.minimum_comparables, 3);
  const duplicate = fixture(t, [0, 1, 2].map(() => ({ source_url: 'https://motorky.bazos.cz/inzerat/123/honda.php' })));
  assert.equal(duplicate.estimatePrice(input).count, 1);
  const old = fixture(t, [0, 1, 2].map(() => ({ is_active: 0 })));
  const historical = old.estimatePrice(input);
  assert.equal(historical.found, true);
  assert.equal(historical.matching.historical_fallback, true);
  assert.equal(old.findComps(input).length, 0);
});

test('freshness rules still apply to MotoInzerce while unknown fuel/power do not restrict motorcycles', t => {
  const api = fixture(t, [0, 1, 2, 3].map(id => ({
    source_url: `https://www.motoinzerce.cz/motorky/honda/${id + 1}-vt-600.html`, source_db: 'motoinzerce_daily_cloud',
    ...(id === 3 ? { last_seen_at: '2020-01-01', last_checked_at: '2020-01-01' } : {}),
  })));
  const result = api.estimatePrice({ ...input, fuel: 'Benzin', kw: 29 });
  assert.equal(result.found, true);
  assert.equal(result.count, 3);
  assert.equal(result.source_counts.motoinzerce, 3);
});

test('only the new capability enables two exact-year motorcycle offers with a true median and low confidence', t => {
  const api = fixture(t, [{ price: '130000' }, { price: '150000', fuel: '' }]);
  const capable = { ...input, supported_comparison_policies: [MOTORCYCLE_COMPARISON_POLICY, MOTORCYCLE_TWO_EXACT_POLICY] };
  const result = api.estimatePrice(capable);
  assert.equal(result.found, true);
  assert.equal(result.count, 2);
  assert.equal(result.price_czk, 140000);
  assert.equal(result.low_czk, 130000);
  assert.equal(result.high_czk, 150000);
  assert.equal(result.comparison_policy, MOTORCYCLE_COMPARISON_POLICY);
  assert.equal(result.matching.minimum_comparables, 2);
  assert.equal(result.matching.year_window, 0);
  assert.equal(result.matching.confidence, 'low');
  assert.equal(result.matching.low_sample, true);
  assert.equal(api.estimatePrice(input).found, false, 'build 70 still requires three offers');
  assert.equal(api.estimatePrice(input).matching.minimum_comparables, 3);
  assert.equal(api.estimatePrice({ ...capable, exact_year: false }).found, false);
  assert.equal(api.estimatePrice({ ...capable, exact_year: false }).matching.minimum_comparables, 3);
  assert.equal(supportsTwoExactMotorcycleComparables({ supported_comparison_policies: [MOTORCYCLE_TWO_EXACT_POLICY] }), false);
});

test('two-offer support cannot turn one motorcycle, repeated URL or shared valid VIN into two bikes', t => {
  const capable = { ...input, supported_comparison_policies: [MOTORCYCLE_COMPARISON_POLICY, MOTORCYCLE_TWO_EXACT_POLICY] };
  const one = fixture(t, [{}, { year: '2000' }]);
  assert.equal(one.estimatePrice(capable).count, 1);
  assert.equal(one.estimatePrice(capable).found, false);
  const duplicate = fixture(t, [
    { source_url: 'https://motorky.bazos.cz/inzerat/123/honda.php?x=1' },
    { source_url: 'http://motorky.bazos.cz/inzerat/123/honda.php?x=2' },
  ]);
  assert.equal(duplicate.estimatePrice(capable).count, 1);
  assert.equal(duplicate.estimatePrice(capable).found, false);
  const crossPost = fixture(t, [
    { vin: 'JH2PC21B2XM790011' },
    { vin: 'JH2PC21B2XM790011', source_url: 'https://www.motorkari.cz/motobazar/motorky/honda/vt600/123.html' },
  ]);
  assert.equal(crossPost.estimatePrice(capable).count, 1);
  assert.equal(crossPost.estimatePrice(capable).found, false);
  assert.equal(crossPost.findComps(capable).length, 1);
  const distinct = fixture(t, [
    { vin: 'JH2PC21B2XM790011', price: '150000' },
    { vin: 'JH2PC21B2XM790012', price: '150000' },
  ]);
  assert.equal(distinct.estimatePrice(capable).found, true, 'same asking price alone is not duplicate identity');
});

test('new clients keep historical support while build 70 still prefers a supported sample of three', t => {
  const api = fixture(t, [{ price: '130000' }, { price: '150000' }, { price: '170000', is_active: 0 }]);
  const capable = { ...input, supported_comparison_policies: [MOTORCYCLE_COMPARISON_POLICY, MOTORCYCLE_TWO_EXACT_POLICY] };
  assert.equal(api.estimatePrice(capable).count, 2);
  assert.equal(api.estimatePrice(capable).price_czk, 140000);
  assert.equal(api.estimatePrice(capable).matching.historical_fallback, false);
  const older = api.estimatePrice(input);
  assert.equal(older.found, true);
  assert.equal(older.count, 3);
  assert.equal(older.matching.historical_fallback, true);
  const historic = fixture(t, [{ is_active: 0, price: '130000' }, { is_active: 0, price: '150000' }]);
  assert.equal(historic.estimatePrice(capable).found, true);
  assert.equal(historic.estimatePrice(capable).matching.historical_fallback, true);
  assert.equal(historic.estimatePrice(capable).matching.confidence, 'low');
});

test('Honda CBR family cannot mix precise models into a price; specific CBR500R works', t => {
  const api = fixture(t, [
    { model: 'CBR 500R', title: 'Honda CBR 500R', price: '130000' },
    { model: 'CBR500R', title: 'Honda CBR500R', price: '150000' },
    { model: 'CBR 650R', title: 'Honda CBR 650R', price: '250000' },
    { model: 'CBR 600RR', title: 'Honda CBR 600RR', price: '300000' },
    { model: 'CBR 1000RR Fireblade', title: 'Honda CBR 1000RR Fireblade', price: '650000' },
  ]);
  const capable = { ...input, supported_comparison_policies: [MOTORCYCLE_COMPARISON_POLICY, MOTORCYCLE_TWO_EXACT_POLICY] };
  const generic = api.estimatePrice({ ...capable, model: 'CBR' });
  assert.equal(generic.found, false);
  assert.equal(generic.price_estimate_not_found_reason, 'missing_input');
  assert.deepEqual(generic.invalid_fields, ['model']);
  assert.equal(generic.matching.model_applied, false);
  assert.equal(api.findComps({ ...capable, model: 'CBR', mode: 'trend' }).length, 0);
  assert.deepEqual(api.findComps({ ...capable, model: 'CBR' }),
    api.findComps({ ...capable, model: 'CBR', supported_comparison_policies: undefined }));
  for (const model of ['CBR500R', 'CBR 500 R']) {
    const exact = api.estimatePrice({ ...capable, model });
    assert.equal(exact.found, true);
    assert.equal(exact.count, 2);
    assert.equal(exact.price_czk, 140000);
    assert.ok(api.findComps({ ...capable, model }).every(row => ['CBR500R', 'CBR 500R'].includes(row.model)));
  }
});

test('two-offer capability never lowers the car minimum or relaxes car technical filters', t => {
  const rows = [0, 1].map(id => ({ brand: 'Honda', model: 'Civic', title: 'Honda Civic', fuel: 'Benzin', kw: '100',
    source_url: `https://www.sauto.cz/osobni/detail/honda/civic/${id + 1}` }));
  const api = fixture(t, rows);
  const capable = { ...input, model: 'Civic', fuel: 'Benzin', kw: 100,
    supported_comparison_policies: [MOTORCYCLE_COMPARISON_POLICY, MOTORCYCLE_TWO_EXACT_POLICY] };
  assert.equal(api.estimatePrice(capable).found, false);
  assert.equal(api.estimatePrice(capable).matching.minimum_comparables, 3);
  assert.equal(api.estimatePrice({ ...capable, fuel: 'Diesel' }).count, 0);
});

test('Honda CBR500RA and CBR500R are the same narrow identity for legacy and capability paths', t => {
  const api = fixture(t, [
    { model: 'CBR500R', title: 'Honda CBR500R', price: '130000', fuel: 'Benzin', kw: '35' },
    { model: 'CBR500RA', title: 'Honda CBR500RA', price: '150000', fuel: 'Benzin', kw: '35' },
    { model: 'CBR', title: 'Honda CBR 500 RA ABS', price: '170000', fuel: 'Benzin', kw: '35' },
    { model: 'CBR650R', title: 'Honda CBR650R', price: '250000', fuel: 'Benzin', kw: '35' },
    { model: 'CBR600RR', title: 'Honda CBR600RR', price: '300000', fuel: 'Benzin', kw: '35' },
    { model: 'CBR500RB', title: 'Honda CBR500RB', price: '400000', fuel: 'Benzin', kw: '35' },
    { model: 'CBR500RAB', title: 'Honda CBR500RAB', price: '450000', fuel: 'Benzin', kw: '35' },
    { model: 'CBR500RR', title: 'Honda CBR500RR', price: '460000', fuel: 'Benzin', kw: '35' },
    { model: 'CBR500RB', title: 'Honda CBR500R bargain', price: '470000', fuel: 'Benzin', kw: '35' },
  ]);
  const base = { brand: 'Honda', model: 'Cbr500ra', year: 2001, exact_year: true, fuel: 'Benzin', kw: 35 };
  for (const supported of [undefined, [MOTORCYCLE_COMPARISON_POLICY], [MOTORCYCLE_COMPARISON_POLICY, MOTORCYCLE_TWO_EXACT_POLICY]]) {
    const query = { ...base, supported_comparison_policies: supported };
    const result = api.estimatePrice(query);
    assert.equal(result.found, true);
    assert.equal(result.count, 3);
    assert.equal(result.price_czk, 150000);
    assert.deepEqual(result, api.estimatePrice({ ...query, model: 'CBR500R' }));
    const comps = api.findComps(query, 100);
    assert.equal(comps.length, 3);
    assert.deepEqual(comps, api.findComps({ ...query, model: 'CBR 500 R' }, 100));
    assert.deepEqual(comps.map(row => row.price_czk).sort((a, b) => a - b), [130000, 150000, 170000]);
  }
  assert.equal(api.estimatePrice({ ...base, fuel: 'Diesel' }).count, 0, 'legacy fuel remains strict');
  assert.equal(api.estimatePrice({ ...base, kw: 100 }).count, 0, 'legacy power remains strict');
  assert.equal(api.estimatePrice({ ...base, motor: 'PC70E' }).count, 0, 'alias does not invent an engine match');
  const capable = { ...base, model: 'CBR', supported_comparison_policies: [MOTORCYCLE_COMPARISON_POLICY, MOTORCYCLE_TWO_EXACT_POLICY] };
  assert.equal(api.estimatePrice(capable).found, false, 'generic CBR remains unconfirmed');
});

test('Honda CBR500RA alias is case/space tolerant and never applies to other brands or variants', () => {
  for (const alias of ['Cbr500ra', 'CBR 500 RA', 'CBR500R', 'CBR 500 R']) {
    assert.equal(matchesMotorcycleModel(alias, 'CBR500R', '', '', 'HONDA'), true);
    assert.equal(matchesMotorcycleModel(alias, 'CBR500RA', '', '', 'HONDA'), true);
    assert.equal(matchesMotorcycleModel(alias, 'CBR', '', 'Honda CBR500RA ABS', 'HONDA'), true);
    for (const model of ['CBR650R', 'CBR600RR', 'CBR500RB', 'CBR500RAB', 'CBR500RR']) {
      assert.equal(matchesMotorcycleModel(alias, model, '', 'Honda ' + model, 'HONDA'), false, model);
    }
  }
  assert.equal(matchesMotorcycleModel('CBR500RA', 'CBR500R', '', '', 'Suzuki'), false);
});
