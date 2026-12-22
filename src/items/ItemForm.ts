import { InputError } from "../errors.ts";
import { type ItemInput, normalizePrincipalSubject } from "../planner/Planner.ts";
import type {
  EndMode,
  MonthlyMode,
  Ordinal,
  RecurrenceInput,
  Repeat,
  Weekday,
  YearlyMode,
} from "../recurrence/Recurrence.ts";

const REPEATS = new Set<Repeat>([
  "once",
  "single-day",
  "daily",
  "weekdays",
  "weekly",
  "monthly",
  "yearly",
]);
const WEEKDAYS = new Set<Weekday>(["MO", "TU", "WE", "TH", "FR", "SA", "SU"]);
const MONTHLY_MODES = new Set<MonthlyMode>(["monthday", "weekday"]);
const YEARLY_MODES = new Set<YearlyMode>(["date", "weekday"]);
const END_MODES = new Set<EndMode>(["never", "until", "count"]);

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new InputError("The item form is malformed.");
  }
  return value as Record<string, unknown>;
}

function stringField(body: Record<string, unknown>, name: string, fallback?: string): string {
  const value = body[name] ?? fallback;
  if (typeof value !== "string") throw new InputError(`The ${name} field is required.`);
  return value;
}

function optionalStringField(body: Record<string, unknown>, name: string): string | undefined {
  const value = body[name];
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string") throw new InputError(`The ${name} field is invalid.`);
  const trimmed = value.trim();
  return trimmed || undefined;
}

function optionalNoteField(body: Record<string, unknown>, name: string): string | null {
  const value = body[name];
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string") throw new InputError(`The ${name} field is invalid.`);
  return value;
}

function booleanField(body: Record<string, unknown>, name: string): boolean {
  const value = body[name];
  if (value === undefined || value === null || value === "" || value === "0" || value === "false") {
    return false;
  }
  if (value === "1" || value === "on" || value === "true") return true;
  throw new InputError(`The ${name} field is invalid.`);
}

function integerField(body: Record<string, unknown>, name: string, fallback: number): number {
  const raw = body[name];
  const number = Number(raw === undefined || raw === null || raw === "" ? fallback : raw);
  if (!Number.isSafeInteger(number)) throw new InputError(`The ${name} field must be an integer.`);
  return number;
}

function weekdayFields(value: unknown): Weekday[] {
  const values = value === undefined ? [] : Array.isArray(value) ? value : [value];
  if (values.some((weekday) => typeof weekday !== "string" || !WEEKDAYS.has(weekday as Weekday))) {
    throw new InputError("The weekdays field contains an unsupported day.");
  }
  return values as Weekday[];
}

export function parseRecurrenceFields(value: unknown): {
  startsOn: string;
  recurrence: RecurrenceInput;
} {
  const body = record(value);
  const startsOn = stringField(body, "starts_on");
  const rawRepeat = stringField(body, "repeat");
  if (!REPEATS.has(rawRepeat as Repeat)) {
    throw new InputError("The repeat field is unsupported.");
  }
  const rawMonthlyMode = stringField(body, "monthly_mode", "monthday");
  if (!MONTHLY_MODES.has(rawMonthlyMode as MonthlyMode)) {
    throw new InputError("The monthly recurrence mode is unsupported.");
  }
  const rawMonthlyWeekday = stringField(body, "monthly_weekday", "MO");
  if (!WEEKDAYS.has(rawMonthlyWeekday as Weekday)) {
    throw new InputError("The monthly weekday is unsupported.");
  }
  const rawYearlyMode = stringField(body, "yearly_mode", "date");
  if (!YEARLY_MODES.has(rawYearlyMode as YearlyMode)) {
    throw new InputError("The yearly recurrence mode is unsupported.");
  }
  const rawYearlyWeekday = stringField(body, "yearly_weekday", "MO");
  if (!WEEKDAYS.has(rawYearlyWeekday as Weekday)) {
    throw new InputError("The yearly weekday is unsupported.");
  }
  const rawEndMode = stringField(body, "end_mode", "never");
  if (!END_MODES.has(rawEndMode as EndMode)) {
    throw new InputError("The recurrence end mode is unsupported.");
  }

  const endMode = rawEndMode as EndMode;
  const until = endMode === "until" ? optionalStringField(body, "until") : undefined;
  const count = endMode === "count" ? integerField(body, "count", 1) : undefined;

  return {
    startsOn,
    recurrence: {
      repeat: rawRepeat as Repeat,
      interval: integerField(body, "interval", 1),
      weekdays: weekdayFields(body.weekdays),
      monthlyMode: rawMonthlyMode as MonthlyMode,
      monthday: integerField(body, "monthday", 1),
      ordinal: integerField(body, "ordinal", 1) as Ordinal,
      monthlyWeekday: rawMonthlyWeekday as Weekday,
      yearlyMode: rawYearlyMode as YearlyMode,
      yearlyMonth: integerField(body, "yearly_month", 1),
      yearlyOrdinal: integerField(body, "yearly_ordinal", 1) as Ordinal,
      yearlyWeekday: rawYearlyWeekday as Weekday,
      endMode,
      ...(until !== undefined ? { until } : {}),
      ...(count !== undefined ? { count } : {}),
    },
  };
}

export function parseItemForm(value: unknown): ItemInput {
  const body = record(value);
  const rawAssignee = body.assignee_subject ?? body.assignee ?? body.assignee_id;
  if (typeof rawAssignee !== "string") {
    throw new InputError("The assignee_subject field is required.");
  }
  const assigneeSubject = normalizePrincipalSubject(rawAssignee);
  if (
    !assigneeSubject ||
    assigneeSubject.length > 128 ||
    assigneeSubject.startsWith("agent:") ||
    assigneeSubject.startsWith("session://") ||
    /[\s/?#\\]/u.test(assigneeSubject)
  ) {
    throw new InputError("The assignee must be a family member.");
  }

  const { startsOn, recurrence } = parseRecurrenceFields(body);
  const sticky =
    recurrence.repeat === "once"
      ? true
      : recurrence.repeat === "single-day"
        ? false
        : booleanField(body, "sticky");

  return {
    title: stringField(body, "title"),
    emoji: stringField(body, "emoji", ""),
    note: optionalNoteField(body, "note"),
    assigneeSubject,
    startsOn,
    recurrence,
    sticky,
  };
}
