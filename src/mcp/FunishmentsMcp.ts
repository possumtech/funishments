import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { resolve } from "node:path";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import {
  type SkillCatalog,
  type SkillFiles,
  SkillsExtension,
} from "@modelcontextprotocol/server/ext/skills";
import { loadSkills, nodeSkillFiles } from "@modelcontextprotocol/server/ext/skills/node";
import type { RequestHandler } from "express";
import { z } from "zod";
import { DEFAULT_CHAT_MEDIA_DIR, saveChatMedia } from "../chat/chatMedia.ts";
import { AppError, InputError } from "../errors.ts";
import type Planner from "../planner/Planner.ts";
import type { RecurrenceInput, Weekday } from "../recurrence/Recurrence.ts";

export const DEFAULT_MCP_SKILLS_DIR = resolve(import.meta.dirname, "../../skills");

const WEEKDAY_SCHEMA = z.enum(["MO", "TU", "WE", "TH", "FR", "SA", "SU"]);

const ORDINAL_SCHEMA = z.union([
  z.literal(1),
  z.literal(2),
  z.literal(3),
  z.literal(4),
  z.literal(-1),
]);

const RECURRENCE_SCHEMA = z
  .object({
    repeat: z
      .enum(["once", "single-day", "daily", "weekdays", "weekly", "monthly", "yearly"])
      .optional()
      .describe(
        "Recurrence frequency (defaults to 'once'). 'once' (Until done) stays active on Today until verified and ages off the day after completion; 'single-day' (That day only, stored as FREQ=DAILY;COUNT=1) occurs only on startsOn, expires at midnight without carryover, and ages off the next day; repeating schedules expire daily unless `sticky: true` is set.",
      ),
    interval: z
      .number()
      .int()
      .min(1)
      .max(366)
      .optional()
      .describe("Recurrence interval between 1 and 366 (defaults to 1)."),
    weekdays: z
      .array(WEEKDAY_SCHEMA)
      .optional()
      .describe("Weekdays for weekly recurrence (e.g. ['MO', 'WE', 'FR'])."),
    monthlyMode: z
      .enum(["monthday", "weekday"])
      .optional()
      .describe("Monthly recurrence mode: 'monthday' (day of month) or 'weekday' (nth weekday)."),
    monthday: z
      .number()
      .int()
      .min(1)
      .max(31)
      .optional()
      .describe("Day of the month (1-31) when monthlyMode is 'monthday'."),
    ordinal: ORDINAL_SCHEMA.optional().describe(
      "Ordinal week of the month (1, 2, 3, 4, or -1 for last) when monthlyMode is 'weekday'.",
    ),
    monthlyWeekday: WEEKDAY_SCHEMA.optional().describe("Weekday when monthlyMode is 'weekday'."),
    yearlyMode: z
      .enum(["date", "weekday"])
      .optional()
      .describe(
        "Yearly recurrence mode: 'date' (same month/day as startsOn) or 'weekday' (nth weekday of a month).",
      ),
    yearlyMonth: z
      .number()
      .int()
      .min(1)
      .max(12)
      .optional()
      .describe("Calendar month (1-12) when yearlyMode is 'weekday'."),
    yearlyOrdinal: ORDINAL_SCHEMA.optional().describe(
      "Ordinal week of the month (1, 2, 3, 4, or -1 for last) when yearlyMode is 'weekday'.",
    ),
    yearlyWeekday: WEEKDAY_SCHEMA.optional().describe("Weekday when yearlyMode is 'weekday'."),
    endMode: z
      .enum(["never", "until", "count"])
      .optional()
      .describe(
        "Optional series bound: 'never' (default), 'until' (end date), or 'count' (max occurrences).",
      ),
    until: z
      .string()
      .optional()
      .describe("Inclusive end date in YYYY-MM-DD format when endMode is 'until'."),
    count: z
      .number()
      .int()
      .min(1)
      .max(999)
      .optional()
      .describe("Maximum number of scheduled occurrences (1-999) when endMode is 'count'."),
  })
  .describe("Task recurrence schedule.");

const STATUS_SCHEMA = z.enum([
  "assigned-incomplete",
  "assigned-submitted",
  "assigned-verified",
  "assigner-submitted",
  "assigner-incomplete",
  "assigner-verified",
  "assigner-inactive",
]);

const skillCatalogCache = new Map<string, Promise<SkillCatalog>>();

function combineSkillFiles(primary: SkillFiles, secondary: SkillFiles): SkillFiles {
  const ownerBySkill = new Map<string, SkillFiles>();
  let initialized: Promise<void> | null = null;

  const ensureOwners = (): Promise<void> => {
    if (!initialized) {
      initialized = (async () => {
        const [primaryEntries, secondaryEntries] = await Promise.all([
          primary.list(""),
          secondary.list("").catch(() => []),
        ]);
        for (const entry of primaryEntries) {
          if (entry.kind === "directory") ownerBySkill.set(entry.name, primary);
        }
        for (const entry of secondaryEntries) {
          if (entry.kind === "directory" && !ownerBySkill.has(entry.name)) {
            ownerBySkill.set(entry.name, secondary);
          }
        }
      })();
    }
    return initialized;
  };

  const resolveOwner = async (relativePath: string): Promise<SkillFiles> => {
    await ensureOwners();
    const firstSegment = relativePath.split("/")[0] ?? "";
    return ownerBySkill.get(firstSegment) ?? primary;
  };

  return {
    async list(directory: string) {
      if (directory === "") {
        ownerBySkill.clear();
        initialized = null;
        const [primaryEntries, secondaryEntries] = await Promise.all([
          primary.list(""),
          secondary.list("").catch(() => []),
        ]);
        const merged = [...primaryEntries];
        const seen = new Set(primaryEntries.map((entry) => entry.name));
        for (const entry of primaryEntries) {
          if (entry.kind === "directory") ownerBySkill.set(entry.name, primary);
        }
        for (const entry of secondaryEntries) {
          if (!seen.has(entry.name)) {
            seen.add(entry.name);
            merged.push(entry);
            if (entry.kind === "directory") ownerBySkill.set(entry.name, secondary);
          }
        }
        initialized = Promise.resolve();
        return merged;
      }
      const owner = await resolveOwner(directory);
      return owner.list(directory);
    },
    async read(filePath: string) {
      const owner = await resolveOwner(filePath);
      return owner.read(filePath);
    },
  };
}

function loadCachedSkillCatalog(
  builtInSkillsDir: string = DEFAULT_MCP_SKILLS_DIR,
  extraSkillsDir: string | null = null,
): Promise<SkillCatalog> {
  const normalizedBuiltIn = resolve(builtInSkillsDir);
  const normalizedExtra = extraSkillsDir ? resolve(extraSkillsDir) : null;
  const cacheKey =
    normalizedExtra && normalizedExtra !== normalizedBuiltIn
      ? `${normalizedBuiltIn}\0${normalizedExtra}`
      : normalizedBuiltIn;
  const cached = skillCatalogCache.get(cacheKey);
  if (cached) return cached;

  const loading =
    normalizedExtra && normalizedExtra !== normalizedBuiltIn
      ? SkillsExtension.load(
          combineSkillFiles(nodeSkillFiles(normalizedBuiltIn), nodeSkillFiles(normalizedExtra)),
        )
      : loadSkills(normalizedBuiltIn);
  skillCatalogCache.set(cacheKey, loading);
  return loading;
}

function constantTimeEquals(left: string, right: string): boolean {
  const leftDigest = createHash("sha256").update(left).digest();
  const rightDigest = createHash("sha256").update(right).digest();
  return timingSafeEqual(leftDigest, rightDigest);
}

function isProxiedRequest(req: IncomingMessage): boolean {
  return Boolean(
    req.headers["x-forwarded-for"] || req.headers["x-real-ip"] || req.headers["cf-connecting-ip"],
  );
}

function isAuthorizedMcpRequest(req: IncomingMessage, sessionSecret: string): boolean {
  const header = req.headers.authorization;
  if (typeof header === "string" && header.trim().length > 0) {
    const match = /^Bearer\s+(.+)$/iu.exec(header.trim());
    if (!match?.[1]) return false;
    return constantTimeEquals(match[1].trim(), sessionSecret);
  }
  return !isProxiedRequest(req);
}

async function readRequestBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

async function writeWebResponse(
  req: IncomingMessage,
  res: ServerResponse,
  response: Response,
): Promise<void> {
  if (res.headersSent || res.writableEnded || res.destroyed) return;
  const headers: Record<string, string> = {};
  response.headers.forEach((value, key) => {
    headers[key] = value;
  });
  const isEventStream = (headers["content-type"] ?? "").toLowerCase().includes("text/event-stream");
  if (isEventStream) {
    req.socket.setTimeout(0);
    headers["x-accel-buffering"] = "no";
  }
  res.writeHead(response.status, headers);
  if (isEventStream) {
    res.flushHeaders();
  }
  if (response.body === null) {
    res.end();
    return;
  }
  const reader = response.body.getReader();
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (res.writableEnded || res.destroyed) {
        await reader.cancel().catch(() => undefined);
        break;
      }
      res.write(Buffer.from(value));
    }
  } finally {
    if (!res.writableEnded && !res.destroyed) {
      res.end();
    }
  }
}

async function runTool(action: () => Promise<unknown>) {
  try {
    const payload = await action();
    return {
      content: [
        {
          type: "text" as const,
          text: JSON.stringify(payload, null, 2),
        },
      ],
    };
  } catch (error) {
    if (error instanceof AppError) {
      return {
        isError: true,
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({ error: error.code, message: error.message }),
          },
        ],
      };
    }
    throw error;
  }
}

function toRecurrencePatch(
  input?: z.infer<typeof RECURRENCE_SCHEMA>,
): (Partial<RecurrenceInput> & { weekdays?: Weekday[] }) | undefined {
  if (!input) return undefined;
  return {
    repeat: input.repeat,
    interval: input.interval,
    weekdays: input.weekdays,
    monthlyMode: input.monthlyMode,
    monthday: input.monthday,
    ordinal: input.ordinal,
    monthlyWeekday: input.monthlyWeekday,
    yearlyMode: input.yearlyMode,
    yearlyMonth: input.yearlyMonth,
    yearlyOrdinal: input.yearlyOrdinal,
    yearlyWeekday: input.yearlyWeekday,
    endMode: input.endMode,
    until: input.until,
    count: input.count,
  };
}

function resolveItemId(input: { itemId?: number; id?: number }): number {
  const resolved = input.itemId ?? input.id;
  if (typeof resolved !== "number" || !Number.isSafeInteger(resolved) || resolved < 1) {
    throw new InputError("Provide a positive integer task ID via `itemId` or `id`.");
  }
  return resolved;
}

function previousCalendarDate(dateString: string): string {
  const [year = 1970, month = 1, day = 1] = dateString.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day - 1)).toISOString().slice(0, 10);
}

function normalizeMcpStartsOn(startsOn: string | undefined, todayDate: string): string | undefined {
  if (!startsOn) return undefined;
  const trimmed = startsOn.trim();
  if (trimmed === previousCalendarDate(todayDate)) {
    return todayDate;
  }
  return trimmed;
}

export async function buildFunishmentsMcpServer(
  planner: Planner,
  {
    chatMediaDir = DEFAULT_CHAT_MEDIA_DIR,
    skillsDir = null,
  }: {
    chatMediaDir?: string;
    skillsDir?: string | null;
  } = {},
): Promise<McpServer> {
  const skills = await loadCachedSkillCatalog(DEFAULT_MCP_SKILLS_DIR, skillsDir);
  const server = new McpServer(
    {
      name: "funishments",
      version: "0.1.0",
      title: "Funishments",
    },
    {
      extensions: [skills],
    },
  );

  const agentName = planner.agentProfile.displayName;
  const { unit, dailyCap, tomorrowCap } = planner.rewardsConfig;
  const maxRewardSchemaBound = Math.max(1, dailyCap);

  server.registerTool(
    "list_members",
    {
      title: "List Roster Members",
      description: `List all assignable roster members and ${agentName}'s administrative identity, along with today's calendar date in ${planner.timeZone}.`,
      annotations: {
        readOnlyHint: true,
      },
      inputSchema: z.object({}),
    },
    async () =>
      runTool(async () => {
        const [agent, members] = await Promise.all([planner.agent(), planner.assignableMembers()]);
        return {
          todayDate: planner.todayDate,
          agent,
          members,
        };
      }),
  );

  server.registerTool(
    "list_tasks",
    {
      title: "List Tasks",
      description:
        "List tasks on the board. Optionally filter by memberId (tasks assigned to or created by that member), assigneeId, assignerId, status, or whether the task occurs today.",
      annotations: {
        readOnlyHint: true,
      },
      inputSchema: z.object({
        memberId: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Filter to tasks where this member is the assignee or assigner."),
        assigneeId: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Filter to tasks assigned to this member ID."),
        assignerId: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Filter to tasks created/assigned by this member ID."),
        status: STATUS_SCHEMA.optional().describe(
          "Filter by task status. When memberId is omitted, statuses are reported from each task assignee's perspective (assigned-incomplete, assigned-submitted, assigned-verified, or assigner-inactive).",
        ),
        occursToday: z
          .boolean()
          .optional()
          .describe("Filter to tasks that occur today (true) or do not occur today (false)."),
      }),
    },
    async (filter) =>
      runTool(async () => ({
        todayDate: planner.todayDate,
        tasks: await planner.listTasks(filter, { admin: true }),
      })),
  );

  server.registerTool(
    "get_task",
    {
      title: "Get Task",
      description:
        "Get a single task by itemId (or id), including its optional plain-text note, recurrence schedule, today's occurrence and verification status, lastCompletedOn, currentStreak, reward metadata, assignee, assigner, and any interactive Play content, mastery score, per-card dwellSeconds, attempt history, and free-text responses.",
      annotations: {
        readOnlyHint: true,
      },
      inputSchema: z.object({
        itemId: z.number().int().positive().optional().describe("The task ID (alias for `id`)."),
        id: z.number().int().positive().optional().describe("The task ID (alias for `itemId`)."),
      }),
    },
    async ({ itemId, id }) =>
      runTool(async () => ({
        todayDate: planner.todayDate,
        task: await planner.getTask(resolveItemId({ itemId, id }), { admin: true }),
      })),
  );

  server.registerTool(
    "get_reward_ledger",
    {
      title: "Get Reward Ledger",
      description: `Read the SQLite-authoritative ${unit} reward ledger (today's ${dailyCap} ${unit} cap, tomorrow's ${tomorrowCap} ${unit} pre-bank cap, unsettled 1-tap payouts, and recently settled payouts). Use this instead of external trackers or manual date/cap arithmetic.`,
      annotations: {
        readOnlyHint: true,
      },
      inputSchema: z.object({
        recipientId: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Optional recipient member ID to filter the reward ledger."),
      }),
    },
    async ({ recipientId }) => runTool(async () => planner.getRewardLedger(recipientId)),
  );

  server.registerTool(
    "issue_reward",
    {
      title: "Issue Reward Payout",
      description: `Atomically issue a 1-tap persistent ${unit} payout task on the disbursing member's board while enforcing the ${dailyCap} ${unit}/day cap and ${tomorrowCap} ${unit} tomorrow pre-bank cap in SQLite. Automatically schedules today when room remains, falls back to tomorrow's pre-bank slot when today is full, and returns both the created task and updated ledger in one call.`,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
      },
      inputSchema: z.object({
        recipientId: z
          .number()
          .int()
          .positive()
          .describe(`Human roster member ID earning the ${unit} reward.`),
        payerId: z
          .number()
          .int()
          .positive()
          .describe(
            "Human roster member ID disbursing the payout (assigned 1-tap Green checkoff).",
          ),
        amount: z
          .number()
          .int()
          .min(1)
          .max(maxRewardSchemaBound)
          .describe(`Reward amount in ${unit} to award (1-${maxRewardSchemaBound}).`),
        title: z
          .string()
          .min(1)
          .max(120)
          .optional()
          .describe(
            `Short reason or full payout title (e.g. '3/3 Geometry Check' -> formatted automatically as 'Pay <Recipient> <N> ${unit} for ...').`,
          ),
        note: z
          .string()
          .max(1000)
          .nullable()
          .optional()
          .describe("Optional concise context note on the payout task (up to 1,000 characters)."),
        emoji: z
          .string()
          .optional()
          .describe("Optional single emoji badge for the payout task (defaults to '💰')."),
        startsOn: z
          .string()
          .optional()
          .describe(
            "Optional explicit YYYY-MM-DD payout date (omit to auto-schedule today or pre-bank into tomorrow).",
          ),
      }),
    },
    async ({ recipientId, payerId, amount, title, note, emoji, startsOn }) =>
      runTool(async () =>
        planner.issueReward({
          recipientId,
          payerId,
          amount,
          title,
          note,
          emoji,
          startsOn,
        }),
      ),
  );

  server.registerTool(
    "create_task",
    {
      title: "Create Task",
      description: `Create a new task on the board. Defaults to ${agentName} as the assigner for 2-step Stoplight verification (Red -> Orange -> Green); the assignee's submission or Play completion on an agent-assigned task wakes ${agentName} in chat. Pass assignerId = assigneeId on payouts or self-directed tasks for 1-tap Green completion that does not wake ${agentName} (read lastCompletedOn instead). Provide \`content\` (Magic Markdown; see skill://play/SKILL.md) to attach an interactive Play activity accessible at /play/<itemId>.`,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
      },
      inputSchema: z.object({
        title: z.string().min(1).max(120).describe("Task title (1-120 characters)."),
        assigneeId: z
          .number()
          .int()
          .positive()
          .describe(
            "ID of the human roster member from list_members.members assigned to complete the task (never agent.id).",
          ),
        assignerId: z
          .number()
          .int()
          .positive()
          .optional()
          .describe(
            `Optional assigner member ID. Omit to assign as ${agentName} for 2-step verification, or set equal to assigneeId for 1-tap self-completion.`,
          ),
        emoji: z
          .string()
          .optional()
          .describe("Optional single emoji badge for the task. Omit to choose a random emoji."),
        note: z
          .string()
          .max(1000)
          .nullable()
          .optional()
          .describe(
            "Optional plain-text contextual note (up to 1,000 characters) visible on Play and the editor.",
          ),
        startsOn: z
          .string()
          .optional()
          .describe(
            `Optional start date in YYYY-MM-DD format. Omit to start today in ${planner.timeZone}.`,
          ),
        recurrence: RECURRENCE_SCHEMA.optional(),
        sticky: z
          .boolean()
          .optional()
          .describe(
            "Optional persistence rule for repeating tasks. False (default for repeating habits) expires at midnight if missed; true keeps a missed occurrence active on Today until verified. Always true for repeat 'once' and false for 'single-day'.",
          ),
        content: z
          .string()
          .max(32000)
          .nullable()
          .optional()
          .describe(
            'Optional Magic Markdown body for an interactive Play activity (cards separated by `---`, reading passages automatically available as open-book reference on subsequent checks, single- or multi-select `- [x]`/`- [ ]` choices, `<input value="expected">`, `<textarea placeholder="..."></textarea>`). Consult skill://play/SKILL.md.',
          ),
        rewardRecipientId: z
          .number()
          .int()
          .positive()
          .nullable()
          .optional()
          .describe(
            "Optional reward recipient member ID (prefer `issue_reward` for standard payouts).",
          ),
        rewardAmount: z
          .number()
          .int()
          .min(1)
          .max(maxRewardSchemaBound)
          .nullable()
          .optional()
          .describe(`Optional ${unit} payout amount paired with \`rewardRecipientId\`.`),
      }),
    },
    async ({
      title,
      assigneeId,
      assignerId,
      emoji,
      note,
      startsOn,
      recurrence,
      sticky,
      content,
      rewardRecipientId,
      rewardAmount,
    }) =>
      runTool(async () => {
        const todayDate = planner.todayDate;
        return {
          todayDate,
          task: await planner.createTask(
            {
              title,
              assigneeId,
              emoji,
              note,
              startsOn: normalizeMcpStartsOn(startsOn, todayDate),
              recurrence: toRecurrencePatch(recurrence),
              sticky,
              content,
              rewardRecipientId,
              rewardAmount,
            },
            { admin: true, assignerId },
          ),
        };
      }),
  );

  server.registerTool(
    "update_task",
    {
      title: "Update Task",
      description:
        "Edit or update an existing task by itemId (or id). Only provided fields are modified; omitted fields preserve their existing values. Pass `note` to set or update the plain-text note (or null/empty string to clear it). Pass `sticky` to toggle whether a repeating task stays active on Today until done if missed. Pass `content` to set or update the task's interactive Play Magic Markdown (or null/empty string to remove it).",
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
      },
      inputSchema: z.object({
        itemId: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("The ID of the task to update (alias for `id`)."),
        id: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("The ID of the task to update (alias for `itemId`)."),
        title: z.string().min(1).max(120).optional().describe("Updated task title."),
        assigneeId: z
          .number()
          .int()
          .positive()
          .optional()
          .describe(
            "Updated assignee human roster member ID from list_members.members (never agent.id).",
          ),
        emoji: z.string().optional().describe("Updated single emoji badge for the task."),
        note: z
          .string()
          .max(1000)
          .nullable()
          .optional()
          .describe(
            "Updated plain-text contextual note (up to 1,000 characters; pass null or empty string to clear).",
          ),
        startsOn: z.string().optional().describe("Updated start date in YYYY-MM-DD format."),
        recurrence: RECURRENCE_SCHEMA.optional(),
        sticky: z
          .boolean()
          .optional()
          .describe(
            "Updated persistence rule for repeating tasks (true = stays on Today until done if missed; false = expires at midnight).",
          ),
        content: z
          .string()
          .max(32000)
          .nullable()
          .optional()
          .describe(
            "Updated Magic Markdown body for an interactive Play activity (or null to clear). Consult skill://play/SKILL.md.",
          ),
        rewardRecipientId: z
          .number()
          .int()
          .positive()
          .nullable()
          .optional()
          .describe("Updated reward recipient member ID (or null to clear)."),
        rewardAmount: z
          .number()
          .int()
          .min(1)
          .max(maxRewardSchemaBound)
          .nullable()
          .optional()
          .describe(`Updated ${unit} payout amount (or null to clear).`),
      }),
    },
    async ({
      itemId,
      id,
      title,
      assigneeId,
      emoji,
      note,
      startsOn,
      recurrence,
      sticky,
      content,
      rewardRecipientId,
      rewardAmount,
    }) =>
      runTool(async () => ({
        todayDate: planner.todayDate,
        task: await planner.updateTask(
          resolveItemId({ itemId, id }),
          {
            title,
            assigneeId,
            emoji,
            note,
            startsOn,
            recurrence: toRecurrencePatch(recurrence),
            sticky,
            content,
            rewardRecipientId,
            rewardAmount,
          },
          { admin: true },
        ),
      })),
  );

  server.registerTool(
    "complete_task",
    {
      title: "Complete Task",
      description:
        "Approve/verify and mark a task's occurrence for today as completed (green), clearing any pending orange submission.",
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
      },
      inputSchema: z.object({
        itemId: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("The ID of the task to mark complete today (alias for `id`)."),
        id: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("The ID of the task to mark complete today (alias for `itemId`)."),
      }),
    },
    async ({ itemId, id }) =>
      runTool(async () => ({
        todayDate: planner.todayDate,
        task: await planner.completeTask(resolveItemId({ itemId, id }), { admin: true }),
      })),
  );

  server.registerTool(
    "reopen_play_card",
    {
      title: "Reopen Single Play Card for Coaching",
      description:
        "Reopen one specific card of a Play deck (preserving all other solved cards intact), attach targeted coaching feedback shown at the top of that card, and return today's task status to incomplete (red) so the learner can revise a rushed reading or incomplete free-text answer without losing earlier progress.",
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
      },
      inputSchema: z.object({
        itemId: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("The Play task ID (alias for `id`)."),
        id: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("The Play task ID (alias for `itemId`)."),
        cardNumber: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("1-based card number to reopen (e.g. `5` for Card 5)."),
        cardIndex: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe("0-based card index to reopen (alternative to `cardNumber`)."),
        feedback: z
          .string()
          .min(1)
          .max(1000)
          .describe(
            "Coaching feedback Markdown displayed as an alert banner on the reopened card.",
          ),
      }),
    },
    async ({ itemId, id, cardNumber, cardIndex, feedback }) =>
      runTool(async () => ({
        todayDate: planner.todayDate,
        task: await planner.reopenPlayCard(
          resolveItemId({ itemId, id }),
          { cardNumber, cardIndex, feedback },
          { admin: true },
        ),
      })),
  );

  server.registerTool(
    "uncomplete_task",
    {
      title: "Uncomplete Task",
      description:
        "Unmark today's completion or pending orange submission for a task (and reset today's Play attempts if it is a Play task), returning it to red incomplete status so the assignee can redo it.",
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
      },
      inputSchema: z.object({
        itemId: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("The ID of the task to mark incomplete today (alias for `id`)."),
        id: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("The ID of the task to mark incomplete today (alias for `itemId`)."),
      }),
    },
    async ({ itemId, id }) =>
      runTool(async () => ({
        todayDate: planner.todayDate,
        task: await planner.uncompleteTask(resolveItemId({ itemId, id }), { admin: true }),
      })),
  );

  server.registerTool(
    "delete_task",
    {
      title: "Delete Task",
      description: "Permanently remove a task and its completion history from the board.",
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
      },
      inputSchema: z.object({
        itemId: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("The ID of the task to delete (alias for `id`)."),
        id: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("The ID of the task to delete (alias for `itemId`)."),
      }),
    },
    async ({ itemId, id }) =>
      runTool(async () => {
        const resolvedId = resolveItemId({ itemId, id });
        await planner.deleteTask(resolvedId, { admin: true });
        return {
          todayDate: planner.todayDate,
          deleted: true,
          itemId: resolvedId,
        };
      }),
  );

  server.registerTool(
    "save_chat_media",
    {
      title: "Save Chat Media Image",
      description:
        "Save an image (.png, .jpg, .jpeg, .gif, .webp, or .svg) into the local chat media directory so it can be embedded in chat messages or Play cards as ![alt](/chat/media/<filename>). Provide exactly one of svg, base64, or sourceUrl.",
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
      },
      inputSchema: z.object({
        filename: z
          .string()
          .min(1)
          .max(125)
          .describe("Target filename ending in .png, .jpg, .jpeg, .gif, .webp, or .svg."),
        alt: z
          .string()
          .max(200)
          .optional()
          .describe("Optional alt text for the returned markdown snippet."),
        svg: z
          .string()
          .optional()
          .describe("Raw SVG markup when saving an .svg illustration or plot."),
        base64: z
          .string()
          .optional()
          .describe("Base64-encoded image bytes (with or without a data:...;base64, prefix)."),
        sourceUrl: z
          .string()
          .url()
          .optional()
          .describe("HTTP/HTTPS image URL to download into the local media directory."),
      }),
    },
    async ({ filename, alt, svg, base64, sourceUrl }) =>
      runTool(async () =>
        saveChatMedia({
          mediaDir: chatMediaDir,
          filename,
          alt,
          svg,
          base64,
          sourceUrl,
        }),
      ),
  );

  server.registerResource(
    "funishments-tasks",
    "mcp:///tasks",
    {
      title: "Funishments Task Board Snapshot",
      description: `Current snapshot of assignable roster members, ${agentName}, active tasks, and the reward ledger.`,
      mimeType: "application/json",
    },
    async (uri) => {
      const [agent, members, tasks, rewardLedger] = await Promise.all([
        planner.agent(),
        planner.assignableMembers(),
        planner.listTasks({}, { admin: true }),
        planner.getRewardLedger(),
      ]);
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "application/json",
            text: JSON.stringify(
              {
                todayDate: planner.todayDate,
                agent,
                members,
                tasks,
                rewardLedger,
              },
              null,
              2,
            ),
          },
        ],
      };
    },
  );

  return server;
}

export function createFunishmentsMcpHandler({
  chatMediaDir = DEFAULT_CHAT_MEDIA_DIR,
  planner,
  sessionSecret,
  skillsDir = null,
}: {
  chatMediaDir?: string;
  planner: Planner;
  sessionSecret: string;
  skillsDir?: string | null;
}): RequestHandler {
  const mcpHandler = createMcpHandler(() =>
    buildFunishmentsMcpServer(planner, { chatMediaDir, skillsDir }),
  );

  return async (request, response, next) => {
    try {
      if (!isAuthorizedMcpRequest(request, sessionSecret)) {
        response.status(401).set("WWW-Authenticate", 'Bearer realm="funishments-mcp"').json({
          error: "AUTHENTICATION_REQUIRED",
          message: "Valid bearer authentication is required.",
        });
        return;
      }

      const host =
        typeof request.headers.host === "string" && request.headers.host.trim().length > 0
          ? request.headers.host.trim()
          : "127.0.0.1";
      const url = new URL(request.originalUrl || request.url || "/mcp", `http://${host}`);
      const method = (request.method || "GET").toUpperCase();
      const bodyBuffer =
        method !== "GET" && method !== "HEAD" ? await readRequestBody(request) : null;

      const controller = new AbortController();
      const onAbort = (): void => {
        if (!controller.signal.aborted) {
          controller.abort(new Error("HTTP client disconnected"));
        }
      };
      request.once("aborted", onAbort);
      response.once("close", () => {
        if (!response.writableEnded) onAbort();
      });

      try {
        const headers = new Headers();
        for (const [key, value] of Object.entries(request.headers)) {
          if (typeof value === "string") {
            headers.set(key, value);
          } else if (Array.isArray(value)) {
            for (const item of value) headers.append(key, item);
          }
        }
        const webRequest = new Request(url.href, {
          method,
          headers,
          signal: controller.signal,
          ...(bodyBuffer !== null && bodyBuffer.byteLength > 0
            ? { body: new Uint8Array(bodyBuffer) }
            : {}),
        });
        const webResponse = await mcpHandler.fetch(webRequest);
        await writeWebResponse(request, response, webResponse);
      } finally {
        request.off("aborted", onAbort);
      }
    } catch (error) {
      next(error);
    }
  };
}
