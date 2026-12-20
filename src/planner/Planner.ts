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
  id: number;
  subject: string;
  username: string;
  displayName: string;
  avatarUrl: string | null;
}

export interface ItemInput {
  title: string;
  emoji: string;
  note?: string | null;
  assigneeId: number;
  startsOn: string;
  recurrence: RecurrenceInput;
  sticky?: boolean;
  content?: string | null;
  rewardRecipientId?: number | null;
  rewardAmount?: number | null;
}

export interface TaskInput {
  title: string;
  assigneeId: number;
  emoji?: string;
  note?: string | null;
  startsOn?: string;
  recurrence?: Partial<RecurrenceInput> & { repeat?: Repeat };
  sticky?: boolean;
  content?: string | null;
  rewardRecipientId?: number | null;
  rewardAmount?: number | null;
}

export interface TaskUpdateInput {
  title?: string;
  assigneeId?: number;
  emoji?: string;
  note?: string | null;
  startsOn?: string;
  recurrence?: Partial<RecurrenceInput> & { repeat?: Repeat };
  sticky?: boolean;
  content?: string | null;
  rewardRecipientId?: number | null;
  rewardAmount?: number | null;
}

export interface TaskFilter {
  memberId?: number;
  assigneeId?: number;
  assignerId?: number;
  status?: ItemStatus;
  occursToday?: boolean;
}

export type TaskActor = { admin: true; assignerId?: number } | { admin?: false; memberId: number };

export interface Item {
  id: number;
  emoji: string;
  title: string;
  note: string | null;
  assignerId: number;
  assigneeId: number;
  startsOn: string;
  rrule: string | null;
  sticky: boolean;
  rewardRecipientId: number | null;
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
  itemId: number;
  emoji: string;
  title: string;
  note: string | null;
  startsOn: string;
  amount: number;
  recipientId: number;
  recipientUsername: string;
  recipientDisplayName: string;
  payerId: number;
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
  recipientId: number;
  payerId: number;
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

interface MemberRow {
  id: number;
  roblox_subject: string;
  username: string;
  display_name: string;
  avatar_url: string | null;
  active: number;
}

interface ItemRow {
  id: number;
  emoji: string;
  title: string;
  note: string | null;
  assigner_id: number;
  assignee_id: number;
  starts_on: string;
  rrule: string | null;
  sticky: number;
  reward_recipient_id: number | null;
  reward_amount: number | null;
}

interface VisibleItemRow extends ItemRow {
  play_content: string | null;
  assignee_roblox_subject: string;
  assignee_username: string;
  assignee_display_name: string;
  assignee_avatar_url: string | null;
  assigner_roblox_subject: string;
  assigner_username: string;
  assigner_display_name: string;
  assigner_avatar_url: string | null;
  latest_submission_on: string | null;
  completion_item_id: number | null;
}

interface PlayAttemptRow {
  id: number;
  item_id: number;
  occurs_on: string;
  card_index: number;
  submission: string;
  correct: number;
  created_at: string;
}

interface PlayCardStateRow {
  item_id: number;
  occurs_on: string;
  card_index: number;
  first_viewed_at: string | null;
  coach_feedback: string | null;
}

interface RewardPayoutRow {
  id: number;
  emoji: string;
  title: string;
  note: string | null;
  starts_on: string;
  reward_recipient_id: number;
  reward_amount: number;
  recipient_username: string;
  recipient_display_name: string;
  payer_id: number;
  payer_username: string;
  payer_display_name: string;
  last_completed_on: string | null;
}

const STATUS_ORDER: Record<ItemStatus, number> = {
  "assigned-incomplete": 0,
  "assigned-submitted": 1,
  "assigner-submitted": 2,
  "assigner-incomplete": 3,
  "assigned-verified": 4,
  "assigner-verified": 5,
  "assigner-inactive": 6,
};

function compareTasks(left: Task, right: Task, perspectiveMemberId?: number): number {
  const byStatus = STATUS_ORDER[left.status] - STATUS_ORDER[right.status];
  if (byStatus !== 0) return byStatus;

  if (perspectiveMemberId !== undefined) {
    const leftSelf = left.assigneeId === perspectiveMemberId ? 0 : 1;
    const rightSelf = right.assigneeId === perspectiveMemberId ? 0 : 1;
    if (leftSelf !== rightSelf) return leftSelf - rightSelf;
  }

  if (left.assigneeId !== right.assigneeId) {
    const byDisplayName = left.assignee.displayName.localeCompare(
      right.assignee.displayName,
      "en",
      { sensitivity: "base" },
    );
    if (byDisplayName !== 0) return byDisplayName;
    return left.assigneeId - right.assigneeId;
  }

  return 0;
}

function memberFromRow(row: MemberRow): Member {
  return {
    id: row.id,
    subject: row.roblox_subject,
    username: row.username,
    displayName: row.display_name,
    avatarUrl: row.avatar_url,
  };
}

function itemFromRow(row: ItemRow): Item {
  return {
    id: row.id,
    emoji: row.emoji,
    title: row.title,
    note: row.note ?? null,
    assignerId: row.assigner_id,
    assigneeId: row.assignee_id,
    startsOn: row.starts_on,
    rrule: row.rrule,
    sticky: row.rrule === null || row.sticky === 1,
    rewardRecipientId: row.reward_recipient_id ?? null,
    rewardAmount: row.reward_amount ?? null,
  };
}

function validateProfile(profile: IdentityProfile): IdentityProfile {
  const subject = profile.subject.trim();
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
  row: VisibleItemRow,
  memberId: number,
  occursToday: boolean,
  verified: boolean,
  submitted: boolean,
): ItemStatus | null {
  if (occursToday && row.assignee_id === memberId) {
    if (verified) return "assigned-verified";
    if (submitted) return "assigned-submitted";
    return "assigned-incomplete";
  }
  if (occursToday && row.assigner_id === memberId) {
    if (verified) return "assigner-verified";
    if (submitted) return "assigner-submitted";
    return "assigner-incomplete";
  }
  return row.assigner_id === memberId ? "assigner-inactive" : null;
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

function shiftCalendarDate(dateString: string, deltaDays: number): string {
  const [year = 1970, month = 1, day = 1] = dateString.split("-").map(Number);
  const utc = new Date(Date.UTC(year, month - 1, day + deltaDays));
  return utc.toISOString().slice(0, 10);
}

function previousCalendarDate(dateString: string): string {
  return shiftCalendarDate(dateString, -1);
}

function rewardPayoutFromRow(row: RewardPayoutRow): RewardPayoutSummary {
  return {
    itemId: row.id,
    emoji: row.emoji,
    title: row.title,
    note: row.note ?? null,
    startsOn: row.starts_on,
    amount: row.reward_amount,
    recipientId: row.reward_recipient_id,
    recipientUsername: row.recipient_username,
    recipientDisplayName: row.recipient_display_name,
    payerId: row.payer_id,
    payerUsername: row.payer_username,
    payerDisplayName: row.payer_display_name,
    settled: row.last_completed_on !== null,
    lastCompletedOn: row.last_completed_on,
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
  row: { starts_on: string; rrule: string | null; sticky: number },
  occursOn: string,
  completedDates: ReadonlySet<string>,
): number {
  if (completedDates.size === 0 || row.starts_on > occursOn) return 0;
  if (row.rrule === null) {
    return latestCompletionSinceStart(row.starts_on, completedDates) !== null ? 1 : 0;
  }
  if (row.sticky === 1) {
    const schedule = { startsOn: row.starts_on, rrule: row.rrule };
    let cycleStart = Recurrence.latestOnOrBefore(schedule, occursOn);
    let windowEnd: string | null = null;
    let streak = 0;
    for (let steps = 0; steps < 730 && cycleStart !== null; steps += 1) {
      if (hasCompletionInWindow(completedDates, cycleStart, windowEnd)) {
        streak += 1;
      } else if (windowEnd !== null) {
        break;
      }
      windowEnd = cycleStart;
      cycleStart = Recurrence.previousBefore(schedule, cycleStart);
    }
    return streak;
  }
  let streak = 0;
  let cursor = occursOn;
  for (let steps = 0; steps < 730 && cursor >= row.starts_on; steps += 1) {
    if (Recurrence.occursOn({ startsOn: row.starts_on, rrule: row.rrule }, cursor)) {
      if (completedDates.has(cursor)) {
        streak += 1;
      } else if (cursor !== occursOn) {
        break;
      }
    }
    cursor = previousCalendarDate(cursor);
  }
  return streak;
}

function visibleItemFromRow(
  row: VisibleItemRow,
  occursOn: string,
  perspective: { memberId?: number; admin?: boolean },
  attemptRows: PlayAttemptRow[] = [],
  completedDates: ReadonlySet<string> = new Set(),
  cardStateRows: PlayCardStateRow[] = [],
): VisibleItem | null {
  const lastCompletedOn = latestCompletionSinceStart(row.starts_on, completedDates);
  const sticky = row.rrule === null || row.sticky === 1;
  const cycleStart =
    row.rrule === null
      ? row.starts_on <= occursOn
        ? row.starts_on
        : null
      : sticky
        ? Recurrence.latestOnOrBefore({ startsOn: row.starts_on, rrule: row.rrule }, occursOn)
        : Recurrence.occursOn({ startsOn: row.starts_on, rrule: row.rrule }, occursOn)
          ? occursOn
          : null;
  const occursToday =
    cycleStart !== null && !hasCompletionInWindow(completedDates, cycleStart, occursOn);
  const verifiedToday = row.completion_item_id !== null;
  const submittedToday =
    !verifiedToday &&
    row.assignee_id !== row.assigner_id &&
    cycleStart !== null &&
    row.latest_submission_on !== null &&
    row.latest_submission_on >= cycleStart;
  const referenceMemberId = perspective.memberId ?? row.assignee_id;
  const status =
    perspective.memberId !== undefined
      ? itemStatus(row, perspective.memberId, occursToday, verifiedToday, submittedToday)
      : occursToday
        ? verifiedToday
          ? "assigned-verified"
          : submittedToday
            ? "assigned-submitted"
            : "assigned-incomplete"
        : "assigner-inactive";
  if (!status) return null;
  const isAuthorizedAssigner = Boolean(perspective.admin) || row.assigner_id === referenceMemberId;
  const isAssigneeOnly = !isAuthorizedAssigner && row.assignee_id === referenceMemberId;
  const content = row.play_content ?? null;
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
        itemId: row.id,
        title: row.title,
        content,
        attempts,
        cardStates,
      })
    : null;
  const hasPlay = play !== null;
  const isAssignee =
    perspective.memberId !== undefined ? row.assignee_id === perspective.memberId : true;
  const canPlay = occursToday && hasPlay && isAssignee;
  const currentStreak = calculateCurrentStreak(row, occursOn, completedDates);
  return {
    ...itemFromRow(row),
    content,
    hasPlay,
    canPlay,
    playUrl: hasPlay ? `/play/${row.id}` : null,
    play,
    recurrence: Recurrence.toInput({ startsOn: row.starts_on, rrule: row.rrule }),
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
    assignee: {
      id: row.assignee_id,
      subject: row.assignee_roblox_subject,
      username: row.assignee_username,
      displayName: row.assignee_display_name,
      avatarUrl: row.assignee_avatar_url,
    },
    assigner: {
      id: row.assigner_id,
      subject: row.assigner_roblox_subject,
      username: row.assigner_username,
      displayName: row.assigner_display_name,
      avatarUrl: row.assigner_avatar_url,
    },
  };
}

export default class Planner {
  readonly #agentProfile: Readonly<IdentityProfile>;
  readonly #clock: () => Date;
  readonly #db: SqlRite;
  readonly #randomEmoji: () => string;
  readonly #rewards: Readonly<RewardConfiguration>;
  readonly #timeZone: string;
  #rosterSubjects: ReadonlySet<string> | null = null;

  constructor({
    db,
    agentProfile = DEFAULT_AGENT_PROFILE,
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
    agentProfile?: IdentityProfile;
    clock?: () => Date;
    randomEmoji?: () => string;
    rewards?: RewardConfiguration;
    timeZone?: string;
  }) {
    this.#db = db;
    this.#agentProfile = Object.freeze({ ...agentProfile });
    this.#clock = clock;
    this.#randomEmoji = randomEmoji;
    this.#rewards = Object.freeze({ ...rewards });
    this.#timeZone = timeZone;
  }

  get agentProfile(): Readonly<IdentityProfile> {
    return this.#agentProfile;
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

  async enrollMember(rawProfile: IdentityProfile): Promise<Member> {
    const profile = validateProfile(rawProfile);
    const row = await this.#db.upsertMember.get<MemberRow>({
      robloxSubject: profile.subject,
      username: profile.username,
      displayName: profile.displayName,
      avatarUrl: profile.avatarUrl,
    });
    if (!row) throw new Error("Member enrollment did not return a member.");
    return memberFromRow(row);
  }

  async agent(): Promise<Member> {
    return this.enrollMember(this.#agentProfile);
  }

  setRosterSubjects(subjects: ReadonlySet<string>): void {
    this.#rosterSubjects = new Set(subjects);
  }

  async synchronizeRoster(subjects: ReadonlySet<string>): Promise<void> {
    if (subjects.size === 0) throw new InputError("The member roster cannot be empty.");
    this.setRosterSubjects(subjects);
    await this.#db.synchronizeMemberRoster.run({
      roster: [...subjects, this.#agentProfile.subject],
    });
  }

  async member(memberId: number): Promise<Member> {
    const row = await this.#db.getMemberById.get<MemberRow>({ memberId });
    if (!row) throw new NotFoundError("The member was not found.");
    return memberFromRow(row);
  }

  async memberBySubject(subject: string): Promise<Member | null> {
    const row = await this.#db.getMemberBySubject.get<MemberRow>({ robloxSubject: subject });
    return row ? memberFromRow(row) : null;
  }

  async members(): Promise<Member[]> {
    const rows = await this.#db.listActiveMembers.all<MemberRow>();
    return rows.map(memberFromRow).filter(({ subject }) => !subject.startsWith("agent:"));
  }

  async assignableMembers(): Promise<Member[]> {
    const all = await this.members();
    return all.filter(({ subject }) => this.#isAssignableSubject(subject));
  }

  async getRewardLedger(recipientId?: number): Promise<RewardLedgerSnapshot> {
    const todayDate = this.todayDate;
    const tomorrowDate = shiftCalendarDate(todayDate, 1);
    const recentCutoff = shiftCalendarDate(todayDate, -14);
    if (recipientId !== undefined) {
      await this.#assertAssignableMember(recipientId);
    }
    const [members, rows] = await Promise.all([
      recipientId !== undefined
        ? this.member(recipientId).then((m) => [m])
        : this.assignableMembers(),
      this.#db.listRewardPayoutItems.all<RewardPayoutRow>({
        recipientId: recipientId ?? null,
        occursOn: todayDate,
      }),
    ]);

    const payoutsByRecipient = new Map<number, RewardPayoutSummary[]>();
    for (const row of rows) {
      const list = payoutsByRecipient.get(row.reward_recipient_id) ?? [];
      list.push(rewardPayoutFromRow(row));
      payoutsByRecipient.set(row.reward_recipient_id, list);
    }

    const recipients: RecipientRewardLedger[] = [];
    for (const candidate of members) {
      const allPayouts = payoutsByRecipient.get(candidate.id) ?? [];
      if (recipientId === undefined && allPayouts.length === 0) {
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
    const recipient = await this.#assertAssignableMember(input.recipientId);
    const payer = await this.#assertAssignableMember(input.payerId);
    const { unit, dailyCap, tomorrowCap } = this.#rewards;
    if (
      !Number.isSafeInteger(input.amount) ||
      input.amount < 1 ||
      dailyCap < 1 ||
      input.amount > dailyCap
    ) {
      throw new InputError(`amount must be an integer between 1 and ${Math.max(1, dailyCap)}.`);
    }

    const snapshot = await this.getRewardLedger(recipient.id);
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

    const task = await this.createTask(
      {
        title: fullTitle.slice(0, 120),
        assigneeId: payer.id,
        emoji: input.emoji ?? "💰",
        note: input.note ?? null,
        startsOn: scheduledOn,
        recurrence: { repeat: "once" },
        rewardRecipientId: recipient.id,
        rewardAmount: input.amount,
      },
      { admin: true, assignerId: payer.id },
    );

    const updatedSnapshot = await this.getRewardLedger(recipient.id);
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
    actor: { admin?: boolean; memberId?: number } = { admin: true },
  ): Promise<Task[]> {
    const occursOn = this.todayDate;
    const perspectiveMemberId = filter.memberId ?? actor.memberId;
    if (perspectiveMemberId !== undefined) {
      await this.member(perspectiveMemberId);
    }
    const rows =
      perspectiveMemberId !== undefined && !actor.admin
        ? await this.#db.listVisibleCandidates.all<VisibleItemRow>({
            memberId: perspectiveMemberId,
            occursOn,
          })
        : await this.#db.listAllActiveCandidates.all<VisibleItemRow>({ occursOn });
    const [attemptRows, completionRows, cardStateRows] = await Promise.all([
      this.#db.listPlayAttemptsForOccurrence.all<PlayAttemptRow>({ occursOn }),
      this.#db.listCompletionDatesUpTo.all<{ item_id: number; occurs_on: string }>({ occursOn }),
      this.#db.listPlayCardStatesForOccurrence.all<PlayCardStateRow>({ occursOn }),
    ]);
    const attemptsByItem = new Map<number, PlayAttemptRow[]>();
    for (const attemptRow of attemptRows) {
      const list = attemptsByItem.get(attemptRow.item_id) ?? [];
      list.push(attemptRow);
      attemptsByItem.set(attemptRow.item_id, list);
    }
    const completionsByItem = new Map<number, Set<string>>();
    for (const completionRow of completionRows) {
      const dates = completionsByItem.get(completionRow.item_id) ?? new Set<string>();
      dates.add(completionRow.occurs_on);
      completionsByItem.set(completionRow.item_id, dates);
    }
    const cardStatesByItem = new Map<number, PlayCardStateRow[]>();
    for (const stateRow of cardStateRows) {
      const list = cardStatesByItem.get(stateRow.item_id) ?? [];
      list.push(stateRow);
      cardStatesByItem.set(stateRow.item_id, list);
    }
    const tasks: Task[] = [];
    for (const row of rows) {
      if (
        perspectiveMemberId !== undefined &&
        row.assignee_id !== perspectiveMemberId &&
        row.assigner_id !== perspectiveMemberId
      ) {
        continue;
      }
      if (filter.assigneeId !== undefined && row.assignee_id !== filter.assigneeId) continue;
      if (filter.assignerId !== undefined && row.assigner_id !== filter.assignerId) continue;
      const task = visibleItemFromRow(
        row,
        occursOn,
        {
          memberId: perspectiveMemberId,
          admin: actor.admin,
        },
        attemptsByItem.get(row.id) ?? [],
        completionsByItem.get(row.id) ?? new Set(),
        cardStatesByItem.get(row.id) ?? [],
      );
      if (!task) continue;
      if (
        !task.occursToday &&
        task.rrule !== null &&
        !Recurrence.hasOnOrAfter({ startsOn: task.startsOn, rrule: task.rrule }, occursOn)
      ) {
        continue;
      }
      if (filter.status !== undefined && task.status !== filter.status) continue;
      if (filter.occursToday !== undefined && task.occursToday !== filter.occursToday) continue;
      tasks.push(task);
    }
    return tasks.sort((left, right) => compareTasks(left, right, perspectiveMemberId));
  }

  async today(memberId: number): Promise<VisibleItem[]> {
    return this.listTasks({ memberId }, { memberId });
  }

  async getTask(itemId: number, actor: TaskActor = { admin: true }): Promise<Task> {
    const occursOn = this.todayDate;
    const row = await this.#db.getVisibleCandidate.get<VisibleItemRow>({ itemId, occursOn });
    if (!row) throw new NotFoundError("The task was not found.");
    if (!actor.admin && row.assigner_id !== actor.memberId) {
      throw new AuthorizationError();
    }
    const [attemptRows, completionRows, cardStateRows] = await Promise.all([
      this.#db.listItemPlayAttempts.all<PlayAttemptRow>({ itemId, occursOn }),
      this.#db.listItemCompletionDates.all<{ occurs_on: string }>({ itemId, occursOn }),
      this.#db.listItemPlayCardStates.all<PlayCardStateRow>({ itemId, occursOn }),
    ]);
    const task = visibleItemFromRow(
      row,
      occursOn,
      {
        memberId: actor.admin ? undefined : actor.memberId,
        admin: Boolean(actor.admin),
      },
      attemptRows,
      new Set(completionRows.map((entry) => entry.occurs_on)),
      cardStateRows,
    );
    if (!task) throw new NotFoundError("The task was not found.");
    return task;
  }

  async getTaskForMember(memberId: number, itemId: number): Promise<Task> {
    await this.member(memberId);
    const occursOn = this.todayDate;
    const row = await this.#db.getVisibleCandidate.get<VisibleItemRow>({ itemId, occursOn });
    if (!row) throw new NotFoundError("The task was not found.");
    if (row.assignee_id !== memberId && row.assigner_id !== memberId) {
      throw new AuthorizationError();
    }
    const [attemptRows, completionRows, cardStateRows] = await Promise.all([
      this.#db.listItemPlayAttempts.all<PlayAttemptRow>({ itemId, occursOn }),
      this.#db.listItemCompletionDates.all<{ occurs_on: string }>({ itemId, occursOn }),
      this.#db.listItemPlayCardStates.all<PlayCardStateRow>({ itemId, occursOn }),
    ]);
    const task = visibleItemFromRow(
      row,
      occursOn,
      { memberId },
      attemptRows,
      new Set(completionRows.map((entry) => entry.occurs_on)),
      cardStateRows,
    );
    if (!task) throw new NotFoundError("The task was not found.");
    return task;
  }

  async getPlayTask(memberId: number, itemId: number): Promise<Task> {
    const task = await this.getTaskForMember(memberId, itemId);
    if (!task.hasPlay) {
      throw new NotFoundError("This task does not have a Play activity.");
    }
    return task;
  }

  async recordPlayCardView(memberId: number, itemId: number): Promise<void> {
    const task = await this.getPlayTask(memberId, itemId);
    if (!task.canPlay || !task.play?.activeCard) return;
    const occursOn = this.todayDate;
    const stateOccursOn = task.rrule === null ? task.startsOn : occursOn;
    await this.#db.recordItemPlayCardView.run({
      itemId,
      occursOn: stateOccursOn,
      cardIndex: task.play.activeCard.index,
    });
  }

  async submitPlayAttempt(memberId: number, itemId: number, rawSubmission: unknown): Promise<Task> {
    const task = await this.getPlayTask(memberId, itemId);
    if (task.assigneeId !== memberId) {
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

    await this.#db.recordPlayAttemptAtomic.run({
      itemId,
      attemptOccursOn,
      completionOccursOn: occursOn,
      cardIndex,
      submission: evaluation.submission,
      correct: evaluation.correct ? 1 : 0,
      sticky: task.sticky ? 1 : 0,
      autoComplete: autoComplete ? 1 : 0,
    });
    return this.getPlayTask(memberId, itemId);
  }

  async reopenPlayCard(
    itemId: number,
    input: ReopenPlayCardInput,
    actor: TaskActor = { admin: true },
  ): Promise<Task> {
    const task = await this.getTask(itemId, actor);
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

    await this.#db.reopenPlayCardAtomic.run({
      itemId,
      occursOn,
      stateOccursOn,
      cardIndex: resolvedIndex,
      coachFeedback: feedback,
      sticky: task.sticky ? 1 : 0,
      isAdmin: actor.admin ? 1 : 0,
      actorMemberId: actor.admin ? null : actor.memberId,
    });

    return this.getTask(itemId, actor);
  }

  async resetPlay(memberId: number, itemId: number): Promise<Task> {
    const task = await this.getPlayTask(memberId, itemId);
    if (task.assigneeId !== memberId) {
      throw new AuthorizationError("Only the assignee can reset this activity.");
    }
    if (!task.occursToday) {
      throw new InputError("This item does not occur today.");
    }
    await this.#db.resetPlayAtomic.run({
      itemId,
      occursOn: this.todayDate,
      sticky: task.sticky ? 1 : 0,
    });
    return this.getPlayTask(memberId, itemId);
  }

  async createTask(input: TaskInput, actor: TaskActor = { admin: true }): Promise<Task> {
    const assignerId = actor.admin ? (actor.assignerId ?? (await this.agent()).id) : actor.memberId;
    await this.member(assignerId);
    await this.#assertAssignableMember(input.assigneeId);
    const startsOn = Recurrence.assertDate(input.startsOn ?? this.todayDate);
    if (startsOn < this.todayDate) {
      throw new InputError("A new item cannot start before today.");
    }
    const content = validatePlayContent(input.content);
    const recurrence = normalizeRecurrence(input.recurrence);
    const sticky = resolveSticky(recurrence, input.sticky, false);
    const { rewardRecipientId, rewardAmount, rewardCap } = await this.#validateRewardFields({
      rewardRecipientId: input.rewardRecipientId ?? null,
      rewardAmount: input.rewardAmount ?? null,
      recurrence,
      startsOn,
      excludingItemId: null,
    });
    let created: { id: number } | undefined;
    try {
      created = await this.#db.createItemAtomic.get<{ id: number }>({
        emoji: validateEmoji(input.emoji || this.#randomEmoji()),
        title: validateTitle(input.title),
        note: validateNote(input.note),
        assignerId,
        assigneeId: input.assigneeId,
        startsOn,
        rrule: Recurrence.build(recurrence, startsOn),
        sticky: sticky ? 1 : 0,
        rewardRecipientId,
        rewardAmount,
        rewardCap,
        playContent: content ?? null,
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
    if (!created?.id) throw new Error("Item creation did not return an item ID.");
    return this.getTask(created.id, actor);
  }

  async createItem(assignerId: number, input: ItemInput): Promise<Task> {
    return this.createTask(input, { memberId: assignerId });
  }

  async itemForAssigner(assignerId: number, itemId: number): Promise<Task> {
    return this.getTask(itemId, { memberId: assignerId });
  }

  async updateTask(
    itemId: number,
    patch: TaskUpdateInput,
    actor: TaskActor = { admin: true },
  ): Promise<Task> {
    const existing = await this.getTask(itemId, actor);
    const assigneeId = patch.assigneeId ?? existing.assigneeId;
    await this.#assertAssignableMember(assigneeId);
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
    const nextRewardRecipientId =
      patch.rewardRecipientId !== undefined ? patch.rewardRecipientId : existing.rewardRecipientId;
    const nextRewardAmount =
      patch.rewardAmount !== undefined ? patch.rewardAmount : existing.rewardAmount;
    const skipCapCheck =
      nextRewardRecipientId === existing.rewardRecipientId &&
      nextRewardAmount === existing.rewardAmount &&
      startsOn === existing.startsOn;
    const { rewardRecipientId, rewardAmount, rewardCap } = await this.#validateRewardFields({
      rewardRecipientId: nextRewardRecipientId ?? null,
      rewardAmount: nextRewardAmount ?? null,
      recurrence,
      startsOn,
      excludingItemId: itemId,
      skipCapCheck,
    });
    const clearScheduleHistory =
      assigneeId !== existing.assigneeId ||
      (rrule === null) !== (existing.rrule === null) ||
      sticky !== existing.sticky;
    const updatePlayContent = patch.content !== undefined;
    const playContent = updatePlayContent ? (validatePlayContent(patch.content) ?? null) : null;

    try {
      await this.#db.updateItemAtomic.run({
        itemId,
        assignerId: actor.admin ? null : actor.memberId,
        isAdmin: actor.admin ? 1 : 0,
        emoji,
        title,
        note,
        assigneeId,
        startsOn,
        rrule,
        sticky: sticky ? 1 : 0,
        rewardRecipientId,
        rewardAmount,
        rewardCap,
        updatePlayContent: updatePlayContent ? 1 : 0,
        playContent,
        clearScheduleHistory: clearScheduleHistory ? 1 : 0,
      });
    } catch (error) {
      if (error instanceof Error && error.message.includes("ITEM_NOT_MUTABLE")) {
        throw new AuthorizationError();
      }
      if (error instanceof Error && error.message.includes("REWARD_CAP_EXCEEDED")) {
        throw new InputError(
          `Reward exceeds the configured ${this.#rewards.unit} cap for ${startsOn}.`,
          { cause: error },
        );
      }
      throw error;
    }

    return this.getTask(itemId, actor);
  }

  async updateItem(assignerId: number, itemId: number, input: ItemInput): Promise<Task> {
    return this.updateTask(itemId, input, { memberId: assignerId });
  }

  async deleteTask(itemId: number, actor: TaskActor = { admin: true }): Promise<void> {
    await this.getTask(itemId, actor);
    const result = actor.admin
      ? await this.#db.deleteItemAdmin.run({ itemId })
      : await this.#db.deleteItem.run({ itemId, assignerId: actor.memberId });
    if (result.changes !== 1) throw new AuthorizationError();
  }

  async deleteItem(assignerId: number, itemId: number): Promise<void> {
    await this.deleteTask(itemId, { memberId: assignerId });
  }

  async submitToday(assigneeId: number, itemId: number): Promise<Task> {
    const task = await this.getTaskForMember(assigneeId, itemId);
    if (task.assigneeId !== assigneeId || task.assignerId === assigneeId) {
      throw new AuthorizationError();
    }
    if (!task.occursToday) {
      throw new InputError("This item does not occur today.");
    }
    if (task.hasPlay) {
      throw new InputError("Complete the Play activity to submit this item.");
    }
    const occursOn = task.rrule === null ? task.startsOn : this.todayDate;
    if (!task.verifiedToday) {
      await this.#db.submitItemOccurrence.get({
        itemId,
        occursOn,
        submittedBy: assigneeId,
      });
    }
    return this.getTaskForMember(assigneeId, itemId);
  }

  async unsubmitToday(assigneeId: number, itemId: number): Promise<Task> {
    const task = await this.getTaskForMember(assigneeId, itemId);
    if (task.assigneeId !== assigneeId || task.assignerId === assigneeId || task.verifiedToday) {
      throw new AuthorizationError();
    }
    if (!task.occursToday) {
      throw new InputError("This item does not occur today.");
    }
    if (task.sticky) {
      await this.#db.unsubmitItemForAssignee.run({
        itemId,
        submittedBy: assigneeId,
      });
    } else {
      await this.#db.unsubmitItemOccurrence.run({
        itemId,
        occursOn: this.todayDate,
        submittedBy: assigneeId,
      });
    }
    return this.getTaskForMember(assigneeId, itemId);
  }

  async unsubmitTask(itemId: number, actor: TaskActor = { admin: true }): Promise<Task> {
    const task = await this.getTask(itemId, actor);
    if (!task.occursToday) {
      throw new InputError("This item does not occur today.");
    }
    if (task.sticky) {
      await this.#db.clearItemSubmissionsForItem.run({ itemId });
    } else {
      await this.#db.clearItemSubmission.run({ itemId, occursOn: this.todayDate });
    }
    return this.getTask(itemId, actor);
  }

  async completeTask(itemId: number, actor: TaskActor = { admin: true }): Promise<Task> {
    const task = await this.getTask(itemId, actor);
    if (!task.occursToday) {
      throw new InputError("This item does not occur today.");
    }
    await this.#db.completeItemAtomic.run({
      itemId,
      occursOn: this.todayDate,
      sticky: task.sticky ? 1 : 0,
      isAdmin: actor.admin ? 1 : 0,
      actorMemberId: actor.admin ? null : actor.memberId,
    });
    return this.getTask(itemId, actor);
  }

  async completeToday(assignerId: number, itemId: number): Promise<void> {
    await this.completeTask(itemId, { memberId: assignerId });
  }

  async uncompleteTask(itemId: number, actor: TaskActor = { admin: true }): Promise<Task> {
    const task = await this.getTask(itemId, actor);
    if (!task.occursToday) {
      throw new InputError("This item does not occur today.");
    }
    await this.#db.uncompleteItemAtomic.run({
      itemId,
      occursOn: this.todayDate,
      sticky: task.sticky ? 1 : 0,
      isAdmin: actor.admin ? 1 : 0,
      actorMemberId: actor.admin ? null : actor.memberId,
    });
    return this.getTask(itemId, actor);
  }

  async uncompleteToday(assignerId: number, itemId: number): Promise<void> {
    await this.uncompleteTask(itemId, { memberId: assignerId });
  }

  async #validateRewardFields({
    rewardRecipientId,
    rewardAmount,
    recurrence,
    startsOn,
    excludingItemId,
    skipCapCheck = false,
  }: {
    rewardRecipientId: number | null;
    rewardAmount: number | null;
    recurrence: RecurrenceInput;
    startsOn: string;
    excludingItemId: number | null;
    skipCapCheck?: boolean;
  }): Promise<{
    rewardRecipientId: number | null;
    rewardAmount: number | null;
    rewardCap: number | null;
  }> {
    if (rewardRecipientId === null && rewardAmount === null) {
      return { rewardRecipientId: null, rewardAmount: null, rewardCap: null };
    }
    if (rewardRecipientId === null || rewardAmount === null) {
      throw new InputError("rewardRecipientId and rewardAmount must be provided together.");
    }
    const recipient = await this.#assertAssignableMember(rewardRecipientId);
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
      return { rewardRecipientId, rewardAmount, rewardCap: null };
    }

    const todayDate = this.todayDate;
    const tomorrowDate = shiftCalendarDate(todayDate, 1);
    if (startsOn > tomorrowDate) {
      throw new InputError(
        `Pre-banking is capped to tomorrow (${tomorrowDate}, up to ${tomorrowCap} ${unit}); payouts cannot be scheduled for ${startsOn}.`,
      );
    }

    const rows = await this.#db.listRewardPayoutItems.all<RewardPayoutRow>({
      recipientId: rewardRecipientId,
      occursOn: todayDate,
    });
    const otherRows = rows.filter((row) => row.id !== excludingItemId);
    const sameDayTotal = otherRows
      .filter((row) => row.starts_on === startsOn)
      .reduce((sum, row) => sum + row.reward_amount, 0);

    if (startsOn === todayDate) {
      if (sameDayTotal + rewardAmount > dailyCap) {
        throw new InputError(
          `${recipient.displayName} already has ${sameDayTotal}/${dailyCap} ${unit} on ${todayDate}; adding ${rewardAmount} ${unit} exceeds the daily ${dailyCap} ${unit} cap.`,
        );
      }
      return { rewardRecipientId, rewardAmount, rewardCap: dailyCap };
    }

    const furtherAheadTotal = otherRows
      .filter((row) => row.starts_on > tomorrowDate)
      .reduce((sum, row) => sum + row.reward_amount, 0);
    if (furtherAheadTotal > 0 || sameDayTotal + rewardAmount > tomorrowCap) {
      throw new InputError(
        `${recipient.displayName}'s tomorrow pre-bank cap (${tomorrowCap} ${unit} on ${tomorrowDate}) cannot fit ${rewardAmount} ${unit} (already pre-banked: ${sameDayTotal} on ${tomorrowDate}${furtherAheadTotal > 0 ? ` plus ${furtherAheadTotal} further ahead` : ""}).`,
      );
    }
    return { rewardRecipientId, rewardAmount, rewardCap: tomorrowCap };
  }

  #isAssignableSubject(subject: string): boolean {
    if (subject.startsWith("agent:")) return false;
    return !this.#rosterSubjects || this.#rosterSubjects.has(subject);
  }

  async #assertAssignableMember(memberId: number): Promise<Member> {
    let assignee: Member;
    try {
      assignee = await this.member(memberId);
    } catch (error) {
      if (error instanceof NotFoundError) {
        throw new InputError("The assignee must be an active member.");
      }
      throw error;
    }
    if (assignee.subject.startsWith("agent:")) {
      throw new InputError(
        `Tasks must be assigned to a human member from list_members.members, not ${this.#agentProfile.displayName}.`,
      );
    }
    if (!this.#isAssignableSubject(assignee.subject)) {
      throw new InputError("The assignee must be an active member.");
    }
    return assignee;
  }
}
