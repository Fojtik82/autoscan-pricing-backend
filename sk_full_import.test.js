import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createSkDatabase,saveSkRows} from './sk_import.js';
import {runFullSkImport,ensureCrawlSchema,recordCrawlItems} from './sk_full_import.js';
import {parseSkDetail,parseSkListing,parseSkPassengerDetail} from './sk_sources.js';
import {initVehicleDb} from './price_db.js';

const source={id:'autobazar_eu',host:'www.autobazar.eu',sitemap:'/root.xml'};
const url=id=>'https://www.autobazar.eu/detail/honda-cb/'+id+'/';
const ad=(id,extra={})=>({id,brandValue:'Honda',carModelValue:'Civic',categoryValue:'Osobné vozidlá',yearValue:'2020',
  finalPrice:9000,title:'Honda Civic',carEquipmentValue:'ABS, Tempomat, ABS',otherEquipment:'Originálne kufre',description:'Servisná história',...extra});
const page=a=>'<script id="__NEXT_DATA__" type="application/json">'+JSON.stringify({props:{pageProps:{advertisement:a}}})+'</script>';
const sitemap=ids=>'<urlset>'+ids.map(id=>'<url><loc>'+url(id)+'</loc><lastmod>2026-10-14</lastmod></url>').join('')+'</urlset>';
function fixture(t){const dir=fs.mkdtempSync(path.join(os.tmpdir(),'sk-full-'));const db=createSkDatabase(path.join(dir,'vehicles_sk.db'));db.testReaders=[];t.after(()=>{for(const r of db.testReaders)r.close();db.close();fs.rmSync(dir,{recursive:true,force:true,maxRetries:5,retryDelay:100});});return db;}

test('full crawl persists its queue and resumes beyond the previous batch without refetching completed details',async t=>{
  const db=fixture(t);const requested=[];
  const readerFactory=async()=>async u=>{requested.push(u);return {status:200,html:u.endsWith('root.xml')?sitemap(['A1','A2','A3']):page(ad(parseSkListing(u).id))};};
  let status=await runFullSkImport(db,{sources:[source],readerFactory,maxDetails:1});
  assert.equal(status.sources[0].counts.done,1);assert.equal(status.sources[0].counts.pending,2);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM vehicle_app').get().n,1);
  status=await runFullSkImport(db,{sources:[source],readerFactory});
  assert.equal(status.sources[0].phase,'complete');assert.equal(status.sources[0].counts.done,3);
  assert.equal(requested.filter(u=>u.endsWith('root.xml')).length,1);
  assert.equal(requested.filter(u=>u===url('A1')).length,1);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM sk_price_history').get().n,3);
});

test('access failure checkpoints work and cannot declare a source complete or deactivate saved vehicles',async t=>{
  const db=fixture(t);saveSkRows(db,[parseSkDetail(page(ad('Old')),url('Old'))]);
  const status=await runFullSkImport(db,{sources:[source],readerFactory:async()=>async u=>{
    if(u.endsWith('root.xml'))return {status:200,html:sitemap(['A1'])};throw Error('HTTP 429');}});
  assert.equal(status.sources[0].phase,'blocked');assert.equal(status.sources[0].counts.error,1);
  assert.equal(status.complete,false);assert.equal(db.prepare('SELECT is_active FROM vehicle_app').get().is_active,1);
});

test('Bazos 429 pauses retries until its cooldown has elapsed',async t=>{
  const db=fixture(t);const bazos={id:'bazos_sk',host:'auto.bazos.sk',sitemap:'/sitemap.php',indexMode:'categories'};
  let current='2026-10-30T00:00:00.000Z',requests=0,robots=0;
  const limited=async()=>{
    robots++;
    return async()=>{requests++;throw Error('HTTP 429');};
  };
  let status=await runFullSkImport(db,{sources:[bazos],readerFactory:limited,now:()=>current});
  assert.equal(status.sources[0].phase,'blocked');assert.equal(status.sources[0].retry_at,'2026-10-30T12:00:00.000Z');
  status=await runFullSkImport(db,{sources:[bazos],readerFactory:limited,now:()=>current});
  assert.equal(robots,1);assert.equal(requests,1);assert.equal(status.sources[0].phase,'blocked');
  current='2026-10-30T12:00:00.000Z';
  await runFullSkImport(db,{sources:[bazos],readerFactory:limited,now:()=>current});
  assert.equal(requests,2);
});

test('Retry-After on Bazos suppresses both hosts, while a completed portal can refresh',async t=>{
  const db=fixture(t);
  const bazos={id:'bazos_sk',host:'auto.bazos.sk',sitemap:'/sitemap.php',indexMode:'categories'};
  const moto={id:'bazos_moto_sk',host:'motocykle.bazos.sk',sitemap:'/sitemap.php',indexMode:'categories'};
  let current='2026-12-01T00:00:00.000Z';
  let portalVersion='Old';
  const readerStarts=[];
  const readerFactory=async entry=>{
    readerStarts.push(entry.id);
    if (entry.id===bazos.id) {
      assert.equal(entry.requestDelayMs,8000);
      throw Object.assign(Error('HTTP 429'),{status:429,retryAfter:'86400'});
    }
    assert.equal(entry.id,source.id);
    return async u=>({status:200,html:u.endsWith('root.xml')?sitemap([portalVersion]):page(ad(portalVersion))});
  };
  await runFullSkImport(db,{sources:[source,bazos,moto],readerFactory,now:()=>current});
  current='2026-12-01T18:00:00.000Z';
  portalVersion='New';
  const status=await runFullSkImport(db,{sources:[source,bazos,moto],readerFactory,refreshCompleted:true,now:()=>current});
  assert.equal(status.sources.find(entry=>entry.source===bazos.id).retry_at,'2026-12-02T00:00:00.000Z');
  assert.equal(status.sources.find(entry=>entry.source===source.id).latest_price_observation_at,current);
  assert.equal(db.prepare("SELECT last_checked_at FROM vehicle_app WHERE source_id='New'").get().last_checked_at,current);
  assert.deepEqual(readerStarts.filter(id=>id!==source.id),[bazos.id]);
});

test('Bazos refresh finds current listings during an unfinished generation and preserves the backlog',async t=>{
  const db=fixture(t);
  const bazos={id:'bazos_sk',host:'auto.bazos.sk',sitemap:'/sitemap.php',indexMode:'categories'};
  const first='2026-12-01T00:00:00.000Z';
  const second='2026-12-02T00:00:00.000Z';
  let id=100;
  const requested=[];
  const readerFactory=async()=>async u=>{
    requested.push(u);
    if (u.includes('/inzerat/')) return {status:410,url:u,html:''};
    return {status:200,url:u,html:`<h1 class="nadpiskategorie">Auto</h1>Zobrazených 1-1 inzerátov z 1
      <div class="inzeraty inzeratyflex"><h2 class="nadpis"><a href="/inzerat/${id}/car.php">Alfa Romeo</a></h2></div>`};
  };
  await runFullSkImport(db,{sources:[bazos],readerFactory,maxDetails:0,now:()=>first});
  id=101;
  requested.length=0;
  const status=await runFullSkImport(db,{sources:[bazos],readerFactory,maxDetails:1,refreshCompleted:true,now:()=>second});
  assert.ok(requested.includes('https://auto.bazos.sk/alfa/'));
  assert.equal(requested.at(-1),'https://auto.bazos.sk/inzerat/101/car.php');
  assert.deepEqual(status.sources[0].counts,{gone:1,pending:1});
  assert.equal(status.sources[0].started_at,first);
});

test('portal detail classification is retained and passenger equipment survives SQLite and comps',t=>{
  const db=fixture(t);
  const a=ad('A1');const row=parseSkDetail(page(a),url('A1'));
  assert.deepEqual(JSON.parse(row.equipment_json),['ABS','Tempomat']);
  assert.equal(row.other_equipment,'Originálne kufre');assert.equal(row.vehicle_type,'passenger');
  assert.equal(parseSkDetail(page(ad('A2',{categoryValue:'Motocykle'})),url('A2')).vehicle_type,'motorcycle');
  assert.equal(parseSkDetail(page(ad('A2',{categoryValue:'Úžitkové vozidlá do 3,5t'})),url('A2')).vehicle_type,'commercial');
  assert.equal(parseSkDetail(page(ad('A3',{categoryValue:'Osobné vozidlá'})),url('A3')).vehicle_type,'passenger');
  saveSkRows(db,[row]);
  const pricing=initVehicleDb(db.name,{market:'SK'});db.testReaders.push(pricing);
  const [comp]=pricing.findComps({brand:'Honda',model:'Civic',year:2020});
  assert.equal(comp.currency,'EUR');assert.equal(comp.equipment,'ABS, Tempomat, ABS');
  assert.equal(comp.other_equipment,'Originálne kufre');assert.equal(comp.vehicle_type,'passenger');
});

test('migrates a mixed checkpoint to passenger and SUV sitemaps without importing or deactivating archived vehicles',async t=>{
  const db=fixture(t);
  ensureCrawlSchema(db);
  const old='2026-12-01T00:00:00.000Z';
  const moto={id:'bazos_moto_sk',host:'motocykle.bazos.sk',sitemap:'/sitemap.php',indexMode:'categories'};
  const setup=db.prepare(`INSERT INTO sk_crawl_sources
    (source,generation,phase,sitemap_queue,visited_sitemaps,index_complete,started_at)
    VALUES (?,?,'details','[]','[]',1,?)`);
  for (const entry of [source,moto]) setup.run(entry.id,old,old);
  recordCrawlItems(db,source,old,[parseSkListing(url('OldPending'))]);
  const suv={categoryValue:'SUV / Terénne vozidlá'};
  const commercial={categoryValue:'Úžitkové vozidlá do 3,5t'};
  saveSkRows(db,[parseSkDetail(page(ad('OldSaved',commercial)),url('OldSaved'),[],old)]);
  const indexCase=slug=>`https://${source.host}/sitemap-listings-${slug}-sk.xml`;
  const carIndex=indexCase('osobne-vozidla');
  const suvIndex=indexCase('suv-terenne-vozidla');
  const seen=[];
  const readerFactory=async entry=>{
    assert.equal(entry.id,source.id);
    return async u=>{
      seen.push(u);
      if (u.endsWith('root.xml')) return {status:200,html:'<sitemapindex>'+
        [carIndex,suvIndex,indexCase('motocykle'),indexCase('uzitkove-vozidla-do-3-5t')]
          .map(link=>'<sitemap><loc>'+link+'</loc></sitemap>').join('')+'</sitemapindex>'};
      if (u===carIndex) return {status:200,html:sitemap(['Car','Misplaced'])};
      if (u===suvIndex) return {status:200,html:sitemap(['SUV'])};
      const {id}=parseSkListing(u);
      return {status:200,html:page(ad(id,id==='SUV'?suv:id==='Misplaced'?commercial:{}))};
    };
  };
  const status=await runFullSkImport(db,{sources:[source,moto],readerFactory});
  assert.equal(status.vehicle_scope,'passenger');
  assert.deepEqual(status.sources.map(entry=>entry.source),[source.id]);
  assert.deepEqual(status.sources[0].counts,{done:2,rejected:1});
  assert.deepEqual(status.sources[0].records,[{vehicle_type:'passenger',count:2}]);
  assert.equal(seen.some(u=>/motocykle|uzitkove|OldPending/.test(u)),false);
  assert.deepEqual(db.prepare("SELECT source_id,vehicle_type,is_active FROM vehicle_app ORDER BY source_id").all(),[
    {source_id:'Car',vehicle_type:'passenger',is_active:1},
    {source_id:'OldSaved',vehicle_type:'commercial',is_active:1},
    {source_id:'SUV',vehicle_type:'passenger',is_active:1},
  ]);
  assert.equal(db.prepare("SELECT generation FROM sk_crawl_queue WHERE id='OldPending'").get().generation,old);
});

test('Autovia Flight advertisement takes priority over abbreviated JSON-LD and retains equipment',()=>{
  const a=ad('A1',{categoryValue:'Motocykle'});
  const flight='1:'+JSON.stringify({advertisement:a})+'\n';
  const html='<script type="application/ld+json">'+JSON.stringify({'@type':'ItemPage',mainEntity:{'@type':'Car',url:url('A1'),offers:{price:9000,priceCurrency:'EUR',availability:'https://schema.org/InStock'},brand:{name:'Honda'},model:'CB 1100',vehicleModelDate:'2020'}})+'</script>'+
    '<script>self.__next_f.push('+JSON.stringify([1,flight])+')</script>';
  const row=parseSkDetail(html,url('A1'));assert.equal(row.vehicle_type,'motorcycle');assert.ok(row.equipment.includes('Tempomat'));
});

test('unpriced vehicle listings are retained without becoming zero-euro price observations',t=>{
  const db=fixture(t);const row=parseSkDetail(page(ad('A1',{finalPrice:0})),url('A1'));
  assert.equal(row.price,null);assert.equal(row.listing_status,'unpriced');saveSkRows(db,[row]);
  const pricing=initVehicleDb(db.name,{market:'SK'});db.testReaders.push(pricing);
  assert.equal(pricing.findComps({brand:'Honda',model:'Civic',year:2020}).length,0);
});

test('Bazos motorcycle host is strict; whole Dual Motor cars are accepted and parts are rejected',()=>{
  const bazos=(host,title,slug='ostatni',price='23 790 €')=>`<link rel="canonical" href="https://${host}/inzerat/123/car.php"><a href="https://${host}/${slug}/">Kategória</a><h1 class="nadpisdetail">${title}</h1><div class="popisdetail">R.v. 2020, najazdené 100000 km, vyhrievané sedadlá</div><table><tr><td>Cena:</td><td><span>${price}</span></td></tr></table>`;
  let row=parseSkDetail(bazos('auto.bazos.sk','Tesla Model 3 Dual Motor'),'https://auto.bazos.sk/inzerat/123/car.php');
  assert.equal(row.model,'Model 3');assert.equal(row.price,'23790');assert.ok(row.description.includes('vyhrievané'));
  assert.equal(parseSkDetail(bazos('auto.bazos.sk','Motor Tesla Model 3'),'https://auto.bazos.sk/inzerat/123/car.php'),null);
  const van=bazos('auto.bazos.sk','Ford Transit','dodavka').replace('<h1','<a href="/alfa/">Alfa</a><h1');
  assert.equal(parseSkDetail(van,'https://auto.bazos.sk/inzerat/123/car.php').vehicle_type,'commercial');
  assert.equal(parseSkPassengerDetail(van,'https://auto.bazos.sk/inzerat/123/car.php'),null);
  row=parseSkDetail(bazos('motocykle.bazos.sk','Honda CB 1100','cestovne','Dohodou'),'https://motocykle.bazos.sk/inzerat/123/car.php');
  assert.equal(row.vehicle_type,'motorcycle');assert.equal(row.price,null);
  assert.equal(parseSkListing('https://motocykle.bazos.sk.evil/inzerat/123/car.php'),null);
});

test('Bazos discovery visits subsequent passenger pages and excludes commercial and parts categories',async t=>{
  const db=fixture(t),requested=[];
  const bazos={id:'bazos_sk',host:'auto.bazos.sk',sitemap:'/sitemap.php',indexMode:'categories'};
  await runFullSkImport(db,{sources:[bazos],maxDetails:0,readerFactory:async()=>async u=>{
    requested.push(u);const second=u.endsWith('/alfa/20/');
    return {status:200,html:`<h1 class="nadpiskategorie">Auto</h1>Zobrazených ${second?'21-21':'1-20'} inzerátov z ${u.endsWith('/alfa/')?21:1}<div class="inzeraty inzeratyflex"><h2 class="nadpis"><a href="https://auto.bazos.sk/inzerat/${second?101:100}/car.php">Alfa Romeo</a></h2></div>`};}});
  assert.ok(requested.includes('https://auto.bazos.sk/alfa/20/'));
  assert.equal(requested.some(u=>u.includes('/dodavka/')),false);
  assert.equal(requested.some(u=>u.includes('nahradnidily')),false);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM sk_crawl_queue').get().n,2);
});
