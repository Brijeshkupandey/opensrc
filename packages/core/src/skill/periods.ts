/** Pre-computed calendar periods so the model never has to do date arithmetic itself. */
export interface Period {
  name: string;
  start: string;
  end: string;
}

const pad = (n: number) => String(n).padStart(2, "0");
const ymd = (d: Date) => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
const utc = (y: number, m: number, d: number) => new Date(Date.UTC(y, m, d));

export function computePeriods(todayIso: string): Period[] {
  const t = new Date(`${todayIso}T00:00:00Z`);
  const y = t.getUTCFullYear();
  const m = t.getUTCMonth();
  const d = t.getUTCDate();
  const q = Math.floor(m / 3);
  const days = (n: number) => ymd(new Date(t.getTime() - (n - 1) * 86_400_000));
  const lastDayOfMonth = (yy: number, mm: number) => utc(yy, mm + 1, 0);
  const sameDayLastYear = ymd(utc(y - 1, m, Math.min(d, lastDayOfMonth(y - 1, m).getUTCDate())));

  const dow = t.getUTCDay(); // 0 Sunday … 6 Saturday
  const back = dow === 1 ? 3 : dow === 0 ? 2 : 1; // Monday → Friday; Sunday → Friday
  const fwd = dow === 5 ? 3 : dow === 6 ? 2 : 1; // Friday → Monday; Saturday → Monday
  const prevBday = ymd(utc(y, m, d - back));
  const nextBday = ymd(utc(y, m, d + fwd));

  return [
    { name: "today", start: todayIso, end: todayIso },
    { name: "previous business day (Mon–Fri, holidays not considered)", start: prevBday, end: prevBday },
    { name: "next business day (Mon–Fri, holidays not considered)", start: nextBday, end: nextBday },
    { name: "yesterday", start: ymd(utc(y, m, d - 1)), end: ymd(utc(y, m, d - 1)) },
    { name: "this month (month to date)", start: ymd(utc(y, m, 1)), end: todayIso },
    { name: "last month", start: ymd(utc(y, m - 1, 1)), end: ymd(lastDayOfMonth(y, m - 1)) },
    { name: "month before last", start: ymd(utc(y, m - 2, 1)), end: ymd(lastDayOfMonth(y, m - 2)) },
    { name: "this quarter (quarter to date)", start: ymd(utc(y, q * 3, 1)), end: todayIso },
    { name: "last quarter", start: ymd(utc(y, q * 3 - 3, 1)), end: ymd(lastDayOfMonth(y, q * 3 - 1)) },
    { name: "same quarter last year (to same day)", start: ymd(utc(y - 1, q * 3, 1)), end: sameDayLastYear },
    { name: "this year (year to date)", start: `${y}-01-01`, end: todayIso },
    { name: "last year", start: `${y - 1}-01-01`, end: `${y - 1}-12-31` },
    { name: "last year to same day (prior YTD)", start: `${y - 1}-01-01`, end: sameDayLastYear },
    { name: "last 7 days", start: days(7), end: todayIso },
    { name: "last 30 days", start: days(30), end: todayIso },
    { name: "last 90 days", start: days(90), end: todayIso },
    {
      name: "last 12 months (full months)",
      start: ymd(utc(y, m - 12, 1)),
      end: ymd(lastDayOfMonth(y, m - 1)),
    },
  ];
}

const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

/**
 * Named date variables for templates (evaluation reference SQL, saved reports):
 * {{today}}, {{last_month_start}}, {{ytd_start}}, {{last_month_name}}, ...
 */
export function periodVariables(todayIso: string): Record<string, string> {
  const p = Object.fromEntries(computePeriods(todayIso).map((x) => [x.name, x]));
  const get = (name: string) => p[name]!;
  const t = new Date(`${todayIso}T00:00:00Z`);
  const y = t.getUTCFullYear();
  const m = t.getUTCMonth();
  const q = Math.floor(m / 3);
  const iso = (d: Date) => d.toISOString().slice(0, 10);
  return {
    today: todayIso,
    yesterday: get("yesterday").start,
    prev_bday: get("previous business day (Mon–Fri, holidays not considered)").start,
    next_bday: get("next business day (Mon–Fri, holidays not considered)").start,
    mtd_start: get("this month (month to date)").start,
    last_month_start: get("last month").start,
    last_month_end: get("last month").end,
    prev_month_start: get("month before last").start,
    prev_month_end: get("month before last").end,
    last_month_name: MONTHS[(m + 11) % 12]!,
    prev_month_name: MONTHS[(m + 10) % 12]!,
    qtd_start: get("this quarter (quarter to date)").start,
    last_quarter_start: get("last quarter").start,
    last_quarter_end: get("last quarter").end,
    q2_start: iso(new Date(Date.UTC(y, q * 3 - 6, 1))),
    q2_end: iso(new Date(Date.UTC(y, q * 3 - 3, 0))),
    ytd_start: get("this year (year to date)").start,
    last_year_start: get("last year").start,
    last_year_end: get("last year").end,
    last_year_same_day: get("last year to same day (prior YTD)").end,
    last_7_start: get("last 7 days").start,
    last_30_start: get("last 30 days").start,
    last_90_start: get("last 90 days").start,
    last_12m_start: get("last 12 months (full months)").start,
    last_12m_end: get("last 12 months (full months)").end,
  };
}

/** Replace {{name}} placeholders; unknown names throw so typos are caught. */
export function fillTemplate(text: string, vars: Record<string, string>): string {
  return text.replace(/\{\{(\w+)\}\}/g, (_, k: string) => {
    if (!(k in vars)) throw new Error(`Unknown template variable {{${k}}}`);
    return vars[k]!;
  });
}
