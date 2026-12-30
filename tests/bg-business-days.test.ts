import { describe, expect, it } from "vitest";
import {
  addBulgarianBusinessDays,
  countElapsedBulgarianBusinessDays,
  formatIsoDate,
  getBulgarianPublicHolidays,
  getOrthodoxEasterSunday,
  isBulgarianBusinessDay,
  isPickupReminderEligible,
} from "../src/holidays/bg-business-days.js";

describe("Bulgarian public holidays & 5-business-day calculation", () => {
  it("computes Orthodox Easter Sunday accurately across multiple years", () => {
    expect(formatIsoDate(getOrthodoxEasterSunday(2025))).toBe("2025-04-20");
    expect(formatIsoDate(getOrthodoxEasterSunday(2026))).toBe("2026-04-12");
    expect(formatIsoDate(getOrthodoxEasterSunday(2027))).toBe("2027-05-02");
    expect(formatIsoDate(getOrthodoxEasterSunday(2028))).toBe("2028-04-16");
  });

  it("includes Good Friday, Holy Saturday, Easter Sunday, Easter Monday", () => {
    const h2026 = getBulgarianPublicHolidays(2026);
    expect(h2026.has("2026-04-10")).toBe(true); // Good Friday
    expect(h2026.has("2026-04-11")).toBe(true); // Holy Saturday
    expect(h2026.has("2026-04-12")).toBe(true); // Easter Sunday
    expect(h2026.has("2026-04-13")).toBe(true); // Easter Monday
  });

  it("applies Labour Code Art. 154(2) substitute workday rule for weekend fixed holidays", () => {
    const h2026 = getBulgarianPublicHolidays(2026);
    // 2026-05-24 is Sunday -> Monday 2026-05-25 is a substitute non-working day
    expect(h2026.has("2026-05-25")).toBe(true);
    // 2026-09-06 is Sunday -> Monday 2026-09-07 is a substitute non-working day
    expect(h2026.has("2026-09-07")).toBe(true);
    // 2026-12-26 is Saturday -> Monday 2026-12-28 is a substitute non-working day
    expect(h2026.has("2026-12-28")).toBe(true);

    // 2027: May 1 is Saturday, May 2 is Easter Sunday, May 3 is Easter Monday -> substitute for May 1 shifts to Tuesday May 4
    const h2027 = getBulgarianPublicHolidays(2027);
    expect(h2027.has("2027-05-04")).toBe(true);
  });

  it("skips weekends and Bulgarian holidays when counting 5 business days", () => {
    // Ready on Thursday 2026-04-09 (right before Orthodox Easter weekend Apr 10-13)
    // Business days after Apr 9:
    // 1: Tue Apr 14, 2: Wed Apr 15, 3: Thu Apr 16, 4: Fri Apr 17, 5: Mon Apr 20
    const readyAt = new Date("2026-04-09T10:00:00+03:00");
    expect(countElapsedBulgarianBusinessDays(readyAt, new Date("2026-04-17T12:00:00+03:00"))).toBe(4);
    expect(isPickupReminderEligible(readyAt, new Date("2026-04-17T12:00:00+03:00"), 5)).toBe(false);

    expect(countElapsedBulgarianBusinessDays(readyAt, new Date("2026-04-20T09:00:00+03:00"))).toBe(5);
    expect(isPickupReminderEligible(readyAt, new Date("2026-04-20T09:00:00+03:00"), 5)).toBe(true);
  });

  it("adds business days accurately across Liberation Day (Mar 3)", () => {
    // 2026-03-03 is Tuesday (Liberation Day)
    expect(isBulgarianBusinessDay({ year: 2026, month: 3, day: 3 })).toBe(false);
    const target = addBulgarianBusinessDays({ year: 2026, month: 3, day: 2 }, 5);
    // Mar 4 (1), Mar 5 (2), Mar 6 (3), Mar 9 (4), Mar 10 (5)
    expect(formatIsoDate(target)).toBe("2026-03-10");
  });
});
