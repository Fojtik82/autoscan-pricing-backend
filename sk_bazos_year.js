const yearDigits = String.raw`(?:18|19|20)\d{2}`;
const month = String.raw`(?:0?[1-9]|1[0-2])`;
const day = String.raw`(?:0?[1-9]|[12]\d|3[01])`;
const nonYearUnits = String.raw`(?:€|eur\b|czk\b|kc\b|km\b|ccm\b|cm3\b|kw\b)`;
const yearValue = String.raw`\s*[:=–-]?\s*(?:${day}[./-]\s*)?${month}[./-]\s*(${yearDigits})\b(?!\s*${nonYearUnits})`;
const bareYearValue = String.raw`\s*[:=–-]?\s*(${yearDigits})\b(?!\s*${nonYearUnits})`;
const productionLabels = String.raw`\b(?:rok\s+(?:vyroby|v\.)|r\s*\.?\s*v\s*\.?|modelov[ye]\s+(?:rok|rocnik)|rocnik|rok)`;
const registrationLabels = String.raw`\b(?:prv(?:a|ej)|1\.)\s+(?:evidenci[ae]|registraci[ae])`;

const normalized = value => String(value ?? '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();

export function extractSkBazosYear({ title, description, model, now = new Date() }) {
  const heading = normalized(title);
  const details = normalized(description);
  const latestYear = new Date(now).getUTCFullYear() + 1;
  const isVehicleYear = value => Number(value) >= 1886 && Number(value) <= latestYear;
  const labelledYears = (value, labels) => [...value.matchAll(new RegExp(
    `${labels}(?:${yearValue}|${bareYearValue})`, 'g',
  ))].map(match => match[1] ?? match[2]).filter(isVehicleYear);

  const production = new Set([
    ...labelledYears(heading, String.raw`(?:${productionLabels}|\b(?:r\.|m\.?\s*y\.?))`),
    ...labelledYears(details, productionLabels),
  ]);
  if (production.size > 0) return production.size === 1 ? [...production][0] : null;

  // An explicitly stated first registration is the fallback for market comparisons.
  // An unlabelled date in the description can describe the advert, inspection or service.
  const registration = new Set(labelledYears(`${heading}\n${details}`, registrationLabels));
  if (registration.size > 0) return registration.size === 1 ? [...registration][0] : null;

  const modelsWithDigits = new Set(normalized(model).match(/\b\d{4}\b/g) ?? []);
  const titleWithoutDates = heading.replace(/\b\d{1,2}[.\/-]\s*(?:\d{1,2}[.\/-]\s*)?\d{4}\b|\b\d{4}[.\/-]\s*\d{1,2}\b/g, ' ');
  const titleYears = new Set([...titleWithoutDates.matchAll(new RegExp(
    String.raw`\b(${yearDigits})\b(?![.,]\d|\s*${nonYearUnits})`, 'g',
  ))].map(match => match[1]).filter(value => isVehicleYear(value) && !modelsWithDigits.has(value)));
  return titleYears.size === 1 ? [...titleYears][0] : null;
}
