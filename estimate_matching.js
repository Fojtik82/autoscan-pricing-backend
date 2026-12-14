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
