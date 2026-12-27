import {
  endOfCalendarDayMs,
  formatCalendarDate,
  isOneShotRule,
  normalizeRule,
  occursOnDate,
  type ParsedRule,
  parseRule,
  latestOnOrBefore as plurnkLatestOnOrBefore,
  previousBefore as plurnkPreviousBefore,
  upcoming as plurnkUpcoming,
  zoned,
} from "@plurnk/plurnk-schedule/rules";
import { InputError } from "../errors.ts";

export const DEFAULT_TIME_ZONE = "UTC";

const WEEKDAYS = ["MO", "TU", "WE", "TH", "FR", "SA", "SU"] as const;
const ORDINALS = [1, 2, 3, 4, -1] as const;
const SUPPORTED_FREQS = new Set(["DAILY", "WEEKLY", "MONTHLY", "YEARLY"]);
const MAX_COUNT = 999;
const PREFIXED_BYDAY = /^([+-]?\d+)?(MO|TU|WE|TH|FR|SA|SU)$/u;
const LEGACY_DATETIME_UNTIL = /\bUNTIL=(\d{8})T\d{6}Z\b/gu;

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

export interface PlurnkScheduleEncoding {
  rule: string;
  sticky: boolean;
  ephemeral?: boolean;
}

export interface PlurnkDecodedSchedule extends Schedule {
  sticky: boolean;
  parsed: ParsedRule;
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

function asUtcDate(value: string): Date {
  const [year, month, day] = value.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day));
}

function dateParts(value: string): { year: number; month: number; day: number } {
  const [year, month, day] = value.split("-").map(Number);
  return { year, month, day };
}

function previousIsoDate(value: string): string {
  const { year, month, day } = dateParts(value);
  return new Date(Date.UTC(year, month - 1, day - 1)).toISOString().slice(0, 10);
}

function startOfCalendarDayMs(date: string, zone: string): number {
  return endOfCalendarDayMs(previousIsoDate(date), zone);
}

function normalizeLegacyDateRrule(rrule: string): string {
  const withoutPrefix = rrule.trim().replace(/^RRULE:/iu, "");
  return withoutPrefix.replaceAll(LEGACY_DATETIME_UNTIL, "UNTIL=$1");
}

function formatDateDtstart(startsOn: string, timeZone: string): string {
  const ymd = startsOn.replaceAll("-", "");
  return timeZone === "UTC"
    ? `DTSTART;VALUE=DATE:${ymd}`
    : `DTSTART;TZID=${timeZone};VALUE=DATE:${ymd}`;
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
    parts.push(`UNTIL=${until.replaceAll("-", "")}`);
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

function parseByDayTokens(tokens: readonly string[] | undefined): {
  weekdays: Weekday[];
  prefixedOrdinal?: Ordinal;
} {
  if (!tokens || tokens.length === 0) return { weekdays: [] };
  const weekdays: Weekday[] = [];
  let prefixedOrdinal: Ordinal | undefined;
  for (const token of tokens) {
    const match = PREFIXED_BYDAY.exec(token);
    if (!match) {
      throw new InputError("The recurrence rule contains an unsupported weekday.");
    }
    if (match[1] !== undefined) {
      const n = Number(match[1]);
      if (ORDINALS.includes(n as Ordinal)) {
        prefixedOrdinal = n as Ordinal;
      }
    }
    weekdays.push(match[2] as Weekday);
  }
  return { weekdays: normalizeWeekdays(weekdays), prefixedOrdinal };
}

function extractRruleLine(parsed: ParsedRule): string {
  for (const line of parsed.text.split(/\r?\n/u)) {
    if (line.startsWith("RRULE:")) {
      return line.slice("RRULE:".length);
    }
  }
  throw new InputError("The recurrence rule is invalid or unsupported.");
}

// biome-ignore lint/complexity/noStaticOnlyClass: the recurrence boundary is one named capability.
export default class Recurrence {
  static assertDate(value: string): string {
    if (!/^\d{4}-\d{2}-\d{2}$/u.test(value)) {
      throw new InputError("Date must use YYYY-MM-DD notation.");
    }
    try {
      const normalized = formatCalendarDate(value);
      if (normalized !== value) {
        throw new InputError(`${value} is not a valid calendar date.`);
      }
      return normalized;
    } catch (error) {
      if (error instanceof InputError) throw error;
      throw new InputError(`${value} is not a valid calendar date.`, { cause: error });
    }
  }

  static today(now = new Date(), timeZone = DEFAULT_TIME_ZONE): string {
    return formatCalendarDate(zoned(now.getTime(), timeZone), timeZone);
  }

  static addDays(date: string, deltaDays: number): string {
    Recurrence.assertDate(date);
    const { year, month, day } = dateParts(date);
    return new Date(Date.UTC(year, month - 1, day + deltaDays)).toISOString().slice(0, 10);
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
    Recurrence.#parseSchedule({ startsOn, rrule }, DEFAULT_TIME_ZONE);
    return rrule;
  }

  static toPlurnkSchedule(
    schedule: Schedule,
    sticky: boolean,
    timeZone = DEFAULT_TIME_ZONE,
  ): PlurnkScheduleEncoding {
    Recurrence.assertDate(schedule.startsOn);
    if (schedule.rrule === null) {
      const parsed = parseRule(formatDateDtstart(schedule.startsOn, timeZone), timeZone);
      return { rule: parsed.text, sticky: true, ephemeral: true };
    }
    const normalizedRrule = normalizeLegacyDateRrule(schedule.rrule);
    const parsed = Recurrence.#parseSchedule(
      { startsOn: schedule.startsOn, rrule: normalizedRrule },
      timeZone,
    );
    if (isOneShotRule(parsed)) {
      const singleShot = parseRule(formatDateDtstart(schedule.startsOn, timeZone), timeZone);
      return { rule: singleShot.text, sticky: false, ephemeral: true };
    }
    const options = parsed.rule.options();
    const ephemeral = options.count !== undefined || options.until !== undefined;
    return {
      rule: parsed.text,
      sticky,
      ...(ephemeral ? { ephemeral: true } : {}),
    };
  }

  static fromPlurnkRule(
    ruleText: string,
    sticky: boolean,
    defaultTimeZone = DEFAULT_TIME_ZONE,
    nowMs = Date.now(),
  ): PlurnkDecodedSchedule {
    let parsed: ParsedRule;
    try {
      parsed = ruleText.includes("DTSTART")
        ? parseRule(ruleText, defaultTimeZone)
        : normalizeRule(ruleText, defaultTimeZone, nowMs);
    } catch (error) {
      throw new InputError("The recurrence rule is invalid or unsupported.", { cause: error });
    }
    const options = parsed.rule.options();
    const startsOn = formatCalendarDate(options.dtstart, parsed.allDay ? "UTC" : parsed.zone);
    if (isOneShotRule(parsed)) {
      return {
        startsOn,
        rrule: sticky ? null : "FREQ=DAILY;COUNT=1",
        sticky,
        parsed,
      };
    }
    return {
      startsOn,
      rrule: extractRruleLine(parsed),
      sticky,
      parsed,
    };
  }

  static toInput(schedule: Schedule): RecurrenceInput {
    Recurrence.assertDate(schedule.startsOn);
    if (schedule.rrule === null) {
      return { repeat: "once", interval: 1, weekdays: [] };
    }
    const parsed = Recurrence.#parseSchedule(schedule, DEFAULT_TIME_ZONE);
    const options = parsed.rule.options();
    const interval = options.interval ?? 1;
    const endFields: Partial<Pick<RecurrenceInput, "endMode" | "until" | "count">> =
      options.until !== undefined
        ? {
            endMode: "until",
            until: formatCalendarDate(options.until, parsed.allDay ? "UTC" : parsed.zone),
          }
        : typeof options.count === "number" && Number.isSafeInteger(options.count)
          ? { endMode: "count", count: options.count }
          : {};

    if (options.freq === "DAILY") {
      if (options.count === 1 && options.until === undefined) {
        return { repeat: "single-day", interval: 1, weekdays: [] };
      }
      return { repeat: "daily", interval, weekdays: [], ...endFields };
    }
    if (options.freq === "WEEKLY") {
      const { weekdays } = parseByDayTokens(options.byDay);
      const isWeekdays = interval === 1 && weekdays.join(",") === "MO,TU,WE,TH,FR";
      return { repeat: isWeekdays ? "weekdays" : "weekly", interval, weekdays, ...endFields };
    }
    if (options.freq === "MONTHLY") {
      const { weekdays, prefixedOrdinal } = parseByDayTokens(options.byDay);
      const rawOrdinal = options.bySetPos?.[0] ?? prefixedOrdinal;
      if (
        weekdays.length > 0 &&
        rawOrdinal !== undefined &&
        ORDINALS.includes(rawOrdinal as Ordinal)
      ) {
        return {
          repeat: "monthly",
          interval,
          weekdays: [],
          monthlyMode: "weekday",
          ordinal: rawOrdinal as Ordinal,
          monthlyWeekday: weekdays[0],
          ...endFields,
        };
      }
      return {
        repeat: "monthly",
        interval,
        weekdays: [],
        monthlyMode: "monthday",
        monthday: options.byMonthDay?.[0] ?? dateParts(schedule.startsOn).day,
        ...endFields,
      };
    }
    if (options.freq === "YEARLY") {
      const { weekdays, prefixedOrdinal } = parseByDayTokens(options.byDay);
      const rawOrdinal = options.bySetPos?.[0] ?? prefixedOrdinal;
      if (
        weekdays.length > 0 &&
        rawOrdinal !== undefined &&
        ORDINALS.includes(rawOrdinal as Ordinal) &&
        options.byMonth !== undefined &&
        options.byMonth.length > 0
      ) {
        return {
          repeat: "yearly",
          interval,
          weekdays: [],
          yearlyMode: "weekday",
          yearlyMonth:
            typeof options.byMonth[0] === "number"
              ? options.byMonth[0]
              : dateParts(schedule.startsOn).month,
          yearlyOrdinal: rawOrdinal as Ordinal,
          yearlyWeekday: weekdays[0],
          ...endFields,
        };
      }
      return { repeat: "yearly", interval, weekdays: [], ...endFields };
    }
    throw new InputError("The recurrence rule is invalid or unsupported.");
  }

  static occursOn(schedule: Schedule | ParsedRule, date: string): boolean {
    Recurrence.assertDate(date);
    if ("rule" in schedule) {
      return occursOnDate(schedule, date, schedule.zone);
    }
    Recurrence.assertDate(schedule.startsOn);
    if (date < schedule.startsOn) return false;
    if (schedule.rrule === null) return date === schedule.startsOn;
    const parsed = Recurrence.#parseSchedule(schedule, DEFAULT_TIME_ZONE);
    return occursOnDate(parsed, date, parsed.zone);
  }

  static upcoming(schedule: Schedule | ParsedRule, fromDate: string, limit = 3): string[] {
    Recurrence.assertDate(fromDate);
    if (!Number.isSafeInteger(limit) || limit < 1) return [];
    if (!("rule" in schedule)) {
      Recurrence.assertDate(schedule.startsOn);
      if (schedule.rrule === null) {
        return schedule.startsOn >= fromDate ? [schedule.startsOn] : [];
      }
    }
    const parsed =
      "rule" in schedule ? schedule : Recurrence.#parseSchedule(schedule, DEFAULT_TIME_ZONE);
    const startsOn =
      "rule" in schedule
        ? formatCalendarDate(parsed.rule.options().dtstart, parsed.allDay ? "UTC" : parsed.zone)
        : schedule.startsOn;
    const effectiveFrom = fromDate < startsOn ? startsOn : fromDate;
    const afterMs = startOfCalendarDayMs(effectiveFrom, parsed.zone) - 1;
    const moments = plurnkUpcoming(parsed, afterMs, limit * 4);
    const uniqueDates: string[] = [];
    for (const moment of moments) {
      const candidate = formatCalendarDate(moment, parsed.zone);
      if (uniqueDates.at(-1) !== candidate) {
        uniqueDates.push(candidate);
        if (uniqueDates.length >= limit) break;
      }
    }
    return uniqueDates;
  }

  static hasOnOrAfter(schedule: Schedule | ParsedRule, date: string): boolean {
    return Recurrence.upcoming(schedule, date, 1).length > 0;
  }

  static latestOnOrBefore(schedule: Schedule | ParsedRule, date: string): string | null {
    Recurrence.assertDate(date);
    if (!("rule" in schedule)) {
      Recurrence.assertDate(schedule.startsOn);
      if (date < schedule.startsOn) return null;
      if (schedule.rrule === null) return schedule.startsOn;
    }
    const parsed =
      "rule" in schedule ? schedule : Recurrence.#parseSchedule(schedule, DEFAULT_TIME_ZONE);
    const atMs = endOfCalendarDayMs(date, parsed.zone) - 1;
    const latest = plurnkLatestOnOrBefore(parsed, atMs);
    return latest ? formatCalendarDate(latest, parsed.zone) : null;
  }

  static previousBefore(schedule: Schedule | ParsedRule, date: string): string | null {
    Recurrence.assertDate(date);
    if (!("rule" in schedule)) {
      Recurrence.assertDate(schedule.startsOn);
      if (date <= schedule.startsOn || schedule.rrule === null) return null;
    }
    const parsed =
      "rule" in schedule ? schedule : Recurrence.#parseSchedule(schedule, DEFAULT_TIME_ZONE);
    const beforeMs = startOfCalendarDayMs(date, parsed.zone);
    const previous = plurnkPreviousBefore(parsed, beforeMs);
    return previous ? formatCalendarDate(previous, parsed.zone) : null;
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
    const formatted = dates.map((date) => formatter.format(asUtcDate(date)));
    const suffix = hasMore ? ", …" : "";
    return {
      dates,
      hasMore,
      summary: `Next: ${formatted.join(" · ")}${suffix}`,
    };
  }

  static #parseSchedule(schedule: Schedule, timeZone: string): ParsedRule {
    if (schedule.rrule === null) {
      throw new InputError("One-shot schedules do not carry an RRULE.");
    }
    try {
      const normalized = normalizeLegacyDateRrule(schedule.rrule);
      const parsed = parseRule(
        `${formatDateDtstart(schedule.startsOn, timeZone)}\nRRULE:${normalized}`,
        timeZone,
      );
      if (!SUPPORTED_FREQS.has(parsed.rule.options().freq)) {
        throw new Error("frequency is outside the supported date-only set");
      }
      return parsed;
    } catch (error) {
      throw new InputError("The recurrence rule is invalid or unsupported.", { cause: error });
    }
  }
}
