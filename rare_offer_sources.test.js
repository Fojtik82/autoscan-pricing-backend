import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import Database from 'better-sqlite3';
import { installRareOffers } from './rare_offer_sources.js';
import { initVehicleDb } from './price_db.js';

function setup(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rare-offers-'));
  const file = path.join(directory, 'offers.json');
  const main = path.join(directory, 'vehicles.db');
  const setupDb = new Database(main);
  setupDb.exec('CREATE TABLE vehicle_app (brand); INSERT INTO vehicle_app VALUES (\'Renault\')');
  setupDb.close();
  const original = fs.readFileSync(main);
  const db = new Database(main, { readonly: true, fileMustExist: true });
  t.after(() => {
    db.close();
    assert.deepEqual(fs.readFileSync(main), original);
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const install = sources => {
    fs.writeFileSync(file, JSON.stringify({ sources }));
    return installRareOffers(db, file);
  };
  return { db, file, install };
}

const host = 'dealer.example.cz';
const checked = (offset = -10000) => new Date(Date.now() + offset).toISOString();
const offer = (extra = {}) => ({
  url: 'https://' + host + '/vozy/1234',
  active: true, checked_at: checked(), currency: 'CZK', brand: 'Renault', model: 'Scénic',
  year: 2018, mileage: 220000, fuel: 'Nafta', motor: '1.5 dCi', price: 160000,
  transmission: 'manual', drive: 'fwd', kw: 81, ...extra,
});
const source = (offers, extra = {}) => ({ host, kind: 'dealer', offers, ...extra });

test('approved sources populate a private temporary table on a read-only connection', t => {
  const { db, install } = setup(t);
  const specialist = 'specialist.example.cz';
  assert.equal(install([
    source([offer()]),
    source([offer({ url: 'https://' + specialist + '/car/GL450-123.html',
      brand: 'Mercedes-Benz', model: 'GL 450', year: 2008, fuel: 'Benzín', motor: '4.7 V8',
      drive: '4x4', transmission: 'automat', kw: 250, price: 230000, mileage: 190000,
    })], { host: specialist, kind: 'specialist' }),
  ]), true);
  assert.equal(db.readonly, true);
  assert.equal(db.prepare('SELECT count(*) FROM main.vehicle_app').pluck().get(), 1);
  assert.equal(db.prepare("SELECT count(*) FROM main.sqlite_master WHERE name='carprice_rare_offers'").pluck().get(), 0);
  const results = db.prepare('SELECT * FROM temp.carprice_rare_offers ORDER BY price').all();
  assert.equal(results.length, 2);
  assert.equal(results[0].model_norm, 'scenic');
  assert.equal(results[0].fuel_norm, 'diesel');
  assert.equal(results[0].source_db, 'rare_dealer');
  assert.equal(results[0].last_seen_at, results[0].last_checked_at);
  assert.equal(results[1].source_db, 'rare_specialist');
  assert.equal(results[1].brand_norm, 'mercedes benz');
  assert.ok(results.every(row => row.is_active === 1 && row.missing_checks === 0 && row.vin === null));
});

test('missing, corrupt or excessive optional data is ignored', t => {
  const { db, file, install } = setup(t);
  assert.equal(installRareOffers(db, undefined), false);
  assert.equal(installRareOffers(db, file), false);
  fs.writeFileSync(file, '{broken');
  assert.equal(installRareOffers(db, file), false);
  fs.writeFileSync(file, ' '.repeat(1024 * 1024) + JSON.stringify({ sources: [source([offer()])] }));
  assert.equal(installRareOffers(db, file), false);
  assert.equal(install([source(Array(1001).fill(offer()))]), false);
  assert.equal(install([]), false);
  assert.equal(install([source([null, {}, false])]), false);
});

test('unapproved hosts, owned inventory and existing market sources never enter the feed', t => {
  const { install } = setup(t);
  for (const blocked of ['www.autobazar-fojtik.cz', 'caroffice-dealer.cz', 'carprice.cz',
    'www.sauto.cz', 'auto.bazos.cz', 'rajveteranu.cz', 'sportovnivozy.cz', 'motoinzerce.cz',
    'example.sk', 'localhost', '127.0.0.1']) {
    assert.equal(install([source([offer({ url: 'https://' + blocked + '/car/11' })], { host: blocked })]), false);
  }
  assert.equal(install([source([offer()], { kind: 'marketplace' })]), false);
  assert.equal(install([source([offer()], { host: 'different.example.cz' })]), false);
});

test('requires a clean public listing URL with no contact, VIN or tracking data', t => {
  const { install } = setup(t);
  for (const url of ['http://' + host + '/car/500', 'https://user@' + host + '/car/500',
    'https://' + host + '.other.cz/car/500', 'https://' + host + '/car/500?campaign=1',
    'https://' + host + '/car/500#details', 'https://' + host + '/car/%2B420',
    'https://' + host + '/car/ABCD1234567ABCDEF', 'https://' + host + '/car/123456789',
    'https://' + host + '/', 'https://' + host + '/cars']) {
    assert.equal(install([source([offer({ url })])]), false, url);
  }
  for (const bad of [{ vin: 'discard' }, { seller: 'discard' }, { title: 'discard' },
    { source_db: 'caroffice-dealer-inzerat' }, { model: 'ABCD1234567ABCDEF' },
    { motor: 'Example 123 456 789' }, { trim: 'mail@example.cz' }]) {
    assert.equal(install([source([offer(bad)])]), false);
  }
});

test('expired, unconfirmed, ambiguous and non-CZK rows cannot contribute', t => {
  const { install } = setup(t);
  for (const bad of [{ active: false }, { active: 1 }, { checked_at: checked(-49 * 3600000) },
    { checked_at: checked(3600000) }, { checked_at: '1999' }, { checked_at: null },
    { currency: 'EUR' }, { currency: null }, { price: '160000' }, { price: 10 },
    { mileage: -1 }, { kw: 0 }, { year: 2200 }, { fuel: 'Hybrid' }, { drive: '2wd' },
    { transmission: 'unknown' }, { motor: '' }, { brand: '' }]) {
    assert.equal(install([source([offer(bad)])]), false);
  }
});

test('discard duplicates across approved suppliers and keep only valid local-currency offers', t => {
  const { db, install } = setup(t);
  const otherHost = 'other.example.cz';
  assert.equal(install([
    source([offer(), offer({ url: offer().url + '/', price: 150000 }),
      offer({ url: 'https://' + host + '/car/222', currency: 'EUR', price: 12000 })]),
    source([offer({ url: 'https://' + otherHost + '/inventory/12' })], { host: otherHost }),
  ]), true);
  assert.deepEqual(db.prepare('SELECT price FROM temp.carprice_rare_offers').all(), [{ price: 160000 }]);
  assert.equal(install([source([offer({ price: 170000 })])]), true);
  assert.deepEqual(db.prepare('SELECT price FROM temp.carprice_rare_offers').all(), [{ price: 170000 }]);
});

test('only opt-in CZ estimates can supplement two market offers with a distinct third', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rare-offers-integration-'));
  const file = path.join(dir, 'vehicles.db');
  const manifest = path.join(dir, 'offers.json');
  const db = new Database(file);
  const clients = [];
  t.after(() => {
    if (db.open) db.close();
    for (const client of clients) client.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  db.exec(`CREATE TABLE vehicle_app (
    brand, model, year, mileage, fuel, motor, price, transmission, drive, source_url, source_db,
    title, trim_norm, kw, transmission_norm, drive_norm, brand_norm, model_norm, motor_norm,
    fuel_norm, is_active, last_seen_at, last_checked_at, missing_checks, vin)`);
  const insert = db.prepare(`INSERT INTO vehicle_app VALUES (
    'Renault', 'Scénic', 2018, ?, 'Nafta', '1.5 dCi', ?, 'manual', 'fwd', ?, 'sauto',
    'Renault Scénic 1.5 dCi', '', 81, 'manual', 'fwd', 'renault', 'scenic', '1 5 dci',
    'diesel', 1, NULL, NULL, 0, NULL)`);
  insert.run(210000, 140000, 'https://www.sauto.cz/osobni/detail/renault/scenic/210000001');
  insert.run(230000, 180000, 'https://www.sauto.cz/osobni/detail/renault/scenic/210000002');
  db.close();
  const original = fs.readFileSync(file);
  function open(offers) {
    fs.writeFileSync(manifest, JSON.stringify({ sources: [source(offers)] }));
    const client = initVehicleDb(file, { rareOffersFile: manifest });
    clients.push(client);
    return client;
  }
  const legacy = { market: 'CZ', brand: 'Renault', model: 'Scénic', year: 2018,
    fuel: 'Nafta', motor: '1.5 dCi', exact_year: true, kw: 81, drive: 'fwd', transmission: 'manual' };
  const request = { ...legacy, car_price_policy: 'car_evidence_v1' };
  const duplicate = offer({ url: 'https://' + host + '/car/555', mileage: 210000, price: 140000 });
  const baseline = open([]);
  const duplicateOnly = open([duplicate]);
  const api = open([duplicate, offer(),
    offer({ url: 'https://' + host + '/car/556', model: 'Grand Scénic', price: 600000 }),
    offer({ url: 'https://' + host + '/car/557', drive: '4x4', price: 700000 }),
    offer({ url: 'https://' + host + '/car/558', price: 800000, checked_at: checked(-49 * 3600000) })]);
  const two = baseline.estimatePrice(request);
  assert.equal(two.found, false);
  assert.equal(two.count, 2);
  assert.equal(two.evidence.kind, 'range');
  assert.deepEqual(duplicateOnly.estimatePrice(request), two);
  const three = api.estimatePrice(request);
  assert.equal(three.found, true);
  assert.equal(three.count, 3);
  assert.equal(three.price_czk, 160000);
  assert.equal(three.source_counts.sauto, 2);
  assert.equal(three.source_counts.other, 1);
  assert.equal(three.matching.historical_fallback, false);
  assert.equal(three.matching.year_window, 0);
  for (const input of [legacy, { ...request, market: 'SK' }, { ...request, exact_year: false }]) {
    assert.deepEqual(api.estimatePrice(input), baseline.estimatePrice(input));
    assert.equal(api.estimatePrice(input).found, false);
  }
  for (const input of [request, { ...request, mode: 'trend' }]) {
    assert.deepEqual(api.findComps(input), baseline.findComps(input));
    assert.equal(api.findComps(input).length, 2);
  }
  assert.deepEqual(api.health(), baseline.health());
  assert.deepEqual(fs.readFileSync(file), original);
});
