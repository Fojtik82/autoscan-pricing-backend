export function isSkMonthlyPrice(price, description) {
  if (!price || !description) return false;
  const text = description.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
  const monthlyPrices = text.matchAll(/\bmesacn[a-z]*\s+splatk[a-z]*(?:\s+(?:v\s+sume|vo\s+vyske|je))?\s*[:=]?\s*(\d{1,3}(?:\s+\d{3})+(?:[,.]\d{1,2})?|\d+(?:[,.]\d{1,2})?)\s*(?:€|eur\b)/g);
  for (const [, value] of monthlyPrices) {
    if (Number(value.replace(/\s/g, '').replace(',', '.')) === Number(price)) return true;
  }
  return false;
}
