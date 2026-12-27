import assert from "node:assert/strict";
import { describe, test } from "node:test";
import Recurrence, { DEFAULT_TIME_ZONE } from "./Recurrence.ts";

describe("Recurrence", () => {
  test("derives calendar dates from the clock in UTC and configured IANA zones", () => {
    const beforeMidnight = new Date("2026-03-08T04:59:59.000Z");
    const afterMidnight = new Date("2026-03-08T05:00:00.000Z");
    const beforeFallMidnight = new Date("2026-11-01T03:59:59.000Z");
    const afterFallMidnight = new Date("2026-11-01T04:00:00.000Z");

    assert.equal(DEFAULT_TIME_ZONE, "UTC");
    assert.equal(Recurrence.today(beforeMidnight), "2026-03-08");
    assert.equal(Recurrence.today(beforeMidnight, "America/New_York"), "2026-03-07");
    assert.equal(Recurrence.today(afterMidnight, "America/New_York"), "2026-03-08");
    assert.equal(Recurrence.today(beforeFallMidnight, "America/New_York"), "2026-10-31");
    assert.equal(Recurrence.today(afterFallMidnight, "America/New_York"), "2026-11-01");
  });

  test("one-time items occur only on their start date", () => {
    assert.equal(Recurrence.occursOn({ startsOn: "2026-08-23", rrule: null }, "2026-08-23"), true);
    assert.equal(Recurrence.occursOn({ startsOn: "2026-08-23", rrule: null }, "2026-08-24"), false);
  });

  test("builds and evaluates the supported weekly recurrence", () => {
    const rrule = Recurrence.build(
      {
        repeat: "weekly",
        interval: 2,
        weekdays: ["MO", "WE"],
      },
      "2026-08-24",
    );

    assert.equal(rrule, "FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,WE");
    assert.equal(Recurrence.occursOn({ startsOn: "2026-08-24", rrule }, "2026-08-24"), true);
    assert.equal(Recurrence.occursOn({ startsOn: "2026-08-24", rrule }, "2026-08-26"), true);
    assert.equal(Recurrence.occursOn({ startsOn: "2026-08-24", rrule }, "2026-08-31"), false);
    assert.equal(Recurrence.occursOn({ startsOn: "2026-08-24", rrule }, "2026-09-07"), true);
  });

  test("evaluates weekday, monthly-date, monthly-weekday, yearly-date, and yearly-ordinal rules", () => {
    const weekdays = Recurrence.build(
      { repeat: "weekdays", interval: 1, weekdays: [] },
      "2026-08-23",
    );
    const monthDate = Recurrence.build(
      {
        repeat: "monthly",
        interval: 1,
        weekdays: [],
        monthlyMode: "monthday",
        monthday: 31,
      },
      "2026-01-31",
    );
    const monthWeekday = Recurrence.build(
      {
        repeat: "monthly",
        interval: 1,
        weekdays: [],
        monthlyMode: "weekday",
        ordinal: -1,
        monthlyWeekday: "FR",
      },
      "2026-01-30",
    );
    const yearly = Recurrence.build({ repeat: "yearly", interval: 1, weekdays: [] }, "2024-02-29");
    const thanksgiving = Recurrence.build(
      {
        repeat: "yearly",
        interval: 1,
        weekdays: [],
        yearlyMode: "weekday",
        yearlyMonth: 11,
        yearlyOrdinal: 4,
        yearlyWeekday: "TH",
      },
      "2026-01-01",
    );
    const memorialDay = Recurrence.build(
      {
        repeat: "yearly",
        interval: 1,
        weekdays: [],
        yearlyMode: "weekday",
        yearlyMonth: 5,
        yearlyOrdinal: -1,
        yearlyWeekday: "MO",
      },
      "2026-01-01",
    );

    assert.equal(
      Recurrence.occursOn({ startsOn: "2026-08-23", rrule: weekdays }, "2026-08-24"),
      true,
    );
    assert.equal(
      Recurrence.occursOn({ startsOn: "2026-08-23", rrule: weekdays }, "2026-08-29"),
      false,
    );
    assert.equal(
      Recurrence.occursOn({ startsOn: "2026-01-31", rrule: monthDate }, "2026-02-28"),
      false,
    );
    assert.equal(
      Recurrence.occursOn({ startsOn: "2026-01-30", rrule: monthWeekday }, "2026-02-27"),
      true,
    );
    assert.equal(
      Recurrence.occursOn({ startsOn: "2024-02-29", rrule: yearly }, "2025-02-28"),
      false,
    );
    assert.equal(
      Recurrence.occursOn({ startsOn: "2024-02-29", rrule: yearly }, "2028-02-29"),
      true,
    );
    assert.equal(thanksgiving, "FREQ=YEARLY;BYMONTH=11;BYDAY=TH;BYSETPOS=4");
    assert.equal(
      Recurrence.occursOn({ startsOn: "2026-01-01", rrule: thanksgiving }, "2026-11-26"),
      true,
    );
    assert.equal(
      Recurrence.occursOn({ startsOn: "2026-01-01", rrule: thanksgiving }, "2027-11-25"),
      true,
    );
    assert.equal(
      Recurrence.occursOn({ startsOn: "2026-01-01", rrule: memorialDay }, "2026-05-25"),
      true,
    );
    assert.equal(
      Recurrence.occursOn({ startsOn: "2026-01-01", rrule: memorialDay }, "2027-05-31"),
      true,
    );
  });

  test("supports UNTIL and COUNT bounds, upcoming previews, and exhaustion checks", () => {
    const untilRule = Recurrence.build(
      {
        repeat: "weekdays",
        interval: 1,
        weekdays: [],
        endMode: "until",
        until: "2026-11-27",
      },
      "2026-11-25",
    );
    assert.equal(untilRule, "FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR;UNTIL=20261127");
    assert.deepEqual(
      Recurrence.upcoming({ startsOn: "2026-11-25", rrule: untilRule }, "2026-11-25", 5),
      ["2026-11-25", "2026-11-26", "2026-11-27"],
    );
    assert.deepEqual(
      Recurrence.upcoming(
        {
          startsOn: "2026-11-25",
          rrule: "FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR;UNTIL=20261127T235959Z",
        },
        "2026-11-25",
        5,
      ),
      ["2026-11-25", "2026-11-26", "2026-11-27"],
    );
    assert.equal(
      Recurrence.hasOnOrAfter({ startsOn: "2026-11-25", rrule: untilRule }, "2026-11-27"),
      true,
    );
    assert.equal(
      Recurrence.hasOnOrAfter({ startsOn: "2026-11-25", rrule: untilRule }, "2026-11-28"),
      false,
    );

    const countRule = Recurrence.build(
      {
        repeat: "weekly",
        interval: 2,
        weekdays: ["TU"],
        endMode: "count",
        count: 3,
      },
      "2026-11-24",
    );
    assert.equal(countRule, "FREQ=WEEKLY;INTERVAL=2;BYDAY=TU;COUNT=3");
    const preview = Recurrence.preview({ startsOn: "2026-11-24", rrule: countRule }, "2026-11-24");
    assert.deepEqual(preview.dates, ["2026-11-24", "2026-12-08", "2026-12-22"]);
    assert.equal(preview.hasMore, false);
    assert.match(preview.summary, /^Next: Tue, Nov 24 · Tue, Dec 8 · Tue, Dec 22$/);
    assert.equal(
      Recurrence.hasOnOrAfter({ startsOn: "2026-11-24", rrule: countRule }, "2026-12-23"),
      false,
    );
  });

  test("preserves weekly interval > 1 on Mon-Fri rather than collapsing into weekdays", () => {
    const startsOn = "2026-11-25";
    const rrule = Recurrence.build(
      {
        repeat: "weekly",
        interval: 2,
        weekdays: ["MO", "TU", "WE", "TH", "FR"],
      },
      startsOn,
    );
    assert.deepEqual(Recurrence.toInput({ startsOn, rrule }), {
      repeat: "weekly",
      interval: 2,
      weekdays: ["MO", "TU", "WE", "TH", "FR"],
    });
  });

  test("rejects invalid dates and recurrence input rather than guessing", () => {
    assert.throws(() => Recurrence.assertDate("2026-02-30"), /valid calendar date/);
    assert.throws(
      () => Recurrence.build({ repeat: "weekly", interval: 0, weekdays: [] }, "2026-08-23"),
      /interval/,
    );
    assert.throws(
      () =>
        Recurrence.build(
          { repeat: "daily", interval: 1, weekdays: [], endMode: "until", until: "2026-08-22" },
          "2026-08-23",
        ),
      /earlier than the start date/,
    );
    assert.throws(
      () =>
        Recurrence.build(
          { repeat: "daily", interval: 1, weekdays: [], endMode: "count", count: 0 },
          "2026-08-23",
        ),
      /Occurrence count/,
    );
    assert.throws(
      () =>
        Recurrence.build(
          {
            repeat: "yearly",
            interval: 1,
            weekdays: [],
            yearlyMode: "weekday",
            yearlyMonth: 13,
            yearlyOrdinal: 1,
            yearlyWeekday: "MO",
          },
          "2026-08-23",
        ),
      /Yearly month/,
    );
    assert.throws(
      () => Recurrence.occursOn({ startsOn: "2026-08-23", rrule: "NOT_A_RULE" }, "2026-08-23"),
      /recurrence/i,
    );
  });

  test("round-trips the supported whole-series editor representations", () => {
    const startsOn = "2026-08-28";
    const singleDayRrule = Recurrence.build(
      { repeat: "single-day", interval: 1, weekdays: [] },
      startsOn,
    );
    assert.equal(singleDayRrule, "FREQ=DAILY;COUNT=1");
    assert.deepEqual(Recurrence.toInput({ startsOn, rrule: singleDayRrule }), {
      repeat: "single-day",
      interval: 1,
      weekdays: [],
    });
    assert.equal(Recurrence.occursOn({ startsOn, rrule: singleDayRrule }, startsOn), true);
    assert.equal(Recurrence.occursOn({ startsOn, rrule: singleDayRrule }, "2026-08-29"), false);
    assert.equal(Recurrence.hasOnOrAfter({ startsOn, rrule: singleDayRrule }, "2026-08-29"), false);
    assert.equal(Recurrence.isRepeating({ repeat: "once" }), false);
    assert.equal(Recurrence.isRepeating({ repeat: "single-day" }), false);
    assert.equal(Recurrence.isRepeating({ repeat: "weekly", endMode: "count", count: 1 }), false);
    assert.equal(Recurrence.isRepeating({ repeat: "daily", endMode: "count", count: 2 }), true);
    assert.equal(Recurrence.isRepeating({ repeat: "daily" }), true);

    const monthly = {
      repeat: "monthly" as const,
      interval: 3,
      weekdays: [],
      monthlyMode: "weekday" as const,
      ordinal: -1 as const,
      monthlyWeekday: "FR" as const,
      endMode: "count" as const,
      count: 6,
    };
    assert.deepEqual(
      Recurrence.toInput({ startsOn, rrule: Recurrence.build(monthly, startsOn) }),
      monthly,
    );

    const yearlyOrdinal = {
      repeat: "yearly" as const,
      interval: 1,
      weekdays: [],
      yearlyMode: "weekday" as const,
      yearlyMonth: 5,
      yearlyOrdinal: 2 as const,
      yearlyWeekday: "SU" as const,
      endMode: "until" as const,
      until: "2030-12-31",
    };
    assert.deepEqual(
      Recurrence.toInput({ startsOn, rrule: Recurrence.build(yearlyOrdinal, startsOn) }),
      yearlyOrdinal,
    );
  });

  test("resolves latestOnOrBefore and previousBefore across recurring schedules", () => {
    const monthly = {
      startsOn: "2026-12-01",
      rrule: "FREQ=MONTHLY;BYMONTHDAY=1",
    };
    assert.equal(Recurrence.latestOnOrBefore(monthly, "2026-11-30"), null);
    assert.equal(Recurrence.latestOnOrBefore(monthly, "2026-12-01"), "2026-12-01");
    assert.equal(Recurrence.latestOnOrBefore(monthly, "2026-12-15"), "2026-12-01");
    assert.equal(Recurrence.latestOnOrBefore(monthly, "2027-01-01"), "2027-01-01");
    assert.equal(Recurrence.previousBefore(monthly, "2026-12-01"), null);
    assert.equal(Recurrence.previousBefore(monthly, "2027-01-01"), "2026-12-01");
    assert.equal(Recurrence.previousBefore(monthly, "2027-02-01"), "2027-01-01");

    const bounded = {
      startsOn: "2026-12-01",
      rrule: "FREQ=MONTHLY;BYMONTHDAY=1;COUNT=2",
    };
    assert.equal(Recurrence.latestOnOrBefore(bounded, "2027-03-15"), "2027-01-01");
    assert.equal(Recurrence.previousBefore(bounded, "2027-01-01"), "2026-12-01");
  });

  test("encodes and decodes Plurnk VALUE=DATE and agent-authored rules", () => {
    const onceEncoded = Recurrence.toPlurnkSchedule(
      { startsOn: "2026-12-21", rrule: null },
      true,
      "America/New_York",
    );
    assert.equal(onceEncoded.rule, "DTSTART;TZID=America/New_York;VALUE=DATE:20261221");
    assert.equal(onceEncoded.sticky, true);
    assert.equal(onceEncoded.ephemeral, true);
    const onceDecoded = Recurrence.fromPlurnkRule(onceEncoded.rule, true, "America/New_York");
    assert.equal(onceDecoded.startsOn, "2026-12-21");
    assert.equal(onceDecoded.rrule, null);
    assert.equal(onceDecoded.sticky, true);

    const singleDayEncoded = Recurrence.toPlurnkSchedule(
      { startsOn: "2026-12-21", rrule: "FREQ=DAILY;COUNT=1" },
      true,
      "America/New_York",
    );
    assert.equal(singleDayEncoded.rule, "DTSTART;TZID=America/New_York;VALUE=DATE:20261221");
    assert.equal(singleDayEncoded.sticky, false);
    assert.equal(singleDayEncoded.ephemeral, true);

    const boundedEncoded = Recurrence.toPlurnkSchedule(
      { startsOn: "2026-12-21", rrule: "FREQ=WEEKLY;COUNT=3" },
      false,
      "America/New_York",
    );
    assert.equal(boundedEncoded.ephemeral, true);

    const unboundedEncoded = Recurrence.toPlurnkSchedule(
      { startsOn: "2026-12-21", rrule: "FREQ=DAILY" },
      false,
      "America/New_York",
    );
    assert.equal(unboundedEncoded.ephemeral, undefined);
    const singleDayDecoded = Recurrence.fromPlurnkRule(
      singleDayEncoded.rule,
      false,
      "America/New_York",
    );
    assert.equal(singleDayDecoded.startsOn, "2026-12-21");
    assert.equal(singleDayDecoded.rrule, "FREQ=DAILY;COUNT=1");

    const legacyCountOneDecoded = Recurrence.fromPlurnkRule(
      "DTSTART;TZID=America/New_York;VALUE=DATE:20261221\nRRULE:FREQ=DAILY;COUNT=1",
      true,
      "America/New_York",
    );
    assert.equal(legacyCountOneDecoded.startsOn, "2026-12-21");
    assert.equal(legacyCountOneDecoded.rrule, null);

    const prefixedMonthly = Recurrence.fromPlurnkRule(
      "DTSTART;TZID=America/New_York;VALUE=DATE:20260130\nRRULE:FREQ=MONTHLY;BYDAY=-1FR",
      true,
      "America/New_York",
    );
    assert.deepEqual(
      Recurrence.toInput({ startsOn: prefixedMonthly.startsOn, rrule: prefixedMonthly.rrule }),
      {
        repeat: "monthly",
        interval: 1,
        weekdays: [],
        monthlyMode: "weekday",
        ordinal: -1,
        monthlyWeekday: "FR",
      },
    );

    const agentTimed = Recurrence.fromPlurnkRule(
      "DTSTART;TZID=America/New_York:20261221T080000\nRRULE:FREQ=WEEKLY;BYDAY=MO,WE,FR",
      false,
      "America/New_York",
    );
    assert.equal(agentTimed.startsOn, "2026-12-21");
    assert.equal(Recurrence.occursOn(agentTimed.parsed, "2026-12-21"), true);
    assert.equal(Recurrence.occursOn(agentTimed.parsed, "2026-12-22"), false);
  });
});
