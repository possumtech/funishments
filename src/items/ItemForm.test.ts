import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { InputError } from "../errors.ts";
import { parseItemForm } from "./ItemForm.ts";

describe("parseItemForm", () => {
  test("parses the date-only weekly form contract with durable actor subjects", () => {
    assert.deepEqual(
      parseItemForm({
        title: "  Practice piano  ",
        emoji: "🎹",
        assignee_subject: "acp://1002",
        starts_on: "2026-08-24",
        repeat: "weekly",
        interval: "2",
        weekdays: ["MO", "WE", "FR"],
        content: "ignored-raw-markdown",
      }),
      {
        title: "  Practice piano  ",
        emoji: "🎹",
        note: null,
        assigneeSubject: "1002",
        startsOn: "2026-08-24",
        recurrence: {
          repeat: "weekly",
          interval: 2,
          weekdays: ["MO", "WE", "FR"],
          monthlyMode: "monthday",
          monthday: 1,
          ordinal: 1,
          monthlyWeekday: "MO",
          yearlyMode: "date",
          yearlyMonth: 1,
          yearlyOrdinal: 1,
          yearlyWeekday: "MO",
          endMode: "never",
        },
        sticky: false,
      },
    );
  });

  test("parses yearly ordinal and UNTIL/COUNT end bounds", () => {
    const withUntil = parseItemForm({
      title: "Mother's Day card",
      emoji: "💐",
      assignee_subject: "1002",
      starts_on: "2026-01-01",
      repeat: "yearly",
      interval: "1",
      yearly_mode: "weekday",
      yearly_month: "5",
      yearly_ordinal: "2",
      yearly_weekday: "SU",
      end_mode: "until",
      until: "2030-05-31",
    });
    assert.equal(withUntil.recurrence.yearlyMode, "weekday");
    assert.equal(withUntil.recurrence.yearlyMonth, 5);
    assert.equal(withUntil.recurrence.yearlyOrdinal, 2);
    assert.equal(withUntil.recurrence.yearlyWeekday, "SU");
    assert.equal(withUntil.recurrence.endMode, "until");
    assert.equal(withUntil.recurrence.until, "2030-05-31");

    const withCount = parseItemForm({
      title: "Reading sprint",
      emoji: "📚",
      assignee_subject: "1002",
      starts_on: "2026-11-25",
      repeat: "daily",
      interval: "1",
      end_mode: "count",
      count: "14",
    });
    assert.equal(withCount.recurrence.endMode, "count");
    assert.equal(withCount.recurrence.count, 14);

    const singleDay = parseItemForm({
      title: "Spirit Day jersey",
      emoji: "👕",
      assignee_subject: "1002",
      starts_on: "2026-11-26",
      repeat: "single-day",
    });
    assert.equal(singleDay.recurrence.repeat, "single-day");
  });

  test("turns a single checkbox value into a weekday list", () => {
    const parsed = parseItemForm({
      title: "Task",
      emoji: "",
      note: "Pages 42-45\r\nOdd problems only",
      assignee_subject: "1001",
      starts_on: "2026-08-24",
      repeat: "weekly",
      interval: "1",
      weekdays: "TU",
      sticky: "1",
    });
    assert.deepEqual(parsed.recurrence.weekdays, ["TU"]);
    assert.equal(parsed.note, "Pages 42-45\r\nOdd problems only");
    assert.equal(parsed.sticky, true);

    assert.equal(
      parseItemForm({
        title: "Until done task",
        assignee_subject: "1001",
        starts_on: "2026-08-24",
        repeat: "once",
      }).sticky,
      true,
    );
    assert.equal(
      parseItemForm({
        title: "Single day task",
        assignee_subject: "1001",
        starts_on: "2026-08-24",
        repeat: "single-day",
        sticky: "1",
      }).sticky,
      false,
    );
  });

  test("rejects malformed structural fields", () => {
    assert.throws(() => parseItemForm({}), InputError);
    assert.throws(
      () =>
        parseItemForm({
          title: "Task",
          note: ["a", "b"],
          assignee_subject: "1001",
          starts_on: "2026-08-24",
          repeat: "once",
        }),
      /note/,
    );
    assert.throws(
      () =>
        parseItemForm({
          title: "Task",
          assignee_subject: "agent:inspector",
          starts_on: "2026-08-24",
          repeat: "once",
        }),
      /assignee/,
    );
    assert.throws(
      () =>
        parseItemForm({
          title: "Task",
          assignee_subject: "1001",
          starts_on: "2026-08-24",
          repeat: "hourly",
        }),
      /repeat/,
    );
    assert.throws(
      () =>
        parseItemForm({
          title: "Task",
          assignee_subject: "1001",
          starts_on: "2026-08-24",
          repeat: "daily",
          end_mode: "forever",
        }),
      /end mode/,
    );
  });
});
