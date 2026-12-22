import { MONTH_NAMES, formatPeriod, monthEnd, type ValidationStatus } from '@docchase/shared';

type Result = Exclude<ValidationStatus, 'pending'>;
const TYPES: [string, RegExp][] = [
  ['Credit card statement', /credit\s+card\s+statement/i], ['Loan statement', /loan\s+(account\s+)?statement/i], ['Bank statement', /bank\s+statement|statement\s+of\s+account|closing\s+balance/i],
  ['Payroll report', /pay\s?roll|pay\s?slip|gross\s+pay/i], ['Purchase invoice', /purchase\s+invoice/i], ['Sales invoice', /sales\s+invoice/i], ['Tax receipt', /tax\s+payment|tax\s+receipt/i], ['Expense receipt', /expense\s+receipt/i],
];
export const detectType = (text: string): string | null => TYPES.find(([, re]) => re.test(text))?.[0] ?? null;

/** Month/year mentions as `YYYY-MM`, most frequent first. Day/month order is ambiguous in 01/02/2026, so such dates are ignored. */
export const detectPeriods = (text: string): string[] => {
  const counts = new Map<string, number>();
  const add = (year: number, month: number): void => { if (year >= 2000 && year <= 2100 && month >= 1 && month <= 12) { const k = `${year}-${String(month).padStart(2, '0')}`; counts.set(k, (counts.get(k) ?? 0) + 1); } };
  const names = MONTH_NAMES.map((m) => m.slice(0, 3)).join('|');
  for (const m of text.matchAll(new RegExp(`\\b(${names})[a-z]*\\.?\\s*(?:\\d{1,2}(?:st|nd|rd|th)?,?\\s+)?[-/,]?\\s*(20\\d{2})\\b`, 'gi'))) add(Number(m[2]), MONTH_NAMES.findIndex((n) => n.toLowerCase().startsWith(m[1]!.toLowerCase())) + 1);
  for (const m of text.matchAll(/\b(20\d{2})[-/](0[1-9]|1[0-2])\b/g)) add(Number(m[1]), Number(m[2]));
  for (const m of text.matchAll(/(?<![\d/])(0?[1-9]|1[0-2])\/(20\d{2})\b/g)) add(Number(m[2]), Number(m[1]));
  for (const m of text.matchAll(/\b(\d{1,2})\/(\d{1,2})\/(20\d{2})\b/g)) { const [a, b] = [Number(m[1]), Number(m[2])]; if (a > 12) add(Number(m[3]), b); else if (b > 12) add(Number(m[3]), a); }
  return [...counts].sort((a, b) => b[1] - a[1] || b[0].localeCompare(a[0])).map(([k]) => k);
};
export const comparePeriods = (periods: string[], start: string, end: string): { key: string; kind: 'heuristic'; status: Result; message: string } => {
  const wanted = formatPeriod(start, end);
  if (periods.some((p) => p >= start.slice(0, 7) && p <= end.slice(0, 7))) return { key: 'period', kind: 'heuristic', status: 'passed', message: `The document mentions ${wanted}, as requested` };
  const found = formatPeriod(`${periods[0]}-01`, monthEnd(`${periods[0]}-01`));
  return { key: 'period', kind: 'heuristic', status: 'warning', message: `The uploaded document appears to belong to ${found}. ${wanted} was requested.` };
};
export const overallStatus = (all: Result[]): Result => (['failed', 'warning', 'manual_review'] as const).find((s) => all.includes(s)) ?? 'passed';
