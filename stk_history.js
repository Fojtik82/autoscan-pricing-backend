export const CAROFFICE_STK_HISTORY_URL = 'https://caroffice-dealer.cz/api/carprice/stk/history';

function isoDay(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const timestamp = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString().slice(0, 10) === value
    ? value : null;
}

function cleanEntry(entry, safeText) {
  const date = isoDay(entry?.date);
  if (!date) return null;
  const type = safeText(entry.type);
  const kind = entry.inspectionKind;
  const resultCode = String(entry.resultCode ?? '');
  const nextInspectionDate = isoDay(entry.nextInspectionDate);
  const result = {
    date,
    type: /^[\p{L}\p{M} .,/()-]{1,160}$/u.test(type) ? type.trim() : '',
    odometer: Number.isSafeInteger(entry.odometer) && entry.odometer >= 0 ? entry.odometer : null,
  };
  if (kind === 'technical' || kind === 'emissions') result.inspectionKind = kind;
  if (/^\d{1,8}$/.test(resultCode)) result.resultCode = resultCode;
  if (nextInspectionDate) result.nextInspectionDate = nextInspectionDate;
  if (Array.isArray(entry.defects) && entry.defects.length <= 256) {
    const defects = entry.defects.flatMap(defect => {
      const code = safeText(defect?.code);
      const severity = defect?.severity;
      if (!/^[\da-z][\da-z.()/_-]{0,63}$/i.test(code) || !['A', 'B', 'C'].includes(severity)) return [];
      return [{ code, severity }];
    });
    if (defects.length || !entry.defects.length) result.defects = defects;
  }
  if (result.odometer === null && !result.type && !result.inspectionKind &&
      !result.resultCode && !result.nextInspectionDate && !result.defects?.length) return null;
  return result;
}

// The service bridges the official inspection index, not saved dealer reports.
// Strip the echoed VIN, protocol IDs and any fields outside this allowlist.
export function sanitizeStkHistory(payload, vin, safeText) {
  if (payload?.vin !== vin || !Array.isArray(payload.entries) || payload.entries.length > 1500) return null;
  const from = isoDay(payload.coverage?.from);
  const to = isoDay(payload.coverage?.to);
  if (!from || !to || from > to) return null;
  const entries = payload.entries.map(entry => cleanEntry(entry, safeText)).filter(Boolean);
  if (payload.entries.length && !entries.length) return null;
  return {
    coverage: { from, to, complete: payload.coverage.complete === true },
    entries: entries.sort((a, b) => a.date.localeCompare(b.date)),
  };
}
