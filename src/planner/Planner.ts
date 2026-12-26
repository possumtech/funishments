import type { ScimUser } from "@plurnk/plurnk-contracts";
import { formatCalendarDate, type ParsedRule } from "@plurnk/plurnk-schedule/rules";
import type SqlRite from "@possumtech/sqlrite";
import type { RewardConfiguration } from "../Config.ts";
import { AuthorizationError, InputError, NotFoundError } from "../errors.ts";
import { randomEmoji as chooseRandomEmoji, validateEmoji } from "../items/Emoji.ts";
import {
  buildPlayState,
  evaluateCardSubmission,
  type PlayAttemptRecord,
  type PlayCardStateRecord,
  type PlayState,
  parsePlayDeck,
  validatePlayContent,
} from "../play/PlayArtifact.ts";
import {
  InMemoryPlurnkWorkspace,
  type PlurnkScheduleEntry,
  type PlurnkWorkspace,
  SCHEDULE_ALIAS_PATTERN,
} from "../plurnk/PlurnkWorkspace.ts";
import Recurrence, {
  DEFAULT_TIME_ZONE,
  type RecurrenceInput,
  type Repeat,
} from "../recurrence/Recurrence.ts";

export const DEFAULT_DAILY_REWARD_CAP = 300;
export const DEFAULT_TOMORROW_REWARD_CAP = 150;

export interface IdentityProfile {
  subject: string;
  username: string;
  displayName: string;
  avatarUrl: string | null;
}

export const DEFAULT_AGENT_PROFILE: Readonly<IdentityProfile> = Object.freeze({
  subject: "agent:assistant",
  username: "assistant",
  displayName: "Assistant",
  avatarUrl: "/agent.svg",
});

export interface Member {
  subject: string;
  uri: string;
  username: string;
  displayName: string;
  avatarUrl: string | null;
}

export interface ItemInput {
  title: string;
  emoji: string;
  note?: string | null;
  assigneeSubject: string;
  startsOn: string;
  recurrence: RecurrenceInput;
  sticky?: boolean;
  content?: string | null;
  rewardRecipientSubject?: string | null;
  rewardAmount?: number | null;
}

export interface TaskInput {
  alias?: string;
  title: string;
  assigneeSubject: string;
  emoji?: string;
  note?: string | null;
  startsOn?: string;
  recurrence?: Partial<RecurrenceInput> & { repeat?: Repeat };
  sticky?: boolean;
  content?: string | null;
  rewardRecipientSubject?: string | null;
  rewardAmount?: number | null;
}

export interface TaskUpdateInput {
  title?: string;
  assigneeSubject?: string;
  emoji?: string;
  note?: string | null;
  startsOn?: string;
  recurrence?: Partial<RecurrenceInput> & { repeat?: Repeat };
  sticky?: boolean;
  content?: string | null;
  rewardRecipientSubject?: string | null;
  rewardAmount?: number | null;
}

export interface SetPlayDeckInput {
  alias?: string;
  content: string | null;
  title?: string;
  assigneeSubject?: string;
  emoji?: string;
  note?: string | null;
  startsOn?: string;
  recurrence?: Partial<RecurrenceInput> & { repeat?: Repeat };
  sticky?: boolean;
  resetProgress?: boolean;
}

export interface TaskFilter {
  memberSubject?: string;
  assigneeSubject?: string;
  assignerSubject?: string;
  status?: ItemStatus;
  occursToday?: boolean;
  hasPlay?: boolean;
}

export type TaskActor =
  { admin: true; assignerSubject?: string } | { admin?: false; actorSubject: string };

export interface Item {
  id: string;
  emoji: string;
  title: string;
  note: string | null;
  assignerSubject: string;
  assigneeSubject: string;
  startsOn: string;
  rrule: string | null;
  sticky: boolean;
  rewardRecipientSubject: string | null;
  rewardAmount: number | null;
}

export type ItemStatus =
  | "assigned-incomplete"
  | "assigned-submitted"
  | "assigned-verified"
  | "assigner-submitted"
  | "assigner-incomplete"
  | "assigner-verified"
  | "assigner-inactive";

export interface VisibleItem extends Item {
  content: string | null;
  hasPlay: boolean;
  canPlay: boolean;
  playUrl: string | null;
  play: PlayState | null;
  recurrence: RecurrenceInput;
  occursToday: boolean;
  submittedToday: boolean;
  verifiedToday: boolean;
  lastCompletedOn: string | null;
  currentStreak: number;
  status: ItemStatus;
  canSubmit: boolean;
  canUnsubmit: boolean;
  canComplete: boolean;
  canUncomplete: boolean;
  canEdit: boolean;
  assignee: Member;
  assigner: Member;
}

export type Task = VisibleItem;

export interface RewardPayoutSummary {
  taskAlias: string;
  emoji: string;
  title: string;
  note: string | null;
  startsOn: string;
  amount: number;
  recipientSubject: string;
  recipientUsername: string;
  recipientDisplayName: string;
  payerSubject: string;
  payerUsername: string;
  payerDisplayName: string;
  settled: boolean;
  lastCompletedOn: string | null;
}

export interface RecipientRewardDaySummary {
  date: string;
  cap: number;
  awarded: number;
  remaining: number;
  settled: number;
  pending: number;
  payouts: RewardPayoutSummary[];
}

export interface RecipientRewardLedger {
  recipient: Member;
  today: RecipientRewardDaySummary;
  tomorrowPrebank: RecipientRewardDaySummary;
  furtherAheadAmount: number;
  furtherAheadPayouts: RewardPayoutSummary[];
  unsettledTotal: number;
  unsettledPayouts: RewardPayoutSummary[];
  recentlySettledPayouts: RewardPayoutSummary[];
}

export interface RewardLedgerSnapshot {
  todayDate: string;
  tomorrowDate: string;
  unit: string;
  dailyCap: number;
  tomorrowPrebankCap: number;
  recipients: RecipientRewardLedger[];
}

export interface IssueRewardInput {
  recipientSubject: string;
  payerSubject: string;
  amount: number;
  title?: string;
  note?: string | null;
  emoji?: string;
  startsOn?: string;
}

export interface ReopenPlayCardInput {
  cardIndex?: number;
  cardNumber?: number;
  feedback: string;
}

interface LegacyMemberRow {
  roblox_subject: string;
  username: string;
  display_name: string;
  avatar_url: string | null;
  active: number;
}

interface LegacyItemRow {
  task_alias: string;
  emoji: string;
  title: string;
  note: string | null;
  assigner_subject: string;
  assignee_subject: string;
  starts_on: string;
  rrule: string | null;
  sticky: number;
  reward_recipient_subject: string | null;
  reward_amount: number | null;
  latest_submission_on: string | null;
  latest_completion_on: string | null;
  created_at: string;
}

interface PlayAttemptRow {
  id: number;
  task_alias: string;
  occurs_on: string;
  card_index: number;
  submission: string;
  correct: number;
  created_at: string;
}

interface PlayCardStateRow {
  task_alias: string;
  occurs_on: string;
  card_index: number;
  first_viewed_at: string | null;
  coach_feedback: string | null;
}

interface RewardPayoutRow {
  task_alias: string;
  emoji: string;
  title: string;
  note: string | null;
  starts_on: string;
  payer_subject: string;
  recipient_subject: string;
  amount: number;
  last_completed_on: string | null;
}

interface HydratedScheduleCandidate {
  alias: string;
  emoji: string;
  title: string;
  note: string | null;
  assigner: Member;
  assignee: Member;
  startsOn: string;
  rrule: string | null;
  sticky: boolean;
  parsedRule: ParsedRule;
  rewardRecipientSubject: string | null;
  rewardAmount: number | null;
  playContent: string | null;
  plurnkStatus: string;
  plurnkOccurrence: string | null;
  createdAtOrder: string;
}

const VENDOR_EMOJI = "funishments:emoji";
const VENDOR_REWARD_RECIPIENT = "funishments:rewardRecipient";
const VENDOR_REWARD_AMOUNT = "funishments:rewardAmount";
const VENDOR_CREATED_AT = "funishments:createdAt";

const STATUS_ORDER: Record<ItemStatus, number> = {
  "assigned-incomplete": 0,
  "assigned-submitted": 1,
  "assigner-submitted": 2,
  "assigner-incomplete": 3,
  "assigned-verified": 4,
  "assigner-verified": 5,
  "assigner-inactive": 6,
};

export function normalizePrincipalSubject(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith("acp://")) {
    return trimmed.slice("acp://".length).trim();
  }
  return trimmed;
}

function actorForMemberSubject(subject: string): TaskActor {
  const normalized = normalizePrincipalSubject(subject);
  if (normalized.startsWith("agent:") || normalized.startsWith("session://")) {
    return { admin: true };
  }
  return { actorSubject: normalized };
}

function sanitizeSessionName(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/gu, "-")
    .replace(/^[-_]+|[-_]+$/gu, "");
  return cleaned || "assistant";
}

function memberFromScimUser(user: ScimUser): Member {
  const primaryPhoto =
    user.photos?.find((photo) => photo.primary)?.value ?? user.photos?.[0]?.value ?? null;
  return {
    subject: user.id,
    uri: `acp://${user.id}`,
    username: user.userName ?? user.id,
    displayName: user.displayName ?? user.userName ?? user.id,
    avatarUrl: primaryPhoto,
  };
}

function compareTasks(left: Task, right: Task, perspectiveSubject?: string): number {
  const byStatus = STATUS_ORDER[left.status] - STATUS_ORDER[right.status];
  if (byStatus !== 0) return byStatus;

  if (perspectiveSubject !== undefined) {
    const leftSelf = left.assigneeSubject === perspectiveSubject ? 0 : 1;
    const rightSelf = right.assigneeSubject === perspectiveSubject ? 0 : 1;
    if (leftSelf !== rightSelf) return leftSelf - rightSelf;
  }

  if (left.assigneeSubject !== right.assigneeSubject) {
    const byDisplayName = left.assignee.displayName.localeCompare(
      right.assignee.displayName,
      "en",
      { sensitivity: "base" },
    );
    if (byDisplayName !== 0) return byDisplayName;
    return left.assigneeSubject.localeCompare(right.assigneeSubject);
  }

  return 0;
}

function validateProfile(profile: IdentityProfile): IdentityProfile {
  const subject = normalizePrincipalSubject(profile.subject);
  const username = profile.username.trim();
  const displayName = profile.displayName.trim();
  if (!subject || !username || !displayName) {
    throw new InputError("Identity is missing a required profile claim.");
  }
  if (subject.length > 128 || username.length > 64 || displayName.length > 128) {
    throw new InputError("Identity contains an oversized profile claim.");
  }
  return { ...profile, subject, username, displayName };
}

function validateTitle(value: string): string {
  const title = value.trim();
  if (!title || title.length > 120) {
    throw new InputError("Title must contain between 1 and 120 characters.");
  }
  return title;
}

const MAXIMUM_NOTE_LENGTH = 1000;

function validateNote(value?: string | null): string | null {
  if (value === undefined || value === null) return null;
  const note = value.replace(/\r\n?/gu, "\n").trim();
  if (!note) return null;
  if (note.length > MAXIMUM_NOTE_LENGTH) {
    throw new InputError(`Note must be ${MAXIMUM_NOTE_LENGTH} characters or fewer.`);
  }
  return note;
}

function validateCoachFeedback(value: string): string {
  const feedback = value.replace(/\r\n?/gu, "\n").trim();
  if (!feedback || feedback.length > MAXIMUM_NOTE_LENGTH) {
    throw new InputError(
      `Coach feedback must contain between 1 and ${MAXIMUM_NOTE_LENGTH} characters.`,
    );
  }
  return feedback;
}

function normalizeRecurrence(
  input?: Partial<RecurrenceInput> & { repeat?: Repeat },
  fallback?: RecurrenceInput,
): RecurrenceInput {
  const base = fallback ?? { repeat: "once", interval: 1, weekdays: [] };
  if (!input) return base;
  const inferredYearlyMode =
    input.yearlyMode ??
    (input.yearlyOrdinal !== undefined ||
    input.yearlyWeekday !== undefined ||
    input.yearlyMonth !== undefined
      ? "weekday"
      : base.yearlyMode);
  const inferredEndMode =
    input.endMode ??
    (input.until !== undefined ? "until" : input.count !== undefined ? "count" : base.endMode);
  return {
    repeat: input.repeat ?? base.repeat,
    interval: input.interval ?? base.interval,
    weekdays: input.weekdays ?? base.weekdays,
    monthlyMode: input.monthlyMode ?? base.monthlyMode,
    monthday: input.monthday ?? base.monthday,
    ordinal: input.ordinal ?? base.ordinal,
    monthlyWeekday: input.monthlyWeekday ?? base.monthlyWeekday,
    yearlyMode: inferredYearlyMode,
    yearlyMonth: input.yearlyMonth ?? base.yearlyMonth,
    yearlyOrdinal: input.yearlyOrdinal ?? base.yearlyOrdinal,
    yearlyWeekday: input.yearlyWeekday ?? base.yearlyWeekday,
    endMode: inferredEndMode,
    until: inferredEndMode === "until" ? (input.until ?? base.until) : undefined,
    count: inferredEndMode === "count" ? (input.count ?? base.count) : undefined,
  };
}

function resolveSticky(
  recurrence: RecurrenceInput,
  requested: boolean | undefined,
  fallback = false,
): boolean {
  if (recurrence.repeat === "once") {
    if (requested === false) {
      throw new InputError(
        "Use repeat 'single-day' for a single-occurrence item that expires at midnight.",
      );
    }
    return true;
  }
  if (recurrence.repeat === "single-day") {
    if (requested === true) {
      throw new InputError("Use repeat 'once' for a single-occurrence item that stays until done.");
    }
    return false;
  }
  return requested ?? fallback;
}

function itemStatus(
  assignerSubject: string,
  assigneeSubject: string,
  memberSubject: string,
  occursToday: boolean,
  verified: boolean,
  submitted: boolean,
): ItemStatus | null {
  if (occursToday && assigneeSubject === memberSubject) {
    if (verified) return "assigned-verified";
    if (submitted) return "assigned-submitted";
    return "assigned-incomplete";
  }
  if (occursToday && assignerSubject === memberSubject) {
    if (verified) return "assigner-verified";
    if (submitted) return "assigner-submitted";
    return "assigner-incomplete";
  }
  return assignerSubject === memberSubject ? "assigner-inactive" : null;
}

function playAttemptFromRow(row: PlayAttemptRow): PlayAttemptRecord {
  return {
    id: row.id,
    cardIndex: row.card_index,
    submission: row.submission,
    correct: row.correct === 1,
    createdAt: row.created_at,
  };
}

function playCardStateFromRow(row: PlayCardStateRow): PlayCardStateRecord {
  return {
    cardIndex: row.card_index,
    firstViewedAt: row.first_viewed_at,
    coachFeedback: row.coach_feedback,
  };
}

function summarizeRewardDay(
  date: string,
  cap: number,
  payouts: RewardPayoutSummary[],
): RecipientRewardDaySummary {
  let awarded = 0;
  let settled = 0;
  let pending = 0;
  for (const payout of payouts) {
    awarded += payout.amount;
    if (payout.settled) {
      settled += payout.amount;
    } else {
      pending += payout.amount;
    }
  }
  return {
    date,
    cap,
    awarded,
    remaining: Math.max(0, cap - awarded),
    settled,
    pending,
    payouts,
  };
}

function latestCompletionSinceStart(
  startsOn: string,
  completedDates: ReadonlySet<string>,
): string | null {
  let latest: string | null = null;
  for (const date of completedDates) {
    if (date >= startsOn && (latest === null || date > latest)) {
      latest = date;
    }
  }
  return latest;
}

function hasCompletionInWindow(
  completedDates: ReadonlySet<string>,
  startInclusive: string,
  endExclusive: string | null,
): boolean {
  for (const date of completedDates) {
    if (date >= startInclusive && (endExclusive === null || date < endExclusive)) {
      return true;
    }
  }
  return false;
}

function calculateCurrentStreak(
  candidate: {
    startsOn: string;
    rrule: string | null;
    sticky: boolean;
    parsedRule: ParsedRule;
  },
  occursOn: string,
  completedDates: ReadonlySet<string>,
): number {
  if (completedDates.size === 0 || candidate.startsOn > occursOn) return 0;
  if (candidate.rrule === null) {
    return latestCompletionSinceStart(candidate.startsOn, completedDates) !== null ? 1 : 0;
  }
  if (candidate.sticky) {
    let cycleStart = Recurrence.latestOnOrBefore(candidate.parsedRule, occursOn);
    let windowEnd: string | null = null;
    let streak = 0;
    for (let steps = 0; steps < 730 && cycleStart !== null; steps += 1) {
      if (hasCompletionInWindow(completedDates, cycleStart, windowEnd)) {
        streak += 1;
      } else if (windowEnd !== null) {
        break;
      }
      windowEnd = cycleStart;
      cycleStart = Recurrence.previousBefore(candidate.parsedRule, cycleStart);
    }
    return streak;
  }
  let streak = 0;
  let cursor = occursOn;
  for (let steps = 0; steps < 730 && cursor >= candidate.startsOn; steps += 1) {
    if (Recurrence.occursOn(candidate.parsedRule, cursor)) {
      if (completedDates.has(cursor)) {
        streak += 1;
      } else if (cursor !== occursOn) {
        break;
      }
    }
    cursor = Recurrence.addDays(cursor, -1);
  }
  return streak;
}

function buildVisibleItem(
  candidate: HydratedScheduleCandidate,
  occursOn: string,
  perspective: { memberSubject?: string; admin?: boolean },
  attemptRows: PlayAttemptRow[] = [],
  completedDates: ReadonlySet<string> = new Set(),
  cardStateRows: PlayCardStateRow[] = [],
): VisibleItem | null {
  const lastCompletedOn = latestCompletionSinceStart(candidate.startsOn, completedDates);
  const carryForward = candidate.rrule === null || candidate.sticky;
  const cycleStart =
    candidate.rrule === null
      ? candidate.startsOn <= occursOn
        ? candidate.startsOn
        : null
      : carryForward
        ? Recurrence.latestOnOrBefore(candidate.parsedRule, occursOn)
        : Recurrence.occursOn(candidate.parsedRule, occursOn)
          ? occursOn
          : null;
  const occursToday =
    cycleStart !== null && !hasCompletionInWindow(completedDates, cycleStart, occursOn);
  const verifiedToday = completedDates.has(occursOn);
  const submittedToday =
    !verifiedToday &&
    occursToday &&
    candidate.assignee.subject !== candidate.assigner.subject &&
    candidate.plurnkStatus === "review";
  const referenceSubject = perspective.memberSubject ?? candidate.assignee.subject;
  const status =
    perspective.memberSubject !== undefined
      ? itemStatus(
          candidate.assigner.subject,
          candidate.assignee.subject,
          perspective.memberSubject,
          occursToday,
          verifiedToday,
          submittedToday,
        )
      : occursToday
        ? verifiedToday
          ? "assigned-verified"
          : submittedToday
            ? "assigned-submitted"
            : "assigned-incomplete"
        : "assigner-inactive";
  if (!status) return null;
  const isAuthorizedAssigner =
    Boolean(perspective.admin) || candidate.assigner.subject === referenceSubject;
  const isAssigneeOnly = !isAuthorizedAssigner && candidate.assignee.subject === referenceSubject;
  const content = candidate.playContent;
  const attempts =
    cycleStart === null
      ? []
      : attemptRows
          .filter((attempt) => attempt.occurs_on >= cycleStart && attempt.occurs_on <= occursOn)
          .map(playAttemptFromRow);
  const cardStates =
    cycleStart === null
      ? []
      : cardStateRows
          .filter((state) => state.occurs_on >= cycleStart && state.occurs_on <= occursOn)
          .map(playCardStateFromRow);
  const play = content
    ? buildPlayState({
        itemId: candidate.alias,
        title: candidate.title,
        content,
        attempts,
        cardStates,
      })
    : null;
  const hasPlay = play !== null;
  const isAssignee =
    perspective.memberSubject !== undefined
      ? candidate.assignee.subject === perspective.memberSubject
      : true;
  const canPlay = occursToday && hasPlay && isAssignee;
  const currentStreak = calculateCurrentStreak(candidate, occursOn, completedDates);

  let recurrence: RecurrenceInput;
  try {
    recurrence = Recurrence.toInput({ startsOn: candidate.startsOn, rrule: candidate.rrule });
  } catch {
    recurrence = { repeat: "daily", interval: 1, weekdays: [] };
  }

  return {
    id: candidate.alias,
    emoji: candidate.emoji,
    title: candidate.title,
    note: candidate.note,
    assignerSubject: candidate.assigner.subject,
    assigneeSubject: candidate.assignee.subject,
    startsOn: candidate.startsOn,
    rrule: candidate.rrule,
    sticky: carryForward,
    rewardRecipientSubject: candidate.rewardRecipientSubject,
    rewardAmount: candidate.rewardAmount,
    content,
    hasPlay,
    canPlay,
    playUrl: hasPlay ? `/play/${candidate.alias}` : null,
    play,
    recurrence,
    occursToday,
    submittedToday,
    verifiedToday,
    lastCompletedOn,
    currentStreak,
    status,
    canSubmit: occursToday && !verifiedToday && !submittedToday && !hasPlay && isAssigneeOnly,
    canUnsubmit: occursToday && !verifiedToday && submittedToday && !hasPlay && isAssigneeOnly,
    canComplete: occursToday && !verifiedToday && isAuthorizedAssigner,
    canUncomplete: occursToday && verifiedToday && isAuthorizedAssigner,
    canEdit: isAuthorizedAssigner,
    assignee: candidate.assignee,
    assigner: candidate.assigner,
  };
}

export default class Planner {
  readonly #agentProfile: Readonly<IdentityProfile>;
  readonly #agentSessionName: string;
  readonly #clock: () => Date;
  readonly #db: SqlRite;
  readonly #plurnk: PlurnkWorkspace;
  readonly #randomEmoji: () => string;
  readonly #rewards: Readonly<RewardConfiguration>;
  readonly #timeZone: string;
  #rosterSubjects: ReadonlySet<string> | null = null;

  constructor({
    db,
    plurnk,
    agentProfile = DEFAULT_AGENT_PROFILE,
    agentSessionName,
    clock = () => new Date(),
    randomEmoji = chooseRandomEmoji,
    rewards = {
      unit: "points",
      dailyCap: DEFAULT_DAILY_REWARD_CAP,
      tomorrowCap: DEFAULT_TOMORROW_REWARD_CAP,
    },
    timeZone = DEFAULT_TIME_ZONE,
  }: {
    db: SqlRite;
    plurnk?: PlurnkWorkspace;
    agentProfile?: IdentityProfile;
    agentSessionName?: string;
    clock?: () => Date;
    randomEmoji?: () => string;
    rewards?: RewardConfiguration;
    timeZone?: string;
  }) {
    this.#db = db;
    this.#agentProfile = Object.freeze({ ...agentProfile });
    this.#agentSessionName = sanitizeSessionName(agentSessionName ?? agentProfile.username);
    this.#clock = clock;
    this.#randomEmoji = randomEmoji;
    this.#rewards = Object.freeze({ ...rewards });
    this.#timeZone = timeZone;
    this.#plurnk =
      plurnk ??
      new InMemoryPlurnkWorkspace({
        clock,
        timeZone,
        sessionNames: [this.#agentSessionName],
      });
  }

  get plurnk(): PlurnkWorkspace {
    return this.#plurnk;
  }

  get agentProfile(): Readonly<IdentityProfile> {
    return this.#agentProfile;
  }

  get agentSessionName(): string {
    return this.#agentSessionName;
  }

  get rewardsConfig(): Readonly<RewardConfiguration> {
    return this.#rewards;
  }

  get timeZone(): string {
    return this.#timeZone;
  }

  get todayDate(): string {
    return Recurrence.today(this.#clock(), this.#timeZone);
  }

  agent(): Member {
    return {
      subject: this.#agentProfile.subject,
      uri: `session://${this.#agentSessionName}`,
      username: this.#agentProfile.username,
      displayName: this.#agentProfile.displayName,
      avatarUrl: this.#agentProfile.avatarUrl,
    };
  }

  async enrollMember(rawProfile: IdentityProfile): Promise<Member> {
    if (
      rawProfile.subject === this.#agentProfile.subject ||
      rawProfile.subject.startsWith("agent:") ||
      rawProfile.subject.startsWith("session://")
    ) {
      return this.agent();
    }
    const profile = validateProfile(rawProfile);
    const scimUser = await this.#plurnk.patchActor({
      id: profile.subject,
      userName: profile.username,
      displayName: profile.displayName,
      active: true,
      photos: profile.avatarUrl ? [{ value: profile.avatarUrl, type: "photo", primary: true }] : [],
    });
    return memberFromScimUser(scimUser);
  }

  setRosterSubjects(subjects: ReadonlySet<string>): void {
    this.#rosterSubjects = new Set(subjects);
  }

  async synchronizeRoster(subjects: ReadonlySet<string>): Promise<void> {
    if (subjects.size === 0) throw new InputError("The member roster cannot be empty.");
    this.setRosterSubjects(subjects);
    await this.#plurnk.ensureReady();
    await this.#migrateLegacyPlurnkData(subjects);

    const existingActors = await this.#plurnk.listActors({ includeInactive: true });
    for (const actor of existingActors) {
      const shouldBeActive = subjects.has(actor.id);
      const isCurrentlyActive = actor.active !== false;
      if (shouldBeActive !== isCurrentlyActive) {
        await this.#plurnk.patchActor({
          id: actor.id,
          active: shouldBeActive,
        });
      }
    }
  }

  async #migrateLegacyPlurnkData(rosterSubjects: ReadonlySet<string>): Promise<void> {
    const legacyMembers = await this.#db.listLegacyPlurnkMembers.all<LegacyMemberRow>();
    for (const row of legacyMembers) {
      if (!row.roblox_subject.startsWith("agent:")) {
        await this.#plurnk.patchActor({
          id: row.roblox_subject,
          userName: row.username,
          displayName: row.display_name,
          active: row.active === 1 && rosterSubjects.has(row.roblox_subject),
          timezone: this.#timeZone,
          ...(row.avatar_url
            ? { photos: [{ value: row.avatar_url, type: "photo", primary: true }] }
            : {}),
        });
      }
      await this.#db.deleteLegacyPlurnkMember.run({ robloxSubject: row.roblox_subject });
    }

    const legacyItems = await this.#db.listLegacyPlurnkItems.all<LegacyItemRow>();
    if (legacyItems.length === 0) return;

    const existingSchedules = new Set(
      (await this.#plurnk.listSchedules()).map((entry) => entry.alias),
    );
    const todayDate = this.todayDate;

    for (const row of legacyItems) {
      if (!existingSchedules.has(row.task_alias)) {
        const sticky = row.rrule === null || row.sticky === 1;
        const encoded = Recurrence.toPlurnkSchedule(
          { startsOn: row.starts_on, rrule: row.rrule },
          sticky,
          this.#timeZone,
        );
        const ownerUri = row.assigner_subject.startsWith("agent:")
          ? this.agent().uri
          : `acp://${row.assigner_subject}`;
        const definition: Record<string, unknown> = {
          rule: encoded.rule,
          sticky: encoded.sticky,
          title: row.title,
          ...(row.note ? { description: row.note } : {}),
          owner: ownerUri,
          assignee: `acp://${row.assignee_subject}`,
          [VENDOR_EMOJI]: row.emoji,
          [VENDOR_CREATED_AT]: row.created_at,
          ...(row.reward_recipient_subject && row.reward_amount !== null
            ? {
                [VENDOR_REWARD_RECIPIENT]: `acp://${row.reward_recipient_subject}`,
                [VENDOR_REWARD_AMOUNT]: row.reward_amount,
              }
            : {}),
        };
        await this.#plurnk.addSchedule(row.task_alias, definition);
        if (
          row.latest_completion_on !== null &&
          (row.rrule === null || row.latest_completion_on === todayDate)
        ) {
          try {
            await this.#plurnk.setScheduleStatus(row.task_alias, "done");
          } catch {
            // Schedule may start in the future or already have aged past a non-sticky window.
          }
        } else if (
          row.latest_submission_on !== null &&
          (sticky || row.latest_submission_on === todayDate)
        ) {
          try {
            await this.#plurnk.setScheduleStatus(row.task_alias, "review");
          } catch {
            // Ignore inactive window on legacy submission backfill.
          }
        }
      }
      await this.#db.deleteLegacyPlurnkItem.run({ taskAlias: row.task_alias });
    }
  }

  async member(subjectOrUri: string): Promise<Member> {
    const found = await this.memberBySubject(subjectOrUri);
    if (!found) throw new NotFoundError("The member was not found.");
    return found;
  }

  async memberBySubject(subjectOrUri: string): Promise<Member | null> {
    const raw = subjectOrUri.trim();
    if (!raw) return null;
    if (
      raw === this.#agentProfile.subject ||
      raw.startsWith("agent:") ||
      raw.startsWith("session://")
    ) {
      return this.agent();
    }
    const subject = normalizePrincipalSubject(raw);
    const activeActors = await this.#plurnk.listActors();
    const match = activeActors.find((actor) => actor.id === subject);
    if (!match) return null;
    if (this.#rosterSubjects && !this.#rosterSubjects.has(match.id)) {
      return null;
    }
    return memberFromScimUser(match);
  }

  async members(): Promise<Member[]> {
    const activeActors = await this.#plurnk.listActors();
    return activeActors
      .filter((actor) => !this.#rosterSubjects || this.#rosterSubjects.has(actor.id))
      .map(memberFromScimUser);
  }

  async assignableMembers(): Promise<Member[]> {
    return this.members();
  }

  async getRewardLedger(recipientSubject?: string): Promise<RewardLedgerSnapshot> {
    const todayDate = this.todayDate;
    const tomorrowDate = Recurrence.addDays(todayDate, 1);
    const recentCutoff = Recurrence.addDays(todayDate, -14);

    // Ensure Plurnk `done` transitions reconcile into `task_completions` before summarizing settlements.
    await this.#reconcileScheduleCompletions(todayDate);

    let normalizedRecipient: string | undefined;
    if (recipientSubject !== undefined) {
      const verified = await this.#assertAssignableMember(recipientSubject);
      normalizedRecipient = verified.subject;
    }

    const [allActors, assignable, rows] = await Promise.all([
      this.#plurnk.listActors({ includeInactive: true }),
      normalizedRecipient !== undefined
        ? this.member(normalizedRecipient).then((m) => [m])
        : this.assignableMembers(),
      this.#db.listRewardPayouts.all<RewardPayoutRow>({
        recipientSubject: normalizedRecipient ?? null,
        occursOn: todayDate,
      }),
    ]);

    const actorMap = new Map<string, Member>();
    for (const actor of allActors) {
      actorMap.set(actor.id, memberFromScimUser(actor));
    }

    const payoutsByRecipient = new Map<string, RewardPayoutSummary[]>();
    for (const row of rows) {
      const recipientMember = actorMap.get(row.recipient_subject);
      const payerMember = actorMap.get(row.payer_subject);
      const summary: RewardPayoutSummary = {
        taskAlias: row.task_alias,
        emoji: row.emoji,
        title: row.title,
        note: row.note ?? null,
        startsOn: row.starts_on,
        amount: row.amount,
        recipientSubject: row.recipient_subject,
        recipientUsername: recipientMember?.username ?? row.recipient_subject,
        recipientDisplayName: recipientMember?.displayName ?? row.recipient_subject,
        payerSubject: row.payer_subject,
        payerUsername: payerMember?.username ?? row.payer_subject,
        payerDisplayName: payerMember?.displayName ?? row.payer_subject,
        settled: row.last_completed_on !== null,
        lastCompletedOn: row.last_completed_on,
      };
      const list = payoutsByRecipient.get(row.recipient_subject) ?? [];
      list.push(summary);
      payoutsByRecipient.set(row.recipient_subject, list);
    }

    const recipients: RecipientRewardLedger[] = [];
    for (const candidate of assignable) {
      const allPayouts = payoutsByRecipient.get(candidate.subject) ?? [];
      if (normalizedRecipient === undefined && allPayouts.length === 0) {
        continue;
      }
      const todayPayouts = allPayouts.filter((payout) => payout.startsOn === todayDate);
      const tomorrowPayouts = allPayouts.filter((payout) => payout.startsOn === tomorrowDate);
      const furtherAheadPayouts = allPayouts.filter((payout) => payout.startsOn > tomorrowDate);
      const furtherAheadAmount = furtherAheadPayouts.reduce((sum, p) => sum + p.amount, 0);
      const unsettledPayouts = allPayouts.filter((payout) => !payout.settled);
      const unsettledTotal = unsettledPayouts.reduce((sum, p) => sum + p.amount, 0);
      const recentlySettledPayouts = allPayouts
        .filter(
          (payout) =>
            payout.settled &&
            payout.lastCompletedOn !== null &&
            payout.lastCompletedOn >= recentCutoff,
        )
        .slice(0, 20);

      const tomorrowSummary = summarizeRewardDay(
        tomorrowDate,
        this.#rewards.tomorrowCap,
        tomorrowPayouts,
      );
      if (furtherAheadAmount > 0) {
        tomorrowSummary.remaining = 0;
      }

      recipients.push({
        recipient: candidate,
        today: summarizeRewardDay(todayDate, this.#rewards.dailyCap, todayPayouts),
        tomorrowPrebank: tomorrowSummary,
        furtherAheadAmount,
        furtherAheadPayouts,
        unsettledTotal,
        unsettledPayouts,
        recentlySettledPayouts,
      });
    }

    return {
      todayDate,
      tomorrowDate,
      unit: this.#rewards.unit,
      dailyCap: this.#rewards.dailyCap,
      tomorrowPrebankCap: this.#rewards.tomorrowCap,
      recipients,
    };
  }

  async issueReward(input: IssueRewardInput): Promise<{
    task: Task;
    scheduledOn: string;
    prebanked: boolean;
    ledger: RecipientRewardLedger;
  }> {
    const recipient = await this.#assertAssignableMember(input.recipientSubject);
    const payer = await this.#assertAssignableMember(input.payerSubject);
    const { unit, dailyCap, tomorrowCap } = this.#rewards;
    if (
      !Number.isSafeInteger(input.amount) ||
      input.amount < 1 ||
      dailyCap < 1 ||
      input.amount > dailyCap
    ) {
      throw new InputError(`amount must be an integer between 1 and ${Math.max(1, dailyCap)}.`);
    }

    const snapshot = await this.getRewardLedger(recipient.subject);
    const current = snapshot.recipients[0];
    if (!current) {
      throw new NotFoundError("Reward ledger recipient was not found.");
    }

    let scheduledOn: string;
    if (input.startsOn !== undefined) {
      scheduledOn = Recurrence.assertDate(input.startsOn);
    } else if (current.today.remaining >= input.amount) {
      scheduledOn = snapshot.todayDate;
    } else if (current.tomorrowPrebank.remaining >= input.amount) {
      scheduledOn = snapshot.tomorrowDate;
    } else {
      throw new InputError(
        `${recipient.displayName}'s ${unit} budget cannot fit ${input.amount} ${unit} right now (today ${snapshot.todayDate}: ${current.today.awarded}/${dailyCap}, tomorrow pre-bank ${snapshot.tomorrowDate}: ${current.tomorrowPrebank.awarded}/${tomorrowCap}${current.furtherAheadAmount > 0 ? `, plus ${current.furtherAheadAmount} ${unit} already pre-banked further ahead` : ""}).`,
      );
    }

    const prebanked = scheduledOn > snapshot.todayDate;
    const rawReason = input.title?.trim() ?? "";
    const defaultPrefix = `Pay ${recipient.displayName} ${input.amount} ${unit}${prebanked ? " (Pre-Banked)" : ""}`;
    const fullTitle =
      rawReason.length === 0
        ? defaultPrefix
        : rawReason.toLowerCase().startsWith("pay ")
          ? rawReason
          : `${defaultPrefix} for ${rawReason}`;

    const alias = await this.#allocateAlias("reward");
    const task = await this.createTask(
      {
        alias,
        title: fullTitle.slice(0, 120),
        assigneeSubject: payer.subject,
        emoji: input.emoji ?? "💰",
        note: input.note ?? null,
        startsOn: scheduledOn,
        recurrence: { repeat: "once" },
        rewardRecipientSubject: recipient.subject,
        rewardAmount: input.amount,
      },
      { admin: true, assignerSubject: payer.subject },
    );

    const updatedSnapshot = await this.getRewardLedger(recipient.subject);
    const updatedLedger = updatedSnapshot.recipients[0];
    if (!updatedLedger) {
      throw new Error("Updated reward ledger recipient was not found.");
    }
    return {
      task,
      scheduledOn,
      prebanked,
      ledger: updatedLedger,
    };
  }

  async listTasks(
    filter: TaskFilter = {},
    actor: { admin?: boolean; actorSubject?: string } = { admin: true },
  ): Promise<Task[]> {
    const occursOn = this.todayDate;
    const rawPerspective = filter.memberSubject ?? actor.actorSubject;
    const perspectiveSubject =
      rawPerspective !== undefined ? (await this.member(rawPerspective)).subject : undefined;
    const filterAssignee =
      filter.assigneeSubject !== undefined
        ? normalizePrincipalSubject(filter.assigneeSubject)
        : undefined;
    const filterAssigner =
      filter.assignerSubject !== undefined
        ? filter.assignerSubject.startsWith("session://") ||
          filter.assignerSubject.startsWith("agent:")
          ? this.#agentProfile.subject
          : normalizePrincipalSubject(filter.assignerSubject)
        : undefined;

    const { candidates, completionsByAlias, attemptsByAlias, cardStatesByAlias } =
      await this.#loadWorkspaceState(occursOn);

    const tasks: Task[] = [];
    for (const candidate of candidates) {
      if (
        perspectiveSubject !== undefined &&
        !actor.admin &&
        candidate.assignee.subject !== perspectiveSubject &&
        candidate.assigner.subject !== perspectiveSubject
      ) {
        continue;
      }
      if (
        filter.memberSubject !== undefined &&
        perspectiveSubject !== undefined &&
        candidate.assignee.subject !== perspectiveSubject &&
        candidate.assigner.subject !== perspectiveSubject
      ) {
        continue;
      }
      if (filterAssignee !== undefined && candidate.assignee.subject !== filterAssignee) {
        continue;
      }
      if (filterAssigner !== undefined && candidate.assigner.subject !== filterAssigner) {
        continue;
      }

      const completedDates = completionsByAlias.get(candidate.alias) ?? new Set<string>();
      // Age off one-shot schedules completed on an earlier calendar day.
      if (
        candidate.rrule === null &&
        candidate.startsOn < occursOn &&
        hasCompletionInWindow(completedDates, candidate.startsOn, occursOn)
      ) {
        continue;
      }

      const task = buildVisibleItem(
        candidate,
        occursOn,
        {
          memberSubject: perspectiveSubject,
          admin: actor.admin,
        },
        attemptsByAlias.get(candidate.alias) ?? [],
        completedDates,
        cardStatesByAlias.get(candidate.alias) ?? [],
      );
      if (!task) continue;
      if (
        !task.occursToday &&
        task.rrule !== null &&
        !Recurrence.hasOnOrAfter(candidate.parsedRule, occursOn)
      ) {
        continue;
      }
      if (filter.status !== undefined && task.status !== filter.status) continue;
      if (filter.occursToday !== undefined && task.occursToday !== filter.occursToday) continue;
      if (filter.hasPlay !== undefined && task.hasPlay !== filter.hasPlay) continue;
      tasks.push(task);
    }

    return tasks.sort((left, right) => compareTasks(left, right, perspectiveSubject));
  }

  async today(memberSubject: string): Promise<VisibleItem[]> {
    const normalized = normalizePrincipalSubject(memberSubject);
    return this.listTasks({ memberSubject: normalized }, { actorSubject: normalized });
  }

  async getTask(alias: string, actor: TaskActor = { admin: true }): Promise<Task> {
    const occursOn = this.todayDate;
    const { candidates, completionsByAlias, attemptsByAlias, cardStatesByAlias } =
      await this.#loadWorkspaceState(occursOn, alias);
    const candidate = candidates.find((entry) => entry.alias === alias);
    if (!candidate) throw new NotFoundError("The task was not found.");

    const actorSubject = actor.admin ? undefined : normalizePrincipalSubject(actor.actorSubject);
    if (!actor.admin && candidate.assigner.subject !== actorSubject) {
      throw new AuthorizationError();
    }

    const task = buildVisibleItem(
      candidate,
      occursOn,
      {
        memberSubject: actorSubject,
        admin: Boolean(actor.admin),
      },
      attemptsByAlias.get(alias) ?? [],
      completionsByAlias.get(alias) ?? new Set(),
      cardStatesByAlias.get(alias) ?? [],
    );
    if (!task) throw new NotFoundError("The task was not found.");
    return task;
  }

  async getTaskForMember(memberSubject: string, alias: string): Promise<Task> {
    const member = await this.member(memberSubject);
    const occursOn = this.todayDate;
    const { candidates, completionsByAlias, attemptsByAlias, cardStatesByAlias } =
      await this.#loadWorkspaceState(occursOn, alias);
    const candidate = candidates.find((entry) => entry.alias === alias);
    if (!candidate) throw new NotFoundError("The task was not found.");
    if (
      candidate.assignee.subject !== member.subject &&
      candidate.assigner.subject !== member.subject
    ) {
      throw new AuthorizationError();
    }
    const task = buildVisibleItem(
      candidate,
      occursOn,
      { memberSubject: member.subject },
      attemptsByAlias.get(alias) ?? [],
      completionsByAlias.get(alias) ?? new Set(),
      cardStatesByAlias.get(alias) ?? [],
    );
    if (!task) throw new NotFoundError("The task was not found.");
    return task;
  }

  async getPlayTask(memberSubject: string, alias: string): Promise<Task> {
    const task = await this.getTaskForMember(memberSubject, alias);
    if (!task.hasPlay) {
      throw new NotFoundError("This task does not have a Play activity.");
    }
    return task;
  }

  async setPlayDeck(input: SetPlayDeckInput, actor: TaskActor = { admin: true }): Promise<Task> {
    const validatedContent =
      input.content === null ? null : (validatePlayContent(input.content) ?? null);
    const requestedAlias = input.alias?.trim();

    if (requestedAlias) {
      if (!SCHEDULE_ALIAS_PATTERN.test(requestedAlias)) {
        throw new InputError(
          `Invalid schedule alias '${requestedAlias}'. Aliases must match /^[a-z][a-z0-9-]*$/.`,
        );
      }
      const existingSchedules = await this.#plurnk.listSchedules();
      const exists = existingSchedules.some((entry) => entry.alias === requestedAlias);
      if (exists) {
        const current = await this.getTask(requestedAlias, actor);
        if (validatedContent === null) {
          await this.#db.deleteTaskPlayArtifact.run({ taskAlias: requestedAlias });
        } else {
          await this.#db.upsertTaskPlayArtifact.run({
            taskAlias: requestedAlias,
            content: validatedContent,
          });
        }
        if (input.resetProgress) {
          await this.#db.resetPlayAtomic.run({
            taskAlias: requestedAlias,
            occursOn: this.todayDate,
            carryForward: current.rrule === null || current.sticky ? 1 : 0,
          });
        }
        return this.getTask(requestedAlias, actor);
      }
    }

    if (validatedContent === null) {
      throw new NotFoundError(
        requestedAlias
          ? `Schedule '${requestedAlias}' was not found.`
          : "Provide an existing schedule alias when clearing a Play deck.",
      );
    }
    if (!input.title || !input.assigneeSubject) {
      throw new InputError(
        "Creating a new Play task requires both 'title' and 'assignee' (or pass an existing Plurnk schedule 'alias').",
      );
    }
    return this.createTask(
      {
        alias: requestedAlias,
        title: input.title,
        assigneeSubject: input.assigneeSubject,
        emoji: input.emoji,
        note: input.note,
        startsOn: input.startsOn,
        recurrence: input.recurrence,
        sticky: input.sticky,
        content: validatedContent,
      },
      actor,
    );
  }

  async recordPlayCardView(memberSubject: string, alias: string): Promise<void> {
    const task = await this.getPlayTask(memberSubject, alias);
    if (!task.canPlay || !task.play?.activeCard) return;
    const occursOn = this.todayDate;
    const stateOccursOn = task.rrule === null ? task.startsOn : occursOn;
    await this.#db.recordTaskPlayCardView.run({
      taskAlias: alias,
      occursOn: stateOccursOn,
      cardIndex: task.play.activeCard.index,
    });
  }

  async submitPlayAttempt(
    memberSubject: string,
    alias: string,
    rawSubmission: unknown,
  ): Promise<Task> {
    const normalizedMember = normalizePrincipalSubject(memberSubject);
    const task = await this.getPlayTask(normalizedMember, alias);
    if (task.assigneeSubject !== normalizedMember) {
      throw new AuthorizationError("Only the assignee can play this activity.");
    }
    if (!task.occursToday) {
      throw new InputError("This item does not occur today.");
    }
    if (!task.content || !task.play) {
      throw new NotFoundError("This task does not have a Play activity.");
    }
    if (task.play.completed || !task.play.activeCard) {
      return task;
    }
    const cards = parsePlayDeck(task.content);
    const cardIndex = task.play.activeCard.index;
    const card = cards[cardIndex];
    if (!card) return task;
    const evaluation = evaluateCardSubmission(card, rawSubmission);
    const occursOn = this.todayDate;
    const attemptOccursOn = task.rrule === null ? task.startsOn : occursOn;

    const autoComplete =
      evaluation.correct &&
      task.occursToday &&
      !task.verifiedToday &&
      task.play.cards.every((entry) => entry.cardIndex === cardIndex || entry.solved);

    if (autoComplete) {
      await this.#plurnk.setScheduleStatus(alias, "done");
    }

    await this.#db.recordPlayAttemptAtomic.run({
      taskAlias: alias,
      attemptOccursOn,
      completionOccursOn: occursOn,
      cardIndex,
      submission: evaluation.submission,
      correct: evaluation.correct ? 1 : 0,
      autoComplete: autoComplete ? 1 : 0,
      completedBySubject: task.assignerSubject,
    });
    return this.getPlayTask(normalizedMember, alias);
  }

  async reopenPlayCard(
    alias: string,
    input: ReopenPlayCardInput,
    actor: TaskActor = { admin: true },
  ): Promise<Task> {
    const task = await this.getTask(alias, actor);
    if (!task.content || !task.play) {
      throw new InputError("This task does not have a Play activity.");
    }
    if (!task.occursToday) {
      throw new InputError("This item does not occur today.");
    }
    const cards = parsePlayDeck(task.content);
    const resolvedIndex =
      input.cardIndex !== undefined
        ? input.cardIndex
        : input.cardNumber !== undefined
          ? input.cardNumber - 1
          : -1;
    if (
      !Number.isSafeInteger(resolvedIndex) ||
      resolvedIndex < 0 ||
      resolvedIndex >= cards.length
    ) {
      throw new InputError(
        `Provide a valid cardNumber (1-${cards.length}) or cardIndex (0-${cards.length - 1}).`,
      );
    }
    const feedback = validateCoachFeedback(input.feedback);
    const occursOn = this.todayDate;
    const stateOccursOn = task.rrule === null ? task.startsOn : occursOn;

    if (task.verifiedToday || task.submittedToday) {
      await this.#plurnk.setScheduleStatus(
        alias,
        "open",
        actor.admin ? undefined : normalizePrincipalSubject(actor.actorSubject),
      );
    }

    await this.#db.reopenPlayCardAtomic.run({
      taskAlias: alias,
      occursOn,
      stateOccursOn,
      cardIndex: resolvedIndex,
      coachFeedback: feedback,
      carryForward: task.rrule === null || task.sticky ? 1 : 0,
    });

    return this.getTask(alias, actor);
  }

  async resetPlay(memberSubject: string, alias: string): Promise<Task> {
    const normalizedMember = normalizePrincipalSubject(memberSubject);
    const task = await this.getPlayTask(normalizedMember, alias);
    if (task.assigneeSubject !== normalizedMember) {
      throw new AuthorizationError("Only the assignee can reset this activity.");
    }
    if (!task.occursToday) {
      throw new InputError("This item does not occur today.");
    }
    await this.#db.resetPlayAtomic.run({
      taskAlias: alias,
      occursOn: this.todayDate,
      carryForward: task.rrule === null || task.sticky ? 1 : 0,
    });
    return this.getPlayTask(normalizedMember, alias);
  }

  async createTask(input: TaskInput, actor: TaskActor = { admin: true }): Promise<Task> {
    const assigner = actor.admin
      ? actor.assignerSubject !== undefined
        ? await this.member(actor.assignerSubject)
        : this.agent()
      : await this.member(actor.actorSubject);
    const assignee = await this.#assertAssignableMember(input.assigneeSubject);
    const startsOn = Recurrence.assertDate(input.startsOn ?? this.todayDate);
    if (startsOn < this.todayDate) {
      throw new InputError("A new item cannot start before today.");
    }
    const content = validatePlayContent(input.content);
    const recurrence = normalizeRecurrence(input.recurrence);
    const sticky = resolveSticky(recurrence, input.sticky, false);
    const rrule = Recurrence.build(recurrence, startsOn);
    const emoji = validateEmoji(input.emoji || this.#randomEmoji());
    const title = validateTitle(input.title);
    const note = validateNote(input.note);

    let alias: string;
    if (input.alias !== undefined) {
      const candidateAlias = input.alias.trim();
      if (!SCHEDULE_ALIAS_PATTERN.test(candidateAlias)) {
        throw new InputError(
          `Invalid schedule alias '${candidateAlias}'. Aliases must match /^[a-z][a-z0-9-]*$/.`,
        );
      }
      alias = candidateAlias;
    } else {
      alias = await this.#allocateAlias("task");
    }

    const { rewardRecipientSubject, rewardAmount, rewardCap } = await this.#validateRewardFields({
      rewardRecipientSubject: input.rewardRecipientSubject ?? null,
      rewardAmount: input.rewardAmount ?? null,
      recurrence,
      startsOn,
      excludingAlias: null,
    });

    if (rewardRecipientSubject !== null && rewardAmount !== null) {
      try {
        await this.#db.upsertRewardPayoutAtomic.run({
          taskAlias: alias,
          emoji,
          title,
          note,
          startsOn,
          payerSubject: assignee.subject,
          recipientSubject: rewardRecipientSubject,
          amount: rewardAmount,
          rewardCap,
        });
      } catch (error) {
        if (error instanceof Error && error.message.includes("REWARD_CAP_EXCEEDED")) {
          throw new InputError(
            `Reward exceeds the configured ${this.#rewards.unit} cap for ${startsOn}.`,
            { cause: error },
          );
        }
        throw error;
      }
    }

    const encoded = Recurrence.toPlurnkSchedule({ startsOn, rrule }, sticky, this.#timeZone);
    const createdAtIso = this.#clock().toISOString();
    const definition: Record<string, unknown> = {
      rule: encoded.rule,
      sticky: encoded.sticky,
      title,
      ...(note ? { description: note } : {}),
      owner: assigner.uri,
      assignee: assignee.uri,
      [VENDOR_EMOJI]: emoji,
      [VENDOR_CREATED_AT]: createdAtIso,
      ...(rewardRecipientSubject !== null && rewardAmount !== null
        ? {
            [VENDOR_REWARD_RECIPIENT]: `acp://${rewardRecipientSubject}`,
            [VENDOR_REWARD_AMOUNT]: rewardAmount,
          }
        : {}),
    };

    try {
      await this.#plurnk.addSchedule(alias, definition, actor.admin ? undefined : assigner.subject);
      if (content) {
        await this.#db.upsertTaskPlayArtifact.run({
          taskAlias: alias,
          content,
        });
      }
    } catch (error) {
      if (rewardRecipientSubject !== null) {
        await this.#db.deleteRewardPayout.run({ taskAlias: alias });
      }
      throw error;
    }

    return this.getTask(alias, actor);
  }

  async createItem(assignerSubject: string, input: ItemInput): Promise<Task> {
    return this.createTask(input, actorForMemberSubject(assignerSubject));
  }

  async itemForAssigner(assignerSubject: string, alias: string): Promise<Task> {
    return this.getTask(alias, actorForMemberSubject(assignerSubject));
  }

  async updateTask(
    alias: string,
    patch: TaskUpdateInput,
    actor: TaskActor = { admin: true },
  ): Promise<Task> {
    const existing = await this.getTask(alias, actor);
    const assignee = await this.#assertAssignableMember(
      patch.assigneeSubject ?? existing.assigneeSubject,
    );
    const startsOn = Recurrence.assertDate(patch.startsOn ?? existing.startsOn);
    if (startsOn < this.todayDate && startsOn !== existing.startsOn) {
      throw new InputError("An item cannot be moved to a past date.");
    }
    const recurrence = normalizeRecurrence(patch.recurrence, existing.recurrence);
    const emoji = validateEmoji(
      patch.emoji !== undefined ? patch.emoji || this.#randomEmoji() : existing.emoji,
    );
    const title = validateTitle(patch.title ?? existing.title);
    const note = patch.note !== undefined ? validateNote(patch.note) : existing.note;
    const rrule = Recurrence.build(recurrence, startsOn);
    const sticky = resolveSticky(
      recurrence,
      patch.sticky,
      existing.rrule === null ? false : existing.sticky,
    );

    const nextRewardRecipient =
      patch.rewardRecipientSubject !== undefined
        ? patch.rewardRecipientSubject
        : existing.rewardRecipientSubject;
    const nextRewardAmount =
      patch.rewardAmount !== undefined ? patch.rewardAmount : existing.rewardAmount;
    const skipCapCheck =
      (nextRewardRecipient ? normalizePrincipalSubject(nextRewardRecipient) : null) ===
        existing.rewardRecipientSubject &&
      nextRewardAmount === existing.rewardAmount &&
      startsOn === existing.startsOn;

    const { rewardRecipientSubject, rewardAmount, rewardCap } = await this.#validateRewardFields({
      rewardRecipientSubject: nextRewardRecipient ?? null,
      rewardAmount: nextRewardAmount ?? null,
      recurrence,
      startsOn,
      excludingAlias: alias,
      skipCapCheck,
    });

    if (rewardRecipientSubject !== null && rewardAmount !== null) {
      try {
        await this.#db.upsertRewardPayoutAtomic.run({
          taskAlias: alias,
          emoji,
          title,
          note,
          startsOn,
          payerSubject: assignee.subject,
          recipientSubject: rewardRecipientSubject,
          amount: rewardAmount,
          rewardCap,
        });
      } catch (error) {
        if (error instanceof Error && error.message.includes("REWARD_CAP_EXCEEDED")) {
          throw new InputError(
            `Reward exceeds the configured ${this.#rewards.unit} cap for ${startsOn}.`,
            { cause: error },
          );
        }
        throw error;
      }
    } else if (existing.rewardRecipientSubject !== null) {
      await this.#db.deleteRewardPayout.run({ taskAlias: alias });
    }

    const encoded = Recurrence.toPlurnkSchedule({ startsOn, rrule }, sticky, this.#timeZone);
    const currentSchedules = await this.#plurnk.listSchedules();
    const rawCurrent = currentSchedules.find((entry) => entry.alias === alias);
    const preservedCreatedAt =
      typeof rawCurrent?.definition[VENDOR_CREATED_AT] === "string"
        ? rawCurrent.definition[VENDOR_CREATED_AT]
        : this.#clock().toISOString();

    const definition: Record<string, unknown> = {
      rule: encoded.rule,
      sticky: encoded.sticky,
      title,
      ...(note ? { description: note } : {}),
      owner: existing.assigner.uri,
      assignee: assignee.uri,
      [VENDOR_EMOJI]: emoji,
      [VENDOR_CREATED_AT]: preservedCreatedAt,
      ...(rewardRecipientSubject !== null && rewardAmount !== null
        ? {
            [VENDOR_REWARD_RECIPIENT]: `acp://${rewardRecipientSubject}`,
            [VENDOR_REWARD_AMOUNT]: rewardAmount,
          }
        : {}),
    };

    const delegatedActor = actor.admin ? undefined : normalizePrincipalSubject(actor.actorSubject);
    await this.#plurnk.replaceSchedule(alias, definition, delegatedActor);

    const clearScheduleHistory =
      assignee.subject !== existing.assigneeSubject ||
      (rrule === null) !== (existing.rrule === null) ||
      (rrule === null || sticky) !== existing.sticky;

    if (clearScheduleHistory) {
      await this.#db.resetPlayAtomic.run({
        taskAlias: alias,
        occursOn: this.todayDate,
        carryForward: 1,
      });
      if (assignee.subject !== existing.assigneeSubject && existing.submittedToday) {
        try {
          await this.#plurnk.setScheduleStatus(alias, "open", delegatedActor);
        } catch {
          // Ignore if schedule continuity already reset status to open.
        }
      }
    }

    if (patch.content !== undefined) {
      const playContent = validatePlayContent(patch.content) ?? null;
      if (playContent === null) {
        await this.#db.deleteTaskPlayArtifact.run({ taskAlias: alias });
      } else {
        await this.#db.upsertTaskPlayArtifact.run({
          taskAlias: alias,
          content: playContent,
        });
      }
    }

    return this.getTask(alias, actor);
  }

  async updateItem(assignerSubject: string, alias: string, input: ItemInput): Promise<Task> {
    return this.updateTask(alias, input, actorForMemberSubject(assignerSubject));
  }

  async deleteTask(alias: string, actor: TaskActor = { admin: true }): Promise<void> {
    await this.getTask(alias, actor);
    await this.#plurnk.removeSchedule(
      alias,
      actor.admin ? undefined : normalizePrincipalSubject(actor.actorSubject),
    );
    await this.#db.deleteTaskAppState.run({ taskAlias: alias });
  }

  async deleteItem(assignerSubject: string, alias: string): Promise<void> {
    await this.deleteTask(alias, actorForMemberSubject(assignerSubject));
  }

  async submitToday(assigneeSubject: string, alias: string): Promise<Task> {
    const normalizedAssignee = normalizePrincipalSubject(assigneeSubject);
    const task = await this.getTaskForMember(normalizedAssignee, alias);
    if (
      task.assigneeSubject !== normalizedAssignee ||
      task.assignerSubject === normalizedAssignee
    ) {
      throw new AuthorizationError();
    }
    if (!task.occursToday) {
      throw new InputError("This item does not occur today.");
    }
    if (task.hasPlay) {
      throw new InputError("Complete the Play activity to submit this item.");
    }
    if (!task.verifiedToday && !task.submittedToday) {
      await this.#plurnk.setScheduleStatus(alias, "review", normalizedAssignee);
    }
    return this.getTaskForMember(normalizedAssignee, alias);
  }

  async unsubmitToday(assigneeSubject: string, alias: string): Promise<Task> {
    const normalizedAssignee = normalizePrincipalSubject(assigneeSubject);
    const task = await this.getTaskForMember(normalizedAssignee, alias);
    if (
      task.assigneeSubject !== normalizedAssignee ||
      task.assignerSubject === normalizedAssignee ||
      task.verifiedToday
    ) {
      throw new AuthorizationError();
    }
    if (!task.occursToday) {
      throw new InputError("This item does not occur today.");
    }
    if (task.submittedToday) {
      await this.#plurnk.setScheduleStatus(alias, "open", normalizedAssignee);
    }
    return this.getTaskForMember(normalizedAssignee, alias);
  }

  async unsubmitTask(alias: string, actor: TaskActor = { admin: true }): Promise<Task> {
    const task = await this.getTask(alias, actor);
    if (!task.occursToday) {
      throw new InputError("This item does not occur today.");
    }
    if (task.submittedToday) {
      await this.#plurnk.setScheduleStatus(
        alias,
        "open",
        actor.admin ? undefined : normalizePrincipalSubject(actor.actorSubject),
      );
    }
    return this.getTask(alias, actor);
  }

  async completeTask(alias: string, actor: TaskActor = { admin: true }): Promise<Task> {
    const task = await this.getTask(alias, actor);
    if (!task.occursToday) {
      throw new InputError("This item does not occur today.");
    }
    await this.#plurnk.setScheduleStatus(
      alias,
      "done",
      actor.admin ? undefined : normalizePrincipalSubject(actor.actorSubject),
    );
    await this.#db.recordTaskCompletion.run({
      taskAlias: alias,
      occursOn: this.todayDate,
      completedBySubject: task.assignerSubject,
    });
    return this.getTask(alias, actor);
  }

  async completeToday(assignerSubject: string, alias: string): Promise<void> {
    await this.completeTask(alias, actorForMemberSubject(assignerSubject));
  }

  async uncompleteTask(alias: string, actor: TaskActor = { admin: true }): Promise<Task> {
    const task = await this.getTask(alias, actor);
    if (!task.occursToday) {
      throw new InputError("This item does not occur today.");
    }
    await this.#plurnk.setScheduleStatus(
      alias,
      "open",
      actor.admin ? undefined : normalizePrincipalSubject(actor.actorSubject),
    );
    await this.#db.uncompleteTaskAtomic.run({
      taskAlias: alias,
      occursOn: this.todayDate,
      carryForward: task.rrule === null || task.sticky ? 1 : 0,
    });
    return this.getTask(alias, actor);
  }

  async uncompleteToday(assignerSubject: string, alias: string): Promise<void> {
    await this.uncompleteTask(alias, actorForMemberSubject(assignerSubject));
  }

  async #allocateAlias(prefix: "task" | "reward"): Promise<string> {
    const existing = new Set((await this.#plurnk.listSchedules()).map((entry) => entry.alias));
    for (let tries = 0; tries < 10_000; tries += 1) {
      const row = await this.#db.allocateTaskSequence.get<{ seq: number }>();
      const seq = row?.seq ?? 1;
      const candidate = `${prefix}-${seq}`;
      if (!existing.has(candidate)) {
        return candidate;
      }
    }
    throw new Error("Unable to allocate a unique Plurnk schedule alias.");
  }

  async #reconcileScheduleCompletions(occursOn: string): Promise<void> {
    await this.#loadWorkspaceState(occursOn);
  }

  async #loadWorkspaceState(
    occursOn: string,
    onlyAlias?: string,
  ): Promise<{
    candidates: HydratedScheduleCandidate[];
    completionsByAlias: Map<string, Set<string>>;
    attemptsByAlias: Map<string, PlayAttemptRow[]>;
    cardStatesByAlias: Map<string, PlayCardStateRow[]>;
  }> {
    const [schedules, actors, artifacts, completionRows, attemptRows, cardStateRows] =
      await Promise.all([
        this.#plurnk.listSchedules(),
        this.#plurnk.listActors({ includeInactive: true }),
        onlyAlias !== undefined
          ? this.#db.getTaskPlayArtifact
              .get<{ task_alias: string; content: string }>({ taskAlias: onlyAlias })
              .then((row) => (row ? [row] : []))
          : this.#db.listAllTaskPlayArtifacts.all<{ task_alias: string; content: string }>(),
        onlyAlias !== undefined
          ? this.#db.listTaskCompletionDates
              .all<{ occurs_on: string }>({ taskAlias: onlyAlias, occursOn })
              .then((rows) => rows.map((r) => ({ task_alias: onlyAlias, occurs_on: r.occurs_on })))
          : this.#db.listAllCompletionDatesUpTo.all<{ task_alias: string; occurs_on: string }>({
              occursOn,
            }),
        this.#db.listAllPlayAttemptsUpTo.all<PlayAttemptRow>({ occursOn }),
        this.#db.listAllPlayCardStatesUpTo.all<PlayCardStateRow>({ occursOn }),
      ]);

    const actorBySubject = new Map<string, Member>();
    for (const scim of actors) {
      actorBySubject.set(scim.id, memberFromScimUser(scim));
    }

    const artifactByAlias = new Map<string, string>();
    for (const artifact of artifacts) {
      artifactByAlias.set(artifact.task_alias, artifact.content);
    }

    const completionsByAlias = new Map<string, Set<string>>();
    for (const row of completionRows) {
      const set = completionsByAlias.get(row.task_alias) ?? new Set<string>();
      set.add(row.occurs_on);
      completionsByAlias.set(row.task_alias, set);
    }

    const attemptsByAlias = new Map<string, PlayAttemptRow[]>();
    for (const row of attemptRows) {
      if (onlyAlias !== undefined && row.task_alias !== onlyAlias) continue;
      const list = attemptsByAlias.get(row.task_alias) ?? [];
      list.push(row);
      attemptsByAlias.set(row.task_alias, list);
    }

    const cardStatesByAlias = new Map<string, PlayCardStateRow[]>();
    for (const row of cardStateRows) {
      if (onlyAlias !== undefined && row.task_alias !== onlyAlias) continue;
      const list = cardStatesByAlias.get(row.task_alias) ?? [];
      list.push(row);
      cardStatesByAlias.set(row.task_alias, list);
    }

    const candidates: HydratedScheduleCandidate[] = [];
    for (const entry of schedules) {
      if (onlyAlias !== undefined && entry.alias !== onlyAlias) continue;
      const hydrated = await this.#hydrateScheduleEntry(
        entry,
        occursOn,
        actorBySubject,
        artifactByAlias,
        completionsByAlias,
      );
      if (hydrated) {
        candidates.push(hydrated);
      }
    }

    if (onlyAlias === undefined) {
      const liveScheduleAliases = new Set(schedules.map((entry) => entry.alias));
      const unsettledPayouts = await this.#db.listUnsettledRewardPayoutAliases.all<{
        task_alias: string;
      }>();
      for (const row of unsettledPayouts) {
        if (!liveScheduleAliases.has(row.task_alias)) {
          await this.#db.deleteUnsettledRewardPayout.run({ taskAlias: row.task_alias });
        }
      }
    }

    candidates.sort(
      (a, b) => a.createdAtOrder.localeCompare(b.createdAtOrder) || a.alias.localeCompare(b.alias),
    );

    return {
      candidates,
      completionsByAlias,
      attemptsByAlias,
      cardStatesByAlias,
    };
  }

  async #hydrateScheduleEntry(
    entry: PlurnkScheduleEntry,
    occursOn: string,
    actorBySubject: ReadonlyMap<string, Member>,
    artifactByAlias: ReadonlyMap<string, string>,
    completionsByAlias: Map<string, Set<string>>,
  ): Promise<HydratedScheduleCandidate | null> {
    if (entry.state === "disabled") return null;
    const def = entry.definition;
    const rawTitle = typeof def.title === "string" ? def.title.trim() : "";
    const rawAssignee = typeof def.assignee === "string" ? def.assignee.trim() : "";
    const rawRule = typeof def.rule === "string" ? def.rule.trim() : "";
    if (!rawTitle || !rawAssignee.startsWith("acp://") || !rawRule) {
      return null;
    }

    const assigneeSubject = normalizePrincipalSubject(rawAssignee);
    if (!assigneeSubject) return null;
    const assignee = actorBySubject.get(assigneeSubject) ?? {
      subject: assigneeSubject,
      uri: `acp://${assigneeSubject}`,
      username: assigneeSubject,
      displayName: assigneeSubject,
      avatarUrl: null,
    };

    const rawOwner = typeof def.owner === "string" ? def.owner.trim() : "";
    let assigner: Member;
    if (!rawOwner || rawOwner.startsWith("session://")) {
      const baseAgent = this.agent();
      assigner = rawOwner ? { ...baseAgent, uri: rawOwner } : baseAgent;
    } else if (rawOwner.startsWith("acp://")) {
      const ownerSubject = normalizePrincipalSubject(rawOwner);
      assigner = actorBySubject.get(ownerSubject) ?? {
        subject: ownerSubject,
        uri: `acp://${ownerSubject}`,
        username: ownerSubject,
        displayName: ownerSubject,
        avatarUrl: null,
      };
    } else {
      assigner = this.agent();
    }

    let decoded: ReturnType<typeof Recurrence.fromPlurnkRule>;
    try {
      decoded = Recurrence.fromPlurnkRule(
        rawRule,
        Boolean(def.sticky),
        this.#timeZone,
        this.#clock().getTime(),
      );
    } catch {
      return null;
    }

    const playContent = artifactByAlias.get(entry.alias) ?? null;
    const rawEmoji = typeof def[VENDOR_EMOJI] === "string" ? def[VENDOR_EMOJI].trim() : "";
    const emoji = rawEmoji || (playContent ? "🎮" : "📋");
    const note =
      typeof def.description === "string" && def.description.trim().length > 0
        ? def.description.trim()
        : null;

    const rawRewardRecipient =
      typeof def[VENDOR_REWARD_RECIPIENT] === "string"
        ? normalizePrincipalSubject(def[VENDOR_REWARD_RECIPIENT])
        : null;
    const rawRewardAmount =
      typeof def[VENDOR_REWARD_AMOUNT] === "number" &&
      Number.isSafeInteger(def[VENDOR_REWARD_AMOUNT])
        ? def[VENDOR_REWARD_AMOUNT]
        : null;

    const completedDates = completionsByAlias.get(entry.alias) ?? new Set<string>();
    const detail = entry.detail;

    // Reconcile native Plurnk `done` / `open` transitions (e.g. settled directly by the agent via `plurnk.schedule`).
    if (detail?.status === "done" && typeof detail.doneAt === "string") {
      try {
        const doneDate = formatCalendarDate(detail.doneAt, this.#timeZone);
        if (doneDate <= occursOn && !completedDates.has(doneDate)) {
          await this.#db.recordTaskCompletion.run({
            taskAlias: entry.alias,
            occursOn: doneDate,
            completedBySubject: assigner.subject,
          });
          completedDates.add(doneDate);
          completionsByAlias.set(entry.alias, completedDates);
        }
      } catch {
        // Ignore unparseable external timestamp.
      }
    } else if (
      detail &&
      detail.status !== "done" &&
      detail.occurrence !== null &&
      completedDates.has(occursOn)
    ) {
      await this.#db.uncompleteTaskAtomic.run({
        taskAlias: entry.alias,
        occursOn,
        carryForward: decoded.rrule === null || decoded.sticky ? 1 : 0,
      });
      completedDates.delete(occursOn);
    }

    const createdAtOrder =
      typeof def[VENDOR_CREATED_AT] === "string" ? def[VENDOR_CREATED_AT] : `9999-${entry.alias}`;

    return {
      alias: entry.alias,
      emoji,
      title: rawTitle,
      note,
      assigner,
      assignee,
      startsOn: decoded.startsOn,
      rrule: decoded.rrule,
      sticky: decoded.rrule === null || decoded.sticky,
      parsedRule: decoded.parsed,
      rewardRecipientSubject:
        rawRewardRecipient && rawRewardAmount !== null ? rawRewardRecipient : null,
      rewardAmount: rawRewardRecipient && rawRewardAmount !== null ? rawRewardAmount : null,
      playContent,
      plurnkStatus: detail?.status ?? "open",
      plurnkOccurrence: detail?.occurrence ?? null,
      createdAtOrder,
    };
  }

  async #validateRewardFields({
    rewardRecipientSubject,
    rewardAmount,
    recurrence,
    startsOn,
    excludingAlias,
    skipCapCheck = false,
  }: {
    rewardRecipientSubject: string | null;
    rewardAmount: number | null;
    recurrence: RecurrenceInput;
    startsOn: string;
    excludingAlias: string | null;
    skipCapCheck?: boolean;
  }): Promise<{
    rewardRecipientSubject: string | null;
    rewardAmount: number | null;
    rewardCap: number | null;
  }> {
    if (rewardRecipientSubject === null && rewardAmount === null) {
      return { rewardRecipientSubject: null, rewardAmount: null, rewardCap: null };
    }
    if (rewardRecipientSubject === null || rewardAmount === null) {
      throw new InputError("rewardRecipient and rewardAmount must be provided together.");
    }
    const recipient = await this.#assertAssignableMember(rewardRecipientSubject);
    const { unit, dailyCap, tomorrowCap } = this.#rewards;
    if (
      !Number.isSafeInteger(rewardAmount) ||
      rewardAmount < 1 ||
      dailyCap < 1 ||
      rewardAmount > dailyCap
    ) {
      throw new InputError(
        `rewardAmount must be an integer between 1 and ${Math.max(1, dailyCap)}.`,
      );
    }
    if (recurrence.repeat !== "once") {
      throw new InputError("Reward payouts must use repeat 'once' (persistent until settled).");
    }
    if (skipCapCheck) {
      return {
        rewardRecipientSubject: recipient.subject,
        rewardAmount,
        rewardCap: null,
      };
    }

    const todayDate = this.todayDate;
    const tomorrowDate = Recurrence.addDays(todayDate, 1);
    if (startsOn > tomorrowDate) {
      throw new InputError(
        `Pre-banking is capped to tomorrow (${tomorrowDate}, up to ${tomorrowCap} ${unit}); payouts cannot be scheduled for ${startsOn}.`,
      );
    }

    await this.#reconcileScheduleCompletions(todayDate);
    const rows = await this.#db.listRewardPayouts.all<RewardPayoutRow>({
      recipientSubject: recipient.subject,
      occursOn: todayDate,
    });
    const otherRows = rows.filter((row) => row.task_alias !== excludingAlias);
    const sameDayTotal = otherRows
      .filter((row) => row.starts_on === startsOn)
      .reduce((sum, row) => sum + row.amount, 0);

    if (startsOn === todayDate) {
      if (sameDayTotal + rewardAmount > dailyCap) {
        throw new InputError(
          `${recipient.displayName} already has ${sameDayTotal}/${dailyCap} ${unit} on ${todayDate}; adding ${rewardAmount} ${unit} exceeds the daily ${dailyCap} ${unit} cap.`,
        );
      }
      return {
        rewardRecipientSubject: recipient.subject,
        rewardAmount,
        rewardCap: dailyCap,
      };
    }

    const furtherAheadTotal = otherRows
      .filter((row) => row.starts_on > tomorrowDate)
      .reduce((sum, row) => sum + row.amount, 0);
    if (furtherAheadTotal > 0 || sameDayTotal + rewardAmount > tomorrowCap) {
      throw new InputError(
        `${recipient.displayName}'s tomorrow pre-bank cap (${tomorrowCap} ${unit} on ${tomorrowDate}) cannot fit ${rewardAmount} ${unit} (already pre-banked: ${sameDayTotal} on ${tomorrowDate}${furtherAheadTotal > 0 ? ` plus ${furtherAheadTotal} further ahead` : ""}).`,
      );
    }
    return {
      rewardRecipientSubject: recipient.subject,
      rewardAmount,
      rewardCap: tomorrowCap,
    };
  }

  async #assertAssignableMember(subjectOrUri: string): Promise<Member> {
    const raw = subjectOrUri.trim();
    if (
      raw === this.#agentProfile.subject ||
      raw.startsWith("agent:") ||
      raw.startsWith("session://")
    ) {
      throw new InputError(
        `Tasks must be assigned to an active human member, not ${this.#agentProfile.displayName}.`,
      );
    }
    let assignee: Member;
    try {
      assignee = await this.member(raw);
    } catch (error) {
      if (error instanceof NotFoundError) {
        throw new InputError("The assignee must be an active member.");
      }
      throw error;
    }
    return assignee;
  }
}
