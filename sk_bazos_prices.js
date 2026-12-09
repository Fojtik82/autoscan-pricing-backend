import { decodeHtmlEntities, normalizeBazosText } from './bazos_scraper.js';
import { parseSkListing } from './sk_sources.js';
import { SK_PASSENGER_SQL } from './market_routing.js';

const BAZOS_SK_HOSTS = { bazos_sk: 'auto.bazos.sk', bazos_moto_sk: 'motocykle.bazos.sk' };

function cardText(html) {
  return decodeHtmlEntities(html.replace(/<[^>]*>/g, ' ').replace(/&euro;/gi, '€'))
    .replace(/\s+/g, ' ').trim();
}

function* listingCards(html) {
  const content = String(html).replace(/<!--[\s\S]*?-->|<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, '');
  let start = 0;
  let depth = 0;
  for (const tag of content.matchAll(/<div\b[^>]*>|<\/div\s*>/gi)) {
    if (/^<div\s+class=["']?inzeraty\s+inzeratyflex["']?\s*>$/i.test(tag[0])) {
      start = tag.index + tag[0].length;
      depth = 1;
    } else if (depth && tag[0][1] === '/') {
      if (--depth === 0) yield content.slice(start, tag.index);
    } else if (depth) {
      depth++;
    }
  }
}

function askingPrice(text) {
  const numeric = /^(\d+|\d{1,3}(?: \d{3})+)\s*(?:€|EUR)$/i.exec(text);
  if (numeric) {
    const value = Number(numeric[1].replaceAll(' ', ''));
    if (Number.isSafeInteger(value) && value >= 100 && value <= 2_000_000) return String(value);
  }
  const folded = text.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  if (/^(?:dohodou|ponuknite|cenu ponuknite|v texte|cena v texte|na dotaz|nerozhoduje|zadarmo|vymena|vymenou)$/.test(folded))
    return null;
  return undefined;
}

export function refreshBazosSkPrices(db, source, html, pageUrl, checked) {
  let page;
  try { page = new URL(pageUrl); } catch { return 0; }
  const host = BAZOS_SK_HOSTS[source.id];
  if (!host || source.host !== host || page.origin !== 'https://' + host ||
      page.username || page.password || !Number.isFinite(Date.parse(checked))) return 0;
  const observedAt = new Date(checked).toISOString();
  const observations = new Map();
  for (const card of listingCards(html)) {
    const heading = /<(?:h2|span)\s+class=["']?nadpis["']?\s*>\s*<a\b[^>]*\s+href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/i.exec(card);
    const cells = [...card.matchAll(/<div\s+class=["']?inzeratycena["']?\s*>([\s\S]*?)<\/div>/gi)];
    if (!heading || cells.length !== 1) continue;
    try {
      const url = new URL(decodeHtmlEntities(heading[1]), page);
      if (url.origin !== page.origin || url.username || url.password || url.search || url.hash) continue;
      const listing = parseSkListing(url.href);
      if (listing?.source !== source.id) continue;
      const title = normalizeBazosText(cardText(heading[2]));
      const price = askingPrice(cardText(cells[0][1]));
      if (!title || price === undefined) continue;
      const prior = observations.get(listing.id);
      if (prior === undefined) observations.set(listing.id, { title, price });
      else if (prior && (prior.title !== title || prior.price !== price)) observations.set(listing.id, null);
    } catch (error) {
      if (!(error instanceof TypeError || error instanceof RangeError)) throw error;
    }
  }
  if (observations.size === 0) return 0;

  const find = db.prepare(`SELECT source_url,title,year,last_checked_at FROM vehicle_app
    WHERE source_db=? AND source_id=? AND market='SK' AND currency='EUR' AND is_active=1 AND ${SK_PASSENGER_SQL}`);
  const update = db.prepare(`UPDATE vehicle_app SET price=?,last_seen_at=?,last_checked_at=?,
    missing_checks=0,missing_since=NULL,listing_status=?
    WHERE source_db=? AND source_id=?`);
  const remember = db.prepare(`INSERT OR IGNORE INTO sk_price_history
    (source,id,checked_at,price,currency) VALUES (?,?,?,?,'EUR')`);
  return db.transaction(() => {
    let verified = 0;
    for (const [id, observation] of observations) {
      if (!observation) continue;
      const row = find.get(source.id, id);
      if (!row || parseSkListing(row.source_url)?.key !== source.id + ':' + id ||
          normalizeBazosText(row.title) !== observation.title ||
          Date.parse(row.last_checked_at) >= Date.parse(observedAt)) continue;
      const state = observation.price === null ? 'unpriced' : row.year?.trim() ? 'priced' : 'missing_year';
      update.run(observation.price, observedAt, observedAt, state, source.id, id);
      if (observation.price !== null) remember.run(source.id, id, observedAt, observation.price);
      verified++;
    }
    return verified;
  })();
}
