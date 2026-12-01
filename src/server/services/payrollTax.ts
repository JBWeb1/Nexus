/**
 * South African employees' tax for a monthly payroll: PAYE, UIF and SDL.
 *
 * Figures come from SARS: "Rates of Tax for Individuals", the Guide for Employers in respect of Employees' Tax (2027)
 * and the Budget 2026 tax guide. A tax year runs 1 March to the end of February and is named by the year it ends in
 * (the 2027 tax year is 1 March 2026 to 28 February 2027). Add next year's table here once SARS publishes it after the
 * February Budget; until then the latest table is used and the result says so.
 *
 * Method (SARS annualisation for a regular monthly employee):
 *  - regular taxable pay = salary + overtime + taxable allowances − retirement fund contributions (capped at 27.5% of
 *    remuneration and R350 000 a year), annualised × 12;
 *  - tax on the annual figure less the age rebates, divided by 12;
 *  - a bonus or other once-off payment is taxed in full in the month paid: tax on (annual + bonus) less tax on annual;
 *  - the medical scheme fees tax credit is taken off the month's tax and cannot make it negative;
 *  - UIF is 1% from the employee and 1% from the employer on pay up to R17 712 a month;
 *  - SDL is 1% of pay from the employer, only when the company is registered for SDL (annual payroll above R500 000).
 * These are figures to review: a payroll professional should check unusual cases (directors, commission earners,
 * foreign employment, fringe benefits, travel allowances, ETI).
 */

type Bracket = [upTo: number, rate: number];   // taxable income up to (inclusive), marginal rate
export type TaxTable = { year: number; brackets: Bracket[]; rebates: { primary: number; secondary: number; tertiary: number }; medical: { main: number; additional: number } };

export const TAX_TABLES: Record<number, TaxTable> = {
  // 1 March 2026 – 28 February 2027 (Budget 2026: brackets and rebates adjusted for inflation)
  2027: { year: 2027, brackets: [[245_100, 0.18], [383_100, 0.26], [530_200, 0.31], [695_800, 0.36], [887_000, 0.39], [1_878_600, 0.41], [Infinity, 0.45]],
    rebates: { primary: 17_820, secondary: 9_765, tertiary: 3_249 }, medical: { main: 376, additional: 254 } },
  // 1 March 2025 – 28 February 2026 (unchanged from the 2025 tax year)
  2026: { year: 2026, brackets: [[237_100, 0.18], [370_500, 0.26], [512_800, 0.31], [673_000, 0.36], [857_900, 0.39], [1_817_000, 0.41], [Infinity, 0.45]],
    rebates: { primary: 17_235, secondary: 9_444, tertiary: 3_145 }, medical: { main: 364, additional: 246 } },
};
export const UIF_RATE = 0.01, UIF_CEILING = 17_712, SDL_RATE = 0.01, SDL_THRESHOLD = 500_000;
export const RETIREMENT_CAP_RATE = 0.275, RETIREMENT_CAP_ANNUAL = 350_000;

const r2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

/** The tax year a pay date falls in: March 2026 to February 2027 is the 2027 tax year. */
export function taxYearOf(date: string) { const [y, m] = date.split('-').map(Number); return m >= 3 ? y + 1 : y; }
export function tableFor(date: string): { table: TaxTable; exact: boolean } {
  const y = taxYearOf(date); if (TAX_TABLES[y]) return { table: TAX_TABLES[y], exact: true };
  const latest = Math.max(...Object.keys(TAX_TABLES).map(Number)), earliest = Math.min(...Object.keys(TAX_TABLES).map(Number));
  return { table: TAX_TABLES[y > latest ? latest : earliest], exact: false };
}
/** Age on the last day of the tax year, which decides the rebates. */
export function ageAtYearEnd(birthDate: string | null | undefined, taxYear: number) {
  if (!birthDate) return null; const [by, bm, bd] = birthDate.slice(0, 10).split('-').map(Number);
  const end = new Date(Date.UTC(taxYear, 2, 0)); let age = end.getUTCFullYear() - by; if (end.getUTCMonth() + 1 < bm || (end.getUTCMonth() + 1 === bm && end.getUTCDate() < bd)) age--; return age;
}
/** Normal tax on an annual taxable income, before rebates. */
export function taxOnAnnual(income: number, t: TaxTable) {
  let tax = 0, from = 0;
  for (const [upTo, rate] of t.brackets) { if (income <= from) break; tax += (Math.min(income, upTo) - from) * rate; from = upTo; }
  return tax;
}
export function rebatesFor(age: number | null, t: TaxTable) { const a = age ?? 0; return t.rebates.primary + (a >= 65 ? t.rebates.secondary : 0) + (a >= 75 ? t.rebates.tertiary : 0); }
/** Annual tax after rebates (never below zero). */
export function annualTax(income: number, age: number | null, t: TaxTable) { return Math.max(0, taxOnAnnual(Math.max(0, income), t) - rebatesFor(age, t)); }
/** Monthly medical scheme fees tax credit for the people covered (the employee counts as the first). */
export function medicalCredit(members: number, t: TaxTable) { const m = Math.max(0, Math.floor(members || 0)); return (m >= 1 ? t.medical.main : 0) + (m >= 2 ? t.medical.main : 0) + Math.max(0, m - 2) * t.medical.additional; }
/** The tax threshold: the most a person of this age can earn in a year without paying tax. */
export function threshold(age: number | null, t: TaxTable) { return Math.round(rebatesFor(age, t) / t.brackets[0][1]); }

export type PayInput = {
  date: string;                         // pay date (decides the tax year)
  salary: number;                       // basic salary for the month
  overtime?: number; allowances?: number;  // regular taxable extras this month
  bonus?: number;                       // once-off: bonus, 13th cheque, leave pay-out
  retirement?: number;                  // employee's pension / provident / RA contribution this month
  medicalMembers?: number;              // people on the employee's medical aid (0 = none)
  medicalAid?: number;                  // employee's share of the medical aid contribution (deducted from net pay)
  otherDeductions?: number;             // loans, garnishee orders, etc. (after tax)
  birthDate?: string | null; uifExempt?: boolean; sdlRegistered?: boolean;
};
export type PayResult = {
  taxYear: number; tablesExact: boolean; age: number | null;
  gross: number; regular: number; bonus: number; retirementDeductible: number; taxableMonthly: number; annualEquivalent: number;
  payeBeforeCredit: number; medicalCredit: number; paye: number; uifEmployee: number; uifEmployer: number; sdl: number;
  deductions: number; net: number; employerCost: number;
};

export function calculatePay(p: PayInput): PayResult {
  const { table: t, exact } = tableFor(p.date); const age = ageAtYearEnd(p.birthDate, t.year);
  const regular = r2((p.salary || 0) + (p.overtime || 0) + (p.allowances || 0)), bonus = r2(p.bonus || 0), gross = r2(regular + bonus);
  // retirement contributions reduce taxable pay, up to 27.5% of remuneration and R350 000 a year
  const retirement = r2(p.retirement || 0), retirementDeductible = r2(Math.min(retirement, gross * RETIREMENT_CAP_RATE, RETIREMENT_CAP_ANNUAL / 12));
  const taxableMonthly = r2(Math.max(0, regular - retirementDeductible)), annual = taxableMonthly * 12;
  const regularTax = annualTax(annual, age, t) / 12, bonusTax = bonus > 0 ? annualTax(annual + bonus, age, t) - annualTax(annual, age, t) : 0;
  const before = r2(regularTax + bonusTax), credit = r2(Math.min(before, medicalCredit(p.medicalMembers || 0, t))), paye = r2(Math.max(0, before - credit));
  const uifBase = Math.min(gross, UIF_CEILING), uifEmployee = p.uifExempt ? 0 : r2(uifBase * UIF_RATE), uifEmployer = uifEmployee;
  const sdl = p.sdlRegistered ? r2(gross * SDL_RATE) : 0;
  const deductions = r2(paye + uifEmployee + retirement + (p.medicalAid || 0) + (p.otherDeductions || 0));
  return { taxYear: t.year, tablesExact: exact, age, gross, regular, bonus, retirementDeductible, taxableMonthly, annualEquivalent: r2(annual),
    payeBeforeCredit: before, medicalCredit: credit, paye, uifEmployee, uifEmployer, sdl, deductions, net: r2(gross - deductions), employerCost: r2(gross + uifEmployer + sdl) };
}
/** EMP201 is due on the 7th of the following month (earlier if the 7th is a weekend: SARS wants it by the last working day before). */
export function emp201DueDate(period: string) {
  const [y, m] = period.split('-').map(Number); const d = new Date(Date.UTC(y, m, 7));   // month m (0-based next month)
  while (d.getUTCDay() === 0 || d.getUTCDay() === 6) d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}
