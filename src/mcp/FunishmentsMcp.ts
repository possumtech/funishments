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
import { AppError, InputError, NotFoundError } from "../errors.ts";
import type Planner from "../planner/Planner.ts";
import { MAX_REWARD_AMOUNT } from "../planner/Planner.ts";
import { SCHEDULE_ALIAS_PATTERN } from "../plurnk/PlurnkWorkspace.ts";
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
        "Recurrence frequency (defaults to 'once'). 'once' (Until done) stays active on Today until verified and ages off the day after completion; 'single-day' (That day only) occurs only on startsOn and expires at midnight without carryover; repeating schedules expire daily unless `sticky: true` is set.",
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
  .describe("Task recurrence schedule when minting a new Plurnk obligation alongside a Play deck.");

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

function extractPlurnkCausalActors(extra: unknown): unknown[] | undefined {
  if (!extra || typeof extra !== "object") return undefined;
  const mcpReq = (extra as { mcpReq?: { _meta?: Record<string, unknown> } }).mcpReq;
  const actors = mcpReq?._meta?.plurnkActors;
  return Array.isArray(actors) && actors.length > 0 ? actors : undefined;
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

function resolveScheduleAlias(raw: string | undefined): string {
  const trimmed = raw?.trim() ?? "";
  if (!trimmed || !SCHEDULE_ALIAS_PATTERN.test(trimmed)) {
    throw new InputError(
      "Provide a valid Plurnk schedule `alias` matching /^[a-z][a-z0-9-]*$/ (for example 'task-1' or 'morning-piano').",
    );
  }
  return trimmed;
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
      title: "Funishments Play & Rewards",
    },
    {
      extensions: [skills],
    },
  );

  const { unit } = planner.rewardsConfig;

  server.registerTool(
    "set_play_deck",
    {
      title: "Attach or Mint Interactive Play Deck",
      description:
        "Attach, replace, or clear (`content: null`) a Magic Markdown Play deck on a Plurnk schedule `alias` (see skill://play/SKILL.md). If `alias` does not exist yet (or is omitted), supplying `title` and `assignee` (`acp://<subject>` or `<subject>`) mints the Plurnk schedule and attaches the Play deck in one call. For general non-Play obligations, actor lookups, and schedule settlement, use Plurnk's native `acp://` directory and `plurnk.schedule`.",
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
      },
      inputSchema: z.object({
        alias: z
          .string()
          .optional()
          .describe(
            "Target Plurnk schedule alias (`^[a-z][a-z0-9-]*$`, e.g. 'morning-piano' or 'task-1'). Omit when minting a new Play obligation with `title` and `assignee`.",
          ),
        content: z
          .string()
          .max(32000)
          .nullable()
          .describe(
            'Magic Markdown body for the interactive Play deck (cards separated by `---`, reading passages, `- [x]`/`- [ ]` choices, `<input value="expected">`, `<textarea placeholder="..."></textarea>`), or `null` to remove the deck.',
          ),
        title: z
          .string()
          .min(1)
          .max(120)
          .optional()
          .describe("Task title (1-120 characters) when minting a new Plurnk schedule."),
        assignee: z
          .string()
          .min(1)
          .optional()
          .describe(
            "Human assignee actor URI or subject (`acp://<subject>` or `<subject>`) when minting a new Plurnk schedule.",
          ),
        emoji: z
          .string()
          .optional()
          .describe("Optional single emoji badge when minting a new Plurnk schedule."),
        note: z
          .string()
          .max(1000)
          .nullable()
          .optional()
          .describe(
            "Optional plain-text contextual note (up to 1,000 characters) when minting a new Plurnk schedule.",
          ),
        startsOn: z
          .string()
          .optional()
          .describe(
            `Optional start date in YYYY-MM-DD format (defaults to today in ${planner.timeZone}) when minting a new Plurnk schedule.`,
          ),
        recurrence: RECURRENCE_SCHEMA.optional(),
        sticky: z
          .boolean()
          .optional()
          .describe(
            "Optional persistence flag when minting a repeating Plurnk schedule (true keeps missed occurrences active until completed).",
          ),
        resetProgress: z
          .boolean()
          .optional()
          .describe(
            "When true on an existing Play task, clears today's card attempts so the learner starts the updated deck fresh.",
          ),
      }),
    },
    async (
      { alias, content, title, assignee, emoji, note, startsOn, recurrence, sticky, resetProgress },
      extra,
    ) =>
      runTool(async () => {
        const todayDate = planner.todayDate;
        const causalActors = extractPlurnkCausalActors(extra);
        const task = await planner.setPlayDeck({
          alias,
          content,
          title,
          assigneeSubject: assignee,
          emoji,
          note,
          startsOn: normalizeMcpStartsOn(startsOn, todayDate),
          recurrence: toRecurrencePatch(recurrence),
          sticky,
          resetProgress,
        });
        return {
          todayDate,
          ...(causalActors ? { causalActors } : {}),
          task,
        };
      }),
  );

  server.registerTool(
    "get_play_task",
    {
      title: "Inspect Play Deck & Learner Telemetry",
      description:
        "Inspect an interactive Play task by Plurnk schedule `alias`, returning its Magic Markdown content, mastery score (`firstTryScore`/`gradableCards`), per-card `dwellSeconds`, attempt history, written `<textarea>` responses, and `currentStreak`.",
      annotations: {
        readOnlyHint: true,
      },
      inputSchema: z.object({
        alias: z
          .string()
          .min(1)
          .describe("Plurnk schedule alias of the Play task (e.g. 'task-1' or 'morning-piano')."),
      }),
    },
    async ({ alias }, extra) =>
      runTool(async () => {
        const resolvedAlias = resolveScheduleAlias(alias);
        const task = await planner.getTask(resolvedAlias, { admin: true });
        if (!task.hasPlay) {
          throw new NotFoundError(`Schedule '${resolvedAlias}' does not have a Play deck.`);
        }
        const causalActors = extractPlurnkCausalActors(extra);
        return {
          todayDate: planner.todayDate,
          ...(causalActors ? { causalActors } : {}),
          task,
        };
      }),
  );

  server.registerTool(
    "list_play_tasks",
    {
      title: "List Active Play Tasks & Telemetry",
      description:
        "List tasks that carry an interactive Play deck, including per-card progress, `dwellSeconds`, and `firstTryScore`. Optionally filter by `assignee` (`acp://<subject>` or `<subject>`) or `occursToday`.",
      annotations: {
        readOnlyHint: true,
      },
      inputSchema: z.object({
        assignee: z
          .string()
          .optional()
          .describe("Optional assignee actor URI or subject (`acp://<subject>` or `<subject>`)."),
        occursToday: z
          .boolean()
          .optional()
          .describe("Filter to Play tasks occurring today (true) or inactive today (false)."),
      }),
    },
    async ({ assignee, occursToday }, extra) =>
      runTool(async () => {
        const causalActors = extractPlurnkCausalActors(extra);
        return {
          todayDate: planner.todayDate,
          ...(causalActors ? { causalActors } : {}),
          tasks: await planner.listTasks(
            {
              assigneeSubject: assignee,
              occursToday,
              hasPlay: true,
            },
            { admin: true },
          ),
        };
      }),
  );

  server.registerTool(
    "reopen_play_card",
    {
      title: "Reopen Single Play Card for Coaching",
      description:
        "Reopen one specific card of a Play deck by Plurnk schedule `alias` (preserving all other solved cards intact), attach targeted coaching `feedback` shown at the top of that card, revert today's verification, and reopen the Plurnk schedule status to `open`.",
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
      },
      inputSchema: z.object({
        alias: z
          .string()
          .min(1)
          .describe("Plurnk schedule alias of the Play task (e.g. 'task-1' or 'morning-piano')."),
        cardNumber: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("1-based card number to reopen (e.g. `3` for Card 3)."),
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
    async ({ alias, cardNumber, cardIndex, feedback }, extra) =>
      runTool(async () => {
        const causalActors = extractPlurnkCausalActors(extra);
        return {
          todayDate: planner.todayDate,
          ...(causalActors ? { causalActors } : {}),
          task: await planner.reopenPlayCard(
            resolveScheduleAlias(alias),
            { cardNumber, cardIndex, feedback },
            { admin: true },
          ),
        };
      }),
  );

  server.registerTool(
    "get_reward_ledger",
    {
      title: "Read Reward Ledger",
      description: `Read the factual ${unit} reward ledger (today, tomorrow, and upcoming scheduled payouts, unsettled 1-tap payouts, and 14-day settled payout history).`,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
      inputSchema: z.object({
        recipient: z
          .string()
          .optional()
          .describe(
            "Optional recipient actor URI or subject (`acp://<subject>` or `<subject>`) to filter the ledger.",
          ),
      }),
    },
    async ({ recipient }) => runTool(async () => planner.getRewardLedger(recipient)),
  );

  server.registerTool(
    "issue_reward",
    {
      title: "Issue or Amend Reward Payout",
      description: `Create or amend (via optional \`alias\`) a 1-tap persistent ${unit} payout schedule on the disbursing member's Plurnk board and return both the payout task and updated factual ledger. Defaults \`startsOn\` to \`todayDate\` unless an explicit \`YYYY-MM-DD\` date is supplied.`,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
      },
      inputSchema: z.object({
        alias: z
          .string()
          .min(1)
          .optional()
          .describe(
            "Optional existing unsettled payout schedule alias (e.g. 'reward-12') to amend its amount, date, title, or note in place.",
          ),
        recipient: z
          .string()
          .min(1)
          .describe(
            `Human roster actor URI or subject (\`acp://<subject>\` or \`<subject>\`) earning the ${unit} reward.`,
          ),
        payer: z
          .string()
          .min(1)
          .describe(
            "Human roster actor URI or subject (`acp://<subject>` or `<subject>`) disbursing the payout (assigned 1-tap Green checkoff).",
          ),
        amount: z
          .number()
          .int()
          .min(1)
          .max(MAX_REWARD_AMOUNT)
          .describe(`Reward amount in ${unit} to award (1-${MAX_REWARD_AMOUNT}).`),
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
          .describe(
            "Optional concise context note on the payout obligation (up to 1,000 characters).",
          ),
        emoji: z
          .string()
          .optional()
          .describe("Optional single emoji badge for the payout obligation (defaults to '💰')."),
        startsOn: z
          .string()
          .optional()
          .describe(
            "Optional explicit YYYY-MM-DD payout date >= todayDate (defaults to todayDate).",
          ),
      }),
    },
    async ({ alias, recipient, payer, amount, title, note, emoji, startsOn }) =>
      runTool(async () =>
        planner.issueReward({
          alias,
          recipientSubject: recipient,
          payerSubject: payer,
          amount,
          title,
          note,
          emoji,
          startsOn,
        }),
      ),
  );

  server.registerTool(
    "save_chat_media",
    {
      title: "Save Play or Chat Media Image",
      description:
        "Save an image (.png, .jpg, .jpeg, .gif, .webp, or .svg) into the local media directory so it can be embedded in Play reading cards or chat messages as ![alt](/chat/media/<filename>). Provide one of svg, base64, or sourceUrl.",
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
    "funishments-play-and-rewards",
    "mcp:///play-and-rewards",
    {
      title: "Funishments Play Decks & Reward Ledger Snapshot",
      description:
        "Current snapshot of active Magic Markdown Play tasks and the factual SQLite reward ledger.",
      mimeType: "application/json",
    },
    async (uri) => {
      const [playTasks, rewardLedger] = await Promise.all([
        planner.listTasks({ hasPlay: true }, { admin: true }),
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
                playTasks,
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
