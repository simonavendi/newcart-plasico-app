/**
 * Bulgarian Business Days & Public Holidays Engine (Europe/Sofia)
 *
 * Implements Bulgarian Labour Code Art. 154:
 * - Fixed national holidays: Jan 1, Mar 3, May 1, May 6, May 24, Sep 6, Sep 22, Dec 24, Dec 25, Dec 26.
 * - Movable Orthodox Easter holidays: Good Friday, Holy Saturday, Easter Sunday, Easter Monday.
 * - Art. 154(2) substitution rule: When a fixed holiday falls on Saturday or Sunday,
 *   the next working day (not already a holiday or weekend) becomes a non-working day.
 */

export interface CalendarDate {
  year: number;
  month: number; // 1-12
  day: number; // 1-31
}

export function formatIsoDate(d: CalendarDate): string {
  return `${String(d.year).padStart(4, "0")}-${String(d.month).padStart(2, "0")}-${String(d.day).padStart(2, "0")}`;
}

export function parseIsoDate(iso: string): CalendarDate {
  const [y, m, d] = iso.split("-").map((n) => Number.parseInt(n, 10));
  return { year: y, month: m, day: d };
}

export function addCalendarDays(d: CalendarDate, days: number): CalendarDate {
  const utc = new Date(Date.UTC(d.year, d.month - 1, d.day + days));
  return {
    year: utc.getUTCFullYear(),
    month: utc.getUTCMonth() + 1,
    day: utc.getUTCDate(),
  };
}

/**
 * 0 = Sunday, 1 = Monday, ..., 6 = Saturday
 */
export function getDayOfWeek(d: CalendarDate): number {
  return new Date(Date.UTC(d.year, d.month - 1, d.day)).getUTCDay();
}

/**
 * Converts a JS Date to a CalendarDate in the Europe/Sofia timezone.
 */
export function toSofiaCalendarDate(date: Date): CalendarDate {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Sofia",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);

  const year = Number.parseInt(parts.find((p) => p.type === "year")?.value || "1970", 10);
  const month = Number.parseInt(parts.find((p) => p.type === "month")?.value || "1", 10);
  const day = Number.parseInt(parts.find((p) => p.type === "day")?.value || "1", 10);
  return { year, month, day };
}

/**
 * Computes Orthodox Easter Sunday (Gregorian calendar) using Meeus's Julian Easter algorithm.
 */
export function getOrthodoxEasterSunday(year: number): CalendarDate {
  const a = year % 4;
  const b = year % 7;
  const c = year % 19;
  const d = (19 * c + 15) % 30;
  const e = (2 * a + 4 * b - d + 34) % 7;
  const julianMonth = Math.floor((d + e + 114) / 31); // 3 = March, 4 = April
  const julianDay = ((d + e + 114) % 31) + 1;

  // Julian to Gregorian offset (13 days for 1900-2099)
  const century = Math.floor(year / 100);
  const gregorianOffset = century - Math.floor(century / 4) - 2;

  return addCalendarDays({ year, month: julianMonth, day: julianDay }, gregorianOffset);
}

const FIXED_HOLIDAYS: Array<[number, number]> = [
  [1, 1],   // Нова година
  [3, 3],   // Ден на Освобождението
  [5, 1],   // Ден на труда
  [5, 6],   // Гергьовден
  [5, 24],  // Ден на българската просвета и култура
  [9, 6],   // Ден на Съединението
  [9, 22],  // Ден на Независимостта
  [12, 24], // Бъдни вечер
  [12, 25], // Рождество Христово 1
  [12, 26], // Рождество Христово 2
];

const holidayCache = new Map<number, Set<string>>();

/**
 * Returns the set of ISO date strings (YYYY-MM-DD) for all Bulgarian official
 * non-working public holidays in the given year, including substitute days
 * under Labour Code Art. 154(2).
 */
export function getBulgarianPublicHolidays(year: number): Set<string> {
  const cached = holidayCache.get(year);
  if (cached) return cached;

  const holidays = new Set<string>();

  // 1. Movable Orthodox Easter holidays (Good Friday, Holy Saturday, Easter Sunday, Easter Monday)
  const easterSunday = getOrthodoxEasterSunday(year);
  for (const offset of [-2, -1, 0, 1]) {
    holidays.add(formatIsoDate(addCalendarDays(easterSunday, offset)));
  }

  // 2. Fixed holidays
  const fixedDates = FIXED_HOLIDAYS.map(([month, day]) => ({ year, month, day }));
  for (const d of fixedDates) {
    holidays.add(formatIsoDate(d));
  }

  // 3. Art. 154(2) substitution: each fixed holiday on Saturday or Sunday grants
  //    the next available working day as a substitute public holiday.
  for (const d of fixedDates) {
    const dow = getDayOfWeek(d);
    if (dow === 0 || dow === 6) {
      let candidate = addCalendarDays(d, 1);
      while (true) {
        const cDow = getDayOfWeek(candidate);
        const cIso = formatIsoDate(candidate);
        if (cDow !== 0 && cDow !== 6 && !holidays.has(cIso)) {
          holidays.add(cIso);
          break;
        }
        candidate = addCalendarDays(candidate, 1);
      }
    }
  }

  holidayCache.set(year, holidays);
  return holidays;
}

/**
 * Returns true if the given calendar date is a Bulgarian business day
 * (Monday-Friday and not a Bulgarian public holiday or substitute holiday).
 */
export function isBulgarianBusinessDay(d: CalendarDate): boolean {
  const dow = getDayOfWeek(d);
  if (dow === 0 || dow === 6) return false;
  // Also check previous year's holidays in case Dec 24-26 spillover ever touched Jan 1 (covered by Jan 1 anyway)
  const holidays = getBulgarianPublicHolidays(d.year);
  return !holidays.has(formatIsoDate(d));
}

/**
 * Adds N Bulgarian business days to a starting calendar date.
 */
export function addBulgarianBusinessDays(start: CalendarDate, businessDays: number): CalendarDate {
  if (businessDays <= 0) return start;
  let current = start;
  let remaining = businessDays;
  while (remaining > 0) {
    current = addCalendarDays(current, 1);
    if (isBulgarianBusinessDay(current)) {
      remaining -= 1;
    }
  }
  return current;
}

/**
 * Counts how many full Bulgarian business days have elapsed strictly after
 * `readyForCollectionAt` up to `now` (evaluated in Europe/Sofia calendar days).
 */
export function countElapsedBulgarianBusinessDays(readyForCollectionAt: Date, now: Date): number {
  const start = toSofiaCalendarDate(readyForCollectionAt);
  const end = toSofiaCalendarDate(now);
  const startIso = formatIsoDate(start);
  const endIso = formatIsoDate(end);

  if (endIso <= startIso) return 0;

  let count = 0;
  let cursor = start;
  while (formatIsoDate(cursor) < endIso) {
    cursor = addCalendarDays(cursor, 1);
    if (isBulgarianBusinessDay(cursor)) {
      count += 1;
    }
  }
  return count;
}

/**
 * Returns true when at least `requiredBusinessDays` (default 5) Bulgarian business days
 * have elapsed since the parcel became ready for collection.
 */
export function isPickupReminderEligible(
  readyForCollectionAt: Date,
  now: Date,
  requiredBusinessDays = 5
): boolean {
  return countElapsedBulgarianBusinessDays(readyForCollectionAt, now) >= requiredBusinessDays;
}
