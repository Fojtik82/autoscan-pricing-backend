export const SK_PASSENGER_TYPE = 'passenger';
export const SK_PASSENGER_SOURCE_IDS = ['bazos_sk', 'autobazar_eu', 'autovia'];
export const SK_PASSENGER_SQL = `vehicle_type='${SK_PASSENGER_TYPE}' AND source_db IN (${SK_PASSENGER_SOURCE_IDS.map(id => `'${id}'`).join(',')})`;

export function requestedMarket(input = {}) {
  const value = input.market ?? 'CZ';
  if (typeof value !== 'string' || !['CZ', 'SK'].includes(value.toUpperCase()))
    throw new Error('Unsupported market; use CZ or SK');
  return value.toUpperCase();
}

export function selectMarketDatabase(input, databases) {
  const market = requestedMarket(input);
  return { market, currency: market === 'SK' ? 'EUR' : 'CZK', database: databases[market] ?? null };
}
