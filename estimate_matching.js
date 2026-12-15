import { assessSpec } from './comparison_policy.js';
import { foldVariant, matchesEngine } from './vehicle_variant.js';

// Keep this normalization local to estimates. Do not split arbitrary codes,
// kW figures or displacement in cc into a decimal engine and a suffix.
function engineText(value) {
  return String(value ?? '').replace(
    /\b([0-8][., ][0-9])(?=(?:tsi|tfsi|tdi|hdi|dci|crdi|mpi|ecoboost|tce|vvt)\b)/gi,
    '$1 ',
  );
}

export function matchesEstimateEngine(requested, description) {
  return matchesEngine(engineText(requested), engineText(description));
}

// European 2009 CX-7, MZR-CD 2.2 (127 kW / 173 PS), Mazda press kit p. 14:
// https://pt.mazda-press.com/api/assets/download/53a49b0b-a9de-45b6-a246-921e68dd1f1b_Pdf#page=14
// Use only the original request, never a fuel inferred from other listings.
function cx7Diesel(spec) {
  const fuel = foldVariant(spec.fuel);
  return foldVariant(spec.brand || spec.make) === 'mazda' && /^cx ?7$/.test(foldVariant(spec.model)) &&
    Number(spec.year) === 2009 && Number(spec.kw ?? spec.powerKw ?? spec.power) === 127 &&
    /^(nafta|diesel)$/.test(fuel) &&
    (!spec.powertrain || foldVariant(spec.powertrain) === 'diesel') &&
    (!spec.engine_ccm || Number(spec.engine_ccm) === 2184) &&
    (!spec.engine_l || Number(String(spec.engine_l).replace(',', '.')) === 2.2);
}

export function isCX7DieselRequest(input) {
  return input.market === 'CZ' && input.exact_year === true && cx7Diesel(input) &&
    /^2[.,]2$/.test(String(input.motor || input.engine).trim());
}

export function cx7EngineEvidence(row) {
  if (!cx7Diesel(row)) return null;
  // Neither the 7 in "CX-7,2.2D" nor the date of the next inspection
  // should be read as part of a displacement or a power figure.
  const text = [row.motor, row.title].join(' ')
    .replace(/\bcx[\s-]*7\b/gi, ' ')
    .replace(/\bstk\s*(?:do\s*)?\d{1,2}[./]\d{1,2}(?:[./]\d{2,4})?\b/gi, ' ');
  const words = foldVariant(text);
  if (/\bcx ?\d|\b(?:benzin\w*|petrol|gasoline|lpg|cng|hybrid|disi|skyactiv|tsi|tdi|hdi|dci)\b/.test(words)) return null;
  let direct = Boolean(row.engine_ccm || row.engine_l);
  for (const [, power] of text.matchAll(/\b(\d+(?:[.,]\d+)?)\s*kw\b/gi)) {
    if (Number(power.replace(',', '.')) !== 127) return null;
  }
  for (const [, size] of text.matchAll(/\b(\d[.,]\d0*)(?!\d)/g)) {
    if (Number(size.replace(',', '.')) !== 2.2) return null;
    direct = true;
  }
  for (const [, size] of text.matchAll(/\b(\d\s?\d{3})\s*(?:ccm|cc|cm[³3])/gi)) {
    if (Number(size.replace(/\s/g, '')) !== 2184) return null;
    direct = true;
  }
  if (direct) return 'direct';
  // Only an absent size or a plain restatement of the verified specs.
  // Unrecognized engine designations are not missing data.
  const rest = foldVariant(row.motor).replace(/\b(?:127 ?kw|diesel|nafta|mzr ?cd|r2)\b/g, '').trim();
  return rest ? null : 'inferred';
}

function specText(kind, value) {
  const text = foldVariant(value);
  if (kind === 'drive') {
    if (/^(pohon prednich kol|predni pohon)$/.test(text)) return 'fwd';
    if (/^(pohon zadnich kol|zadni pohon)$/.test(text)) return 'rwd';
    if (/^(pohon vsech kol|pohon 4x4|4 ?matic)$/.test(text)) return 'awd';
  }
  return text;
}

// A title may veto conflicting structured fields. It cannot supply the
// missing structured confirmation required by the strict comparison path.
export function estimateSpec(kind, requested, raw, normalized, title) {
  if (kind !== 'drive' && kind !== 'transmission') return false;
  if (!requested) return true;
  const wanted = specText(kind, requested);
  if (!wanted) return false;
  const source = specText(kind, raw);
  const stored = specText(kind, normalized);
  const structured = assessSpec(kind, wanted, source, stored);
  if (!structured.include || structured.unknown) return false;
  if (!title) return true;
  const heading = kind === 'drive' ? foldVariant(title).replace(/\b4 ?matic\b/g, 'awd') : title;
  return assessSpec(kind, wanted, source, stored, heading).include;
}

export function isGL450Request(brand, model) {
  return /^mercedes(?: ?benz)?$/.test(foldVariant(brand)) &&
    /^gl ?450(?: ?4 ?matic)?$/.test(foldVariant(model));
}

// The caller also checks structured gasoline fuel and the Mercedes brand.
// GL on its own or a displacement/power figure cannot establish the trim.
export function matchesGL450(model, motor, title) {
  const fields = [model, motor, title].map(foldVariant);
  const text = fields.join(' ');
  if (/\b(?:gl[abceks]|ml)\d*\b|\bgl ?(?!450\b)\d{2,3}\b/.test(text)) return false;
  if (/\b(?:cdi|blue ?tec|diesel|nafta|lpg|cng|hybrid|phev|hev)\b|450 ?(?:cdi|d|lpg|blue ?tec)\b/.test(text)) return false;
  return fields.some(field => /\bgl ?450(?:4matic)?\b(?! (?:000|km|kw|kc|eur)\b)/.test(field)) ||
    (fields[0] === 'gl' && /^450(?: ?4 ?matic\b|$)/.test(fields[1]));
}

// Interior years only. The caller intersects these bounds with its small
// search window and still enforces the body variant, fuel and engine.
// Renault Group, "Scénic: same name, new everything else!" (Scénic IV).
// Mercedes-Benz, Model Designation Historical Document (164.871 GL 450).
export function generationYears(brand, model, year) {
  if (!Number.isInteger(year)) return null;
  if (year >= 2017 && year <= 2021 && foldVariant(brand) === 'renault' &&
      /^(?:megane)?(?:grand)?scenic$|^grandmeganescenic$/.test(foldVariant(model).replaceAll(' ', ''))) {
    return [2017, 2021];
  }
  if (year >= 2007 && year <= 2011 && isGL450Request(brand, model)) return [2007, 2011];
  return null;
}
