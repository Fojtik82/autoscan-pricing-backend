import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { parseSkListing, parseSkDetail, sitemapLocations } from './sk_sources.js';
import { createSkDatabase, saveSkRows, reconcileSkMissing, discoverSkListings, updateSkSources } from './sk_import.js';
import { initVehicleDb } from './price_db.js';
import { requestedMarket } from './market_routing.js';
import { robotsPolicy } from './niche_sources.js';
import { prepareSkSearchIndexes } from './sk_search_indexes.js';

const url = id => `https://www.autobazar.eu/detail/skoda-octavia/${id}/`;
const page = (id, price = 15000) => `<html lang="sk"><script id="__NEXT_DATA__" type="application/json">${JSON.stringify({props:{pageProps:{statusCode:200,advertisement:{id,
  brandValue:'Skoda',carModelValue:'Octavia',yearValue:'2020',finalPrice:price,
  categoryValue:'Osobné vozidlá',mileage:100000,fuelValue:'Diesel',title:'Skoda Octavia'}}}})}</script></html>`;
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'carprice-sk-'));
  const filename = path.join(dir,'sk.db');
  const db = createSkDatabase(filename);
  const readers = [];
  t.after(() => { for (const r of readers) r.close(); db.close(); fs.rmSync(dir,{recursive:true,force:true,maxRetries:5,retryDelay:100}); });
  return { db, filename, readers };
}

test('SK index migration avoids a full scan and preserves legacy brand fallback', t => {
  const {db,filename,readers} = fixture(t);
  saveSkRows(db, [10000,15000,20000].map((p,i) => ({
    ...parseSkDetail(page('Index'+i,p),url('Index'+i)),
    brand_norm: i === 0 ? '' : 'skoda',
  })));
  db.exec('DROP INDEX sk_vehicle_brand_lower');
  const query = "SELECT rowid FROM vehicle_app WHERE brand_norm=? OR lower(brand)=?";
  const oldRows = db.prepare(query).all('skoda','skoda');
  const oldPlan = db.prepare('EXPLAIN QUERY PLAN '+query).all('skoda','skoda');
  assert.ok(oldPlan.some(row => row.detail.includes('SCAN')));
  prepareSkSearchIndexes(filename);
  prepareSkSearchIndexes(filename); // Safe on every deployment.
  assert.deepEqual(db.prepare(query).all('skoda','skoda').sort((a,b)=>a.rowid-b.rowid),oldRows);
  const plan = db.prepare('EXPLAIN QUERY PLAN '+query).all('skoda','skoda');
  assert.ok(plan.some(row => row.detail.includes('sk_vehicle_search')));
  assert.ok(plan.some(row => row.detail.includes('sk_vehicle_brand_lower')));
  assert.equal(plan.some(row => row.detail.includes('SCAN')),false);
  const sk = initVehicleDb(filename,{market:'SK'}); readers.push(sk);
  assert.equal(sk.health().search_index_ready,true);
  assert.equal(sk.estimatePrice({brand:'Skoda',model:'Octavia',year:2020}).count,3);
  assert.equal(sk.estimatePrice({brand:'Skoda',model:'Octavia',year:2020}).price,15000);
});
test('strict market and listing identities reject foreign and malicious hosts', () => {
  assert.equal(requestedMarket({}), 'CZ');
  assert.equal(requestedMarket({market:'sk'}), 'SK');
  assert.throws(() => requestedMarket({market:'DE'}));
  for (const input of ['https://auto.bazos.cz/inzerat/1/car.php', 'https://www.autovia.sk.evil/detail/car/Aa/',
    'https://user:pass@www.autobazar.eu/detail/car/Aa/', 'https://www.autovia.sk/vysledky/']) assert.equal(parseSkListing(input),null);
});
test('robots matches the crawler product token, not another bot with a similar name',()=>{
  const policy=robotsPolicy('User-agent: *\nDisallow: /private\nUser-agent: pricebot\nDisallow: /');
  assert.equal(policy.allows(new URL('https://auto.bazos.sk/inzerat/1/car.php')),true);
  assert.equal(policy.allows(new URL('https://auto.bazos.sk/private')),false);
  assert.equal(robotsPolicy('User-agent: CarPriceBot\nDisallow: /').allows(new URL('https://auto.bazos.sk/')),false);
});
test('embedded portal data validates identity and full purchase price', () => {
  const row = parseSkDetail(page('Aa', 14990),url('Aa'));
  assert.equal(row.price,'14990'); assert.equal(row.currency,'EUR');
  assert.equal(parseSkDetail(page('Bb'),url('Aa')),null);
  assert.equal(parseSkDetail(page('Aa',0),url('Aa')).price,null);
  assert.equal(parseSkDetail(page('Aa').replace('"finalPrice":15000','"priceCurrency":"CZK","finalPrice":15000'),url('Aa')),null);
});
test('SK estimates use EUR, exclude stale/CZ rows and deduplicate shared vehicles', t => {
  const {db,filename,readers} = fixture(t);
  const now = new Date().toISOString();
  const rows = [10000,15000,20000].map((p,i)=>parseSkDetail(page('A'+i,p),url('A'+i),[],now));
  saveSkRows(db, rows);
  const mirror = {...rows[1],source_db:'autovia',source_url:'https://www.autovia.sk/detail/skoda-octavia/A1/'};
  saveSkRows(db,[mirror]);
  const stale = {...rows[0],source_id:'Old',source_url:url('Old'),price:'1000000',
    last_seen_at:'2020-01-01T00:00:00Z',last_checked_at:'2020-01-01T00:00:00Z'};
  saveSkRows(db,[stale]);
  db.prepare("INSERT INTO vehicle_app (brand,model,year,price,market,currency,source_url,brand_norm,model_norm) VALUES ('Skoda','Octavia','2020','300000','CZ','CZK','https://www.sauto.cz/car','skoda','octavia')").run();
  const sk = initVehicleDb(filename,{market:'SK'}); readers.push(sk);
  const input = {brand:'Skoda',model:'Octavia',year:2020};
  const estimate = sk.estimatePrice(input);
  assert.equal(estimate.price,15000); assert.equal(estimate.currency,'EUR'); assert.equal(estimate.count,3);
  assert.equal(estimate.price_czk,undefined); assert.equal(sk.findComps(input,100).length,3);
  const cz = initVehicleDb(filename); readers.push(cz);
  assert.equal(cz.findComps(input,100).every(r=>r.url.includes('sauto.cz')),true);
});
test('SK legacy vans, motorcycles and unclassified vehicles never become comparables or health inventory', t => {
  const {db,filename,readers} = fixture(t);
  const record=(id,type,price,category)=>({...parseSkDetail(page(id,price),url(id)),vehicle_type:type,category});
  const cars=[record('Car1','passenger',10000),record('SUV','passenger',15000,'SUV / Terénne vozidlá'),
    record('Car2','passenger',20000)];
  saveSkRows(db,[...cars,record('Moto','motorcycle',1000),record('Van','commercial',2000),record('Old',null,3000),
    {...record('21','passenger',4000),source_db:'bazos_moto_sk',source_url:'https://motocykle.bazos.sk/inzerat/21/x.php'}]);
  const sk=initVehicleDb(filename,{market:'SK'}); readers.push(sk);
  const input={brand:'Skoda',model:'Octavia',year:2020};
  assert.equal(sk.estimatePrice(input).price,15000);
  assert.equal(sk.estimatePrice(input).count,3);
  for (const mode of [undefined,'trend']) {
    const offers=sk.findComps({...input,mode},20);
    assert.deepEqual(offers.map(row=>row.price).sort(),[10000,15000,20000]);
    assert.ok(offers.every(row=>row.vehicle_type==='passenger'));
  }
  assert.equal(sk.health().vehicle_scope,'passenger');
  assert.equal(sk.health().count,3);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM vehicle_app').get().n,7);
});
test('SK estimates and comparables exclude damaged vehicles and legacy Bazos publication years', t => {
  const {db,filename,readers} = fixture(t);
  const normal = [10000,15000,20000].map((p,i)=>parseSkDetail(page('A'+i,p),url('A'+i)));
  const bazos = (id,category,description,price) => ({...normal[0],source_db:'bazos_sk',source_id:id,
    source_url:`https://auto.bazos.sk/inzerat/${id}/octavia.php`,title:'Skoda Octavia',category,description,price});
  saveSkRows(db,[...normal,bazos('11','skoda','R. v. 2020. V zachovalom stave.','16000'),
    bazos('12','havarovana','R. v. 2020. Predám havarované vozidlo.','1000'),
    bazos('13','havarovanauzitkova','R. v. 2020. Predám havarované vozidlo.','1200'),
    bazos('14','skoda','8.12.2020 - Inzerát bez doloženého roku vozidla.','4000'),
    {...parseSkDetail(page('Accident',800),url('Accident')),condition:'Havarované'}]);
  const sk = initVehicleDb(filename,{market:'SK'}); readers.push(sk);
  const input = {brand:'Skoda',model:'Octavia',year:2020};
  const estimate = sk.estimatePrice(input);
  assert.equal(estimate.count,4);
  assert.equal(estimate.source_counts.bazos_sk,1);
  assert.deepEqual(sk.findComps(input,12).filter(row => row.url.includes('bazos.sk')).map(row => row.price),[16000]);
});
test('SK matching excludes an explicitly monthly price while keeping full prices with financing text', t => {
  const {db,filename,readers} = fixture(t);
  const description='Pokračovanie v leasingu mesačnou splátkou v sume 196 EUR. Odkup je možný za 12 500 EUR.';
  const details=(id,price)=>page(id,price).replace('"finalPrice":'+price,
    '"finalPrice":'+price+',"description":'+JSON.stringify(description));
  const installment=parseSkDetail(details('Monthly',196),url('Monthly'));
  assert.equal(installment.price,null);
  const fullPrice=parseSkDetail(details('Full',12500),url('Full'));
  assert.equal(fullPrice.price,'12500');
  saveSkRows(db,[fullPrice,{...installment,price:'196',listing_status:'priced'}]);
  const sk=initVehicleDb(filename,{market:'SK'}); readers.push(sk);
  assert.deepEqual(sk.findComps({brand:'Skoda',model:'Octavia',year:2020}).map(row=>row.price),[12500]);
});
test('incomplete discovery and network failures do not remove saved listings', async t => {
  const {db} = fixture(t);
  saveSkRows(db,[parseSkDetail(page('Aa'),url('Aa'))]);
  assert.equal(reconcileSkMissing(db,'autobazar_eu',new Set(['Bb']),{complete:false,now:new Date().toISOString()}),0);
  const summary = await updateSkSources(db,{sources:[{id:'autobazar_eu',host:'www.autobazar.eu'}],readerFactory:async()=>{throw Error('HTTP 429');}});
  assert.equal(summary[0].ok,false);
  assert.equal(db.prepare('SELECT is_active FROM vehicle_app').get().is_active,1);
});
test('missing records require three complete source checks', t => {
  const {db} = fixture(t); saveSkRows(db,[parseSkDetail(page('Aa'),url('Aa'))]);
  for(let i=0;i<3;i++) reconcileSkMissing(db,'autobazar_eu',new Set(['Bb']),{complete:true,now:new Date().toISOString()});
  assert.equal(db.prepare('SELECT is_active FROM vehicle_app').get().is_active,0);
});
test('sitemap parser ignores image and alternate-language URLs and caps incomplete scans',async()=>{
  assert.deepEqual(sitemapLocations(`<urlset><url><loc>${url('Aa')}</loc><image:image><image:loc>https://cdn/image</image:loc></image:image></url></urlset>`),[url('Aa')]);
  assert.throws(()=>sitemapLocations('<urlset><url>'));
  const result=await discoverSkListings({id:'autobazar_eu',host:'www.autobazar.eu',sitemap:'/root'},async()=>({status:200,html:'<sitemapindex><sitemap><loc>https://www.autobazar.eu/sitemap/sitemap-listings-osobne-vozidla-sk.xml</loc></sitemap></sitemapindex>'}),{maxSitemaps:1});
  assert.equal(result.complete,false);
});
