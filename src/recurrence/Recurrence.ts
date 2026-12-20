import rrulePackage from "rrule";
import { InputError } from "../errors.ts";

const { RRule } = rrulePackage;
type RRuleInstance = InstanceType<typeof RRule>;

export const DEFAULT_TIME_ZONE = "UTC";

const WEEKDAYS = ["MO", "TU", "WE", "TH", "FR", "SA", "SU"] as const;
const ORDINALS = [1, 2, 3, 4, -1] as const;
const FREQUENCIES = new Set([RRule.DAILY, RRule.WEEKLY, RRule.MONTHLY, RRule.YEARLY]);
const MAX_COUNT = 999;

export type Weekday = (typeof WEEKDAYS)[number];
export type Repeat = "once" | "single-day" | "daily" | "weekdays" | "weekly" | "monthly" | "yearly";
export type MonthlyMode = "monthday" | "weekday";
export type YearlyMode = "date" | "weekday";
export type EndMode = "never" | "until" | "count";
export type Ordinal = (typeof ORDINALS)[number];

export interface RecurrenceInput {
  repeat: Repeat;
  interval: number;
  weekdays: Weekday[];
  monthlyMode?: MonthlyMode;
  monthday?: number;
  ordinal?: Ordinal;
  monthlyWeekday?: Weekday;
  yearlyMode?: YearlyMode;
  yearlyMonth?: number;
  yearlyOrdinal?: Ordinal;
  yearlyWeekday?: Weekday;
  endMode?: EndMode;
  until?: string;
  count?: number;
}

export interface Schedule {
  startsOn: string;
  rrule: string | null;
}

export interface RecurrencePreview {
  dates: string[];
  hasMore: boolean;
  summary: string;
}

const PREVIEW_DATE_FORMATTER = new Intl.DateTimeFormat("en-US", {
  timeZone: "UTC",
  weekday: "short",
  month: "short",
  day: "numeric",
});

const PREVIEW_YEAR_FORMATTER = new Intl.DateTimeFormat("en-US", {
  timeZone: "UTC",
  weekday: "short",
  month: "short",
  day: "numeric",
  year: "numeric",
});

function asDate(value: string): Date {
  const [year, month, day] = value.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day));
}

function toIsoDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function dateParts(value: string): { year: number; month: number; day: number } {
  const [year, month, day] = value.split("-").map(Number);
  return { year, month, day };
}

function appendInterval(parts: string[], interval: number): void {
  if (!Number.isSafeInteger(interval) || interval < 1 || interval > 366) {
    throw new InputError("Recurrence interval must be an integer between 1 and 366.");
  }
  if (interval !== 1) parts.push(`INTERVAL=${interval}`);
}

function appendEndCondition(parts: string[], input: RecurrenceInput, startsOn: string): void {
  const endMode = input.endMode ?? "never";
  if (endMode === "never") return;
  if (endMode === "until") {
    if (!input.until) {
      throw new InputError("End date is required when ending on a date.");
    }
    const until = Recurrence.assertDate(input.until);
    if (until < startsOn) {
      throw new InputError("End date cannot be earlier than the start date.");
    }
    parts.push(`UNTIL=${until.replaceAll("-", "")}T235959Z`);
    return;
  }
  if (endMode === "count") {
    const count = Number(input.count);
    if (!Number.isSafeInteger(count) || count < 1 || count > MAX_COUNT) {
      throw new InputError(`Occurrence count must be an integer between 1 and ${MAX_COUNT}.`);
    }
    parts.push(`COUNT=${count}`);
    return;
  }
  throw new InputError("Unsupported recurrence end condition.");
}

function normalizeWeekdays(values: readonly string[]): Weekday[] {
  const unique = new Set(values);
  for (const value of unique) {
    if (!WEEKDAYS.includes(value as Weekday)) {
      throw new InputError(`Unsupported weekday: ${value}.`);
    }
  }
  return WEEKDAYS.filter((weekday) => unique.has(weekday));
}

function weekdaysFromOption(value: unknown): Weekday[] {
  const values = value === undefined ? [] : Array.isArray(value) ? value : [value];
  const indexes = values.map((weekday) => {
    if (typeof weekday === "number") return weekday;
    if (weekday && typeof weekday === "object" && "weekday" in weekday) {
      return Number((weekday as { weekday: unknown }).weekday);
    }
    return Number.NaN;
  });
  if (indexes.some((index) => !Number.isInteger(index) || index < 0 || index > 6)) {
    throw new InputError("The recurrence rule contains an unsupported weekday.");
  }
  return indexes.map((index) => WEEKDAYS[index] as Weekday);
}

function firstNumber(value: unknown, fallback: number): number {
  const candidate = Array.isArray(value) ? value[0] : value;
  return typeof candidate === "number" ? candidate : fallback;
}

function endInputFromOptions(options: {
  until?: Date | null;
  count?: number | null;
}): Partial<Pick<RecurrenceInput, "endMode" | "until" | "count">> {
  if (options.until instanceof Date && !Number.isNaN(options.until.getTime())) {
    return {
      endMode: "until",
      until: toIsoDate(options.until),
    };
  }
  if (typeof options.count === "number" && Number.isSafeInteger(options.count)) {
    return {
      endMode: "count",
      count: options.count,
    };
  }
  return {};
}

// biome-ignore lint/complexity/noStaticOnlyClass: the recurrence boundary is one named capability.
export default class Recurrence {
  static assertDate(value: string): string {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
      throw new InputError("Date must use YYYY-MM-DD notation.");
    }
    const { year, month, day } = dateParts(value);
    const date = asDate(value);
    if (
      date.getUTCFullYear() !== year ||
      date.getUTCMonth() !== month - 1 ||
      date.getUTCDate() !== day
    ) {
      throw new InputError(`${value} is not a valid calendar date.`);
    }
    return value;
  }

  static today(now = new Date(), timeZone = DEFAULT_TIME_ZONE): string {
    const formatter = new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    });
    const parts = Object.fromEntries(
      formatter.formatToParts(now).map(({ type, value }) => [type, value]),
    );
    return `${parts.year}-${parts.month}-${parts.day}`;
  }

  static isRepeating(input: Pick<RecurrenceInput, "repeat" | "endMode" | "count">): boolean {
    return (
      input.repeat !== "once" &&
      input.repeat !== "single-day" &&
      !(input.endMode === "count" && input.count === 1)
    );
  }

  static build(input: RecurrenceInput, startsOn: string): string | null {
    Recurrence.assertDate(startsOn);
    const interval = Number(input.interval);
    if (input.repeat === "once") return null;
    if (input.repeat === "single-day") return "FREQ=DAILY;COUNT=1";

    const parts: string[] = [];
    if (input.repeat === "daily") {
      parts.push("FREQ=DAILY");
      appendInterval(parts, interval);
    } else if (input.repeat === "weekdays") {
      parts.push("FREQ=WEEKLY");
      appendInterval(parts, 1);
      parts.push("BYDAY=MO,TU,WE,TH,FR");
    } else if (input.repeat === "weekly") {
      parts.push("FREQ=WEEKLY");
      appendInterval(parts, interval);
      const weekdays = normalizeWeekdays(input.weekdays);
      if (weekdays.length > 0) parts.push(`BYDAY=${weekdays.join(",")}`);
    } else if (input.repeat === "monthly") {
      parts.push("FREQ=MONTHLY");
      appendInterval(parts, interval);
      if ((input.monthlyMode ?? "monthday") === "weekday") {
        const ordinal = Number(input.ordinal);
        const weekday = input.monthlyWeekday;
        if (!ORDINALS.includes(ordinal as Ordinal) || !weekday) {
          throw new InputError(
            "Monthly weekday recurrence requires a supported ordinal and weekday.",
          );
        }
        normalizeWeekdays([weekday]);
        parts.push(`BYDAY=${weekday}`, `BYSETPOS=${ordinal}`);
      } else {
        const monthday = Number(input.monthday ?? dateParts(startsOn).day);
        if (!Number.isSafeInteger(monthday) || monthday < 1 || monthday > 31) {
          throw new InputError("Monthly date must be an integer between 1 and 31.");
        }
        parts.push(`BYMONTHDAY=${monthday}`);
      }
    } else if (input.repeat === "yearly") {
      parts.push("FREQ=YEARLY");
      appendInterval(parts, interval);
      if ((input.yearlyMode ?? "date") === "weekday") {
        const month = Number(input.yearlyMonth ?? dateParts(startsOn).month);
        const ordinal = Number(input.yearlyOrdinal);
        const weekday = input.yearlyWeekday;
        if (!Number.isSafeInteger(month) || month < 1 || month > 12) {
          throw new InputError("Yearly month must be an integer between 1 and 12.");
        }
        if (!ORDINALS.includes(ordinal as Ordinal) || !weekday) {
          throw new InputError(
            "Yearly weekday recurrence requires a supported ordinal and weekday.",
          );
        }
        normalizeWeekdays([weekday]);
        parts.push(`BYMONTH=${month}`, `BYDAY=${weekday}`, `BYSETPOS=${ordinal}`);
      }
    } else {
      throw new InputError("Unsupported recurrence frequency.");
    }

    appendEndCondition(parts, input, startsOn);

    const rrule = parts.join(";");
    Recurrence.#rule(rrule, startsOn);
    return rrule;
  }

  static toInput(schedule: Schedule): RecurrenceInput {
    Recurrence.assertDate(schedule.startsOn);
    if (schedule.rrule === null) {
      return { repeat: "once", interval: 1, weekdays: [] };
    }
    const options = RRule.parseString(schedule.rrule);
    const interval = options.interval ?? 1;
    const endFields = endInputFromOptions(options);
    if (options.freq === RRule.DAILY) {
      if (options.count === 1 && !options.until) {
        return { repeat: "single-day", interval: 1, weekdays: [] };
      }
      return { repeat: "daily", interval, weekdays: [], ...endFields };
    }
    if (options.freq === RRule.WEEKLY) {
      const weekdays = weekdaysFromOption(options.byweekday);
      const isWeekdays = interval === 1 && weekdays.join(",") === "MO,TU,WE,TH,FR";
      return { repeat: isWeekdays ? "weekdays" : "weekly", interval, weekdays, ...endFields };
    }
    if (options.freq === RRule.MONTHLY) {
      const weekdays = weekdaysFromOption(options.byweekday);
      if (weekdays.length > 0 && options.bysetpos !== undefined) {
        return {
          repeat: "monthly",
          interval,
          weekdays: [],
          monthlyMode: "weekday",
          ordinal: firstNumber(options.bysetpos, 1) as Ordinal,
          monthlyWeekday: weekdays[0],
          ...endFields,
        };
      }
      return {
        repeat: "monthly",
        interval,
        weekdays: [],
        monthlyMode: "monthday",
        monthday: firstNumber(options.bymonthday, dateParts(schedule.startsOn).day),
        ...endFields,
      };
    }
    if (options.freq === RRule.YEARLY) {
      const weekdays = weekdaysFromOption(options.byweekday);
      if (weekdays.length > 0 && options.bysetpos !== undefined && options.bymonth !== undefined) {
        return {
          repeat: "yearly",
          interval,
          weekdays: [],
          yearlyMode: "weekday",
          yearlyMonth: firstNumber(options.bymonth, dateParts(schedule.startsOn).month),
          yearlyOrdinal: firstNumber(options.bysetpos, 1) as Ordinal,
          yearlyWeekday: weekdays[0],
          ...endFields,
        };
      }
      return { repeat: "yearly", interval, weekdays: [], ...endFields };
    }
    throw new InputError("The recurrence rule is invalid or unsupported.");
  }

  static occursOn(schedule: Schedule, date: string): boolean {
    Recurrence.assertDate(schedule.startsOn);
    Recurrence.assertDate(date);
    if (date < schedule.startsOn) return false;
    if (schedule.rrule === null) return date === schedule.startsOn;

    const rule = Recurrence.#rule(schedule.rrule, schedule.startsOn);
    const start = asDate(date);
    const end = new Date(start.getTime() + 86_400_000 - 1);
    return rule.between(start, end, true).length === 1;
  }

  static upcoming(schedule: Schedule, fromDate: string, limit = 3): string[] {
    Recurrence.assertDate(schedule.startsOn);
    Recurrence.assertDate(fromDate);
    if (!Number.isSafeInteger(limit) || limit < 1) return [];
    if (schedule.rrule === null) {
      return schedule.startsOn >= fromDate ? [schedule.startsOn] : [];
    }

    const rule = Recurrence.#rule(schedule.rrule, schedule.startsOn);
    const results: string[] = [];
    let cursor = asDate(fromDate < schedule.startsOn ? schedule.startsOn : fromDate);
    let inclusive = true;
    while (results.length < limit) {
      const next = rule.after(cursor, inclusive);
      if (!next) break;
      results.push(toIsoDate(next));
      cursor = next;
      inclusive = false;
    }
    return results;
  }

  static hasOnOrAfter(schedule: Schedule, date: string): boolean {
    return Recurrence.upcoming(schedule, date, 1).length > 0;
  }

  static latestOnOrBefore(schedule: Schedule, date: string): string | null {
    Recurrence.assertDate(schedule.startsOn);
    Recurrence.assertDate(date);
    if (date < schedule.startsOn) return null;
    if (schedule.rrule === null) return schedule.startsOn;

    const rule = Recurrence.#rule(schedule.rrule, schedule.startsOn);
    const end = new Date(asDate(date).getTime() + 86_400_000 - 1);
    const latest = rule.before(end, true);
    return latest ? toIsoDate(latest) : null;
  }

  static previousBefore(schedule: Schedule, date: string): string | null {
    Recurrence.assertDate(schedule.startsOn);
    Recurrence.assertDate(date);
    if (date <= schedule.startsOn || schedule.rrule === null) return null;

    const rule = Recurrence.#rule(schedule.rrule, schedule.startsOn);
    const previous = rule.before(asDate(date), false);
    return previous ? toIsoDate(previous) : null;
  }

  static preview(schedule: Schedule, fromDate = schedule.startsOn, count = 3): RecurrencePreview {
    if (schedule.rrule === null) {
      return { dates: [], hasMore: false, summary: "" };
    }
    const candidates = Recurrence.upcoming(schedule, fromDate, count + 1);
    const dates = candidates.slice(0, count);
    const hasMore = candidates.length > count;
    if (dates.length === 0) {
      return { dates: [], hasMore: false, summary: "No matching dates in this range." };
    }
    const baseYear = dateParts(fromDate).year;
    const showYear = dates.some((date) => dateParts(date).year !== baseYear);
    const formatter = showYear ? PREVIEW_YEAR_FORMATTER : PREVIEW_DATE_FORMATTER;
    const formatted = dates.map((date) => formatter.format(asDate(date)));
    const suffix = hasMore ? ", …" : "";
    return {
      dates,
      hasMore,
      summary: `Next: ${formatted.join(" · ")}${suffix}`,
    };
  }

  static #rule(rrule: string, startsOn: string): RRuleInstance {
    try {
      const options = RRule.parseString(rrule);
      if (options.freq === undefined || !FREQUENCIES.has(options.freq)) {
        throw new Error("frequency is outside the supported date-only set");
      }
      options.dtstart = asDate(startsOn);
      return new RRule(options);
    } catch (error) {
      throw new InputError("The recurrence rule is invalid or unsupported.", { cause: error });
    }
  }
}
