import test from 'node:test';
import assert from 'node:assert/strict';
import { createSkDatabase } from './sk_import.js';
import { ensureCrawlSchema } from './sk_full_import.js';
import { refreshBazosSkPrices } from './sk_bazos_prices.js';

const cars = { id: 'bazos_sk', host: 'auto.bazos.sk' };
const bikes = { id: 'bazos_moto_sk', host: 'motocykle.bazos.sk' };
const previous = '2026-12-01T10:00:00.000Z';
const checked = '2026-12-09T10:00:00.000Z';
const pageUrl = (source = cars) => 'https://' + source.host + '/skoda/';
const detail = id => '/inzerat/' + id + '/detail.php';

function card(id, title, price, { href = detail(id), imageHref = detail(id) } = {}) {
  const priceCell = price === undefined ? '' : '<div class="inzeratycena"><b><span translate="no">' +
    price + '</span></b></div>';
  return '<div class="inzeraty inzeratyflex"><div class="inzeratynadpis">' +
    '<a href="' + imageHref + '"><img alt=""></a>' +
    '<h2 class=nadpis><a href="' + href + '">' + title + '</a></h2>' +
    '<div class=popis>Iný text a splátka 200 € mesačne.</div></div>' + priceCell + '</div>';
}

function fixture(t) {
  const db = createSkDatabase(':memory:');
  ensureCrawlSchema(db);
  t.after(() => db.close());
  return db;
}

function add(db, id, {
  source = cars, year = '2020', title = 'Škoda Octavia', active = 1, currency = 'EUR', lastChecked = previous,
  vehicleType = 'passenger',
} = {}) {
  db.prepare(`INSERT INTO vehicle_app
    (source_db,source_id,source_url,title,year,description,price,market,currency,last_seen_at,last_checked_at,
     is_active,missing_checks,missing_since,listing_status,vehicle_type)
    VALUES (?,?,?,?,?,'Saved details','10000','SK',?,?,?, ?,1,?,'priced',?)`)
    .run(source.id, String(id), 'https://' + source.host + detail(id), title, year, currency,
      lastChecked, lastChecked, active, previous, vehicleType);
}

function row(db, id, source = cars) {
  return db.prepare('SELECT * FROM vehicle_app WHERE source_id=? AND source_db=?').get(String(id), source.id);
}

test('confirms exact card price, recovers missing flag and preserves detail fields', t => {
  const db = fixture(t);
  add(db, 101);
  const count = refreshBazosSkPrices(db, cars,
    card(101, '  Skoda   Octavia ', '11&nbsp;750 &euro;'), pageUrl(), checked);
  assert.equal(count, 1);
  const saved = row(db, 101);
  assert.equal(saved.price, '11750');
  assert.equal(saved.title, 'Škoda Octavia');
  assert.equal(saved.description, 'Saved details');
  assert.equal(saved.year, '2020');
  assert.equal(saved.last_seen_at, checked);
  assert.equal(saved.last_checked_at, checked);
  assert.equal(saved.missing_checks, 0);
  assert.equal(saved.missing_since, null);
  assert.equal(saved.listing_status, 'priced');
  assert.deepEqual(db.prepare('SELECT * FROM sk_price_history').all(), [
    { source: cars.id, id: '101', checked_at: checked, price: '11750', currency: 'EUR' },
  ]);
});

test('records an explicitly withdrawn asking price and deduplicates matching cards', t => {
  const db = fixture(t);
  add(db, 102);
  add(db, 103, { year: null });
  const noPrice = card(102, 'Škoda Octavia', 'Ponúknite');
  const html = noPrice + noPrice + card(103, 'Škoda Octavia', '9800 EUR');
  assert.equal(refreshBazosSkPrices(db, cars, html, pageUrl(), checked), 2);
  assert.equal(row(db, 102).price, null);
  assert.equal(row(db, 102).listing_status, 'unpriced');
  assert.equal(row(db, 103).listing_status, 'missing_year');
  assert.deepEqual(db.prepare('SELECT id FROM sk_price_history').all(), [{ id: '103' }]);
  assert.equal(refreshBazosSkPrices(db, bikes, html, pageUrl(bikes), checked), 0);
});

test('preserves saved vans and motorcycle rows without refreshing their card prices', t => {
  const db = fixture(t);
  add(db, 101, {title:'Ford Transit',vehicleType:'commercial'});
  add(db, 102, {source:bikes,title:'Honda CB',vehicleType:'motorcycle'});
  assert.equal(refreshBazosSkPrices(db,cars,card(101,'Ford Transit','14000 EUR'),pageUrl(),checked),0);
  assert.equal(refreshBazosSkPrices(db,bikes,card(102,'Honda CB','5500 EUR'),pageUrl(bikes),checked),0);
  assert.equal(row(db,101).last_checked_at,previous);
  assert.equal(row(db,102,bikes).last_checked_at,previous);
});

test('does not refresh wrong identity, conflicting prices, unsupported quotes or inactive rows', t => {
  const db = fixture(t);
  for (const id of [104, 105, 106, 107, 108, 109, 110, 111, 112, 113]) add(db, id);
  add(db, 114, { active: 0 });
  add(db, 115, { lastChecked: '2026-12-09T11:00:00.000Z' });
  add(db, 116, { currency: 'CZK' });
  const amount = '11 900 €';
  const html = card(104, 'Citroën C3', amount) + card(105, 'Škoda Octavia', '12 000 Kč') +
    card(106, 'Škoda Octavia', 'od 11 900 €') + card(107, 'Škoda Octavia', '11 900 € / mesiac') +
    card(108, 'Škoda Octavia', undefined) + card(109, 'Škoda Octavia', '0 €') +
    card(110, 'Škoda Octavia', amount, { href: 'https://' + bikes.host + detail(110) }) +
    card(111, 'Škoda Octavia', amount, { href: detail(999) }) +
    card(112, 'Škoda Octavia', amount) + card(112, 'Škoda Octavia', '11 800 €') +
    card(113, 'Škoda Octavia', '11 900') + card(114, 'Škoda Octavia', amount) +
    card(115, 'Škoda Octavia', amount) + card(116, 'Škoda Octavia', amount) +
    '<div class="inzeratycena">22 000 €</div>';
  assert.equal(refreshBazosSkPrices(db, cars, html, pageUrl(), checked), 0);
  assert.equal(refreshBazosSkPrices(db, cars, card(104, 'Škoda Octavia', amount), pageUrl(bikes), checked), 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM vehicle_app WHERE price='10000'").get().n, 13);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM sk_price_history').get().n, 0);
});

test('rolls back the row update if recording price history fails', t => {
  const db = fixture(t);
  add(db, 117);
  db.exec(`CREATE TRIGGER reject_price_history BEFORE INSERT ON sk_price_history
    BEGIN SELECT RAISE(ABORT, 'fixture insert failed'); END;`);
  assert.throws(() => refreshBazosSkPrices(db, cars, card(117, 'Škoda Octavia', '11 900 €'), pageUrl(), checked),
    /fixture insert failed/);
  assert.equal(row(db, 117).price, '10000');
  assert.equal(row(db, 117).last_checked_at, previous);
});
