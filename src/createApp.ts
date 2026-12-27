import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type SqlRite from "@possumtech/sqlrite";
import express, {
  type Express,
  type NextFunction,
  type Request,
  type RequestHandler,
  type Response,
} from "express";
import session from "express-session";
import Auth from "./auth/Auth.ts";
import { issueCsrf, requireCsrf } from "./auth/csrf.ts";
import type IdentityProvider from "./auth/IdentityProvider.ts";
import SqlriteSessionStore from "./auth/SqlriteSessionStore.ts";
import type Config from "./Config.ts";
import type ChatGateway from "./chat/ChatGateway.ts";
import type { ChatElicitation, ChatMessage } from "./chat/ChatGateway.ts";
import LoopbackChatGateway from "./chat/LoopbackChatGateway.ts";
import PlurnkChatGateway from "./chat/PlurnkChatGateway.ts";
import { escapeHtml } from "./chat/renderChatMessage.ts";
import { readSkillMediaFile } from "./chat/skillMedia.ts";
import { AppError, AuthenticationError, NotFoundError } from "./errors.ts";
import { randomEmoji } from "./items/Emoji.ts";
import { parseItemForm, parseRecurrenceFields } from "./items/ItemForm.ts";
import { createFunishmentsMcpHandler } from "./mcp/FunishmentsMcp.ts";
import type Planner from "./planner/Planner.ts";
import type { Member, Task } from "./planner/Planner.ts";
import { buildPlayPreview } from "./play/PlayArtifact.ts";
import { SCHEDULE_ALIAS_PATTERN } from "./plurnk/PlurnkWorkspace.ts";
import Recurrence from "./recurrence/Recurrence.ts";
import type { Asset } from "./web/assets.ts";
import renderPage from "./web/renderPage.ts";

const ROBLOX_CDN_SOURCE = "https://*.rbxcdn.com";
const EMOJI_DATA_PATH = "/emoji-data.json";
const EMOJI_DATA_FILE = resolve("node_modules/emoji-picker-element-data/en/emojibase/data.json");
const LEGAL_DOCUMENT_PATH = "/legal/index.html";
const SCHEME_CSS_DIR = resolve("node_modules/on_the_money/src/css/schemes");
const MANIFEST_FILE = resolve("public/manifest.webmanifest");
const BUILT_SERVICE_WORKER_FILE = resolve("dist/service-worker.js");
const PUBLIC_SERVICE_WORKER_FILE = resolve("public/service-worker.js");

function extractThemeColor(schemeCss: string): string {
  return (
    schemeCss.match(/--otm-primary-background:\s*light-dark\((#[0-9a-fA-F]{3,8}),/u)?.[1] ??
    "#0172ad"
  );
}

function parseHexRgb(hexColor: string): [number, number, number] {
  const hex = hexColor.replace(/^#/u, "");
  if (hex.length === 3) {
    return [
      Number.parseInt((hex[0] ?? "0") + (hex[0] ?? "0"), 16),
      Number.parseInt((hex[1] ?? "0") + (hex[1] ?? "0"), 16),
      Number.parseInt((hex[2] ?? "0") + (hex[2] ?? "0"), 16),
    ];
  }
  if (hex.length >= 6) {
    return [
      Number.parseInt(hex.slice(0, 2), 16),
      Number.parseInt(hex.slice(2, 4), 16),
      Number.parseInt(hex.slice(4, 6), 16),
    ];
  }
  return [1, 114, 173];
}

function badgeFillColor(themeColor: string): string {
  const [red, green, blue] = parseHexRgb(themeColor);
  const mix = (base: number, accent: number): string =>
    Math.round(base * 0.76 + accent * 0.24)
      .toString(16)
      .padStart(2, "0");
  return `#${mix(248, red)}${mix(250, green)}${mix(252, blue)}`;
}

function buildEmojiAvatarSvg(emoji: string, displayName: string, themeColor: string): string {
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="128" height="128" viewBox="0 0 128 128" role="img" aria-label="${escapeHtml(displayName)}">`,
    `  <rect width="128" height="128" rx="64" fill="${badgeFillColor(themeColor)}"/>`,
    `  <text x="64" y="90" font-size="76" text-anchor="middle">${escapeHtml(emoji)}</text>`,
    "</svg>\n",
  ].join("\n");
}

function loadServiceWorkerSource(runtimeFingerprint: string): string {
  let raw: string;
  try {
    raw = readFileSync(BUILT_SERVICE_WORKER_FILE, "utf8");
  } catch {
    raw = readFileSync(PUBLIC_SERVICE_WORKER_FILE, "utf8");
  }
  return raw.replace(/const BUILD_ID = "([^"]+)";/u, (_match, buildId: string) =>
    buildId === "development"
      ? 'const BUILD_ID = "development";'
      : `const BUILD_ID = "${buildId}-${runtimeFingerprint}";`,
  );
}

function normalizeWeakEtag(token: string): string {
  return token.trim().replace(/^W\//iu, "");
}

function etagMatches(ifNoneMatchHeader: string | undefined, currentEtag: string | null): boolean {
  if (!ifNoneMatchHeader || !currentEtag) return false;
  const trimmed = ifNoneMatchHeader.trim();
  if (!trimmed) return false;
  if (trimmed === "*") return true;
  const target = normalizeWeakEtag(currentEtag);
  return trimmed.split(",").some((candidate) => normalizeWeakEtag(candidate) === target);
}

async function waitForActorTurnIdle(
  chatGateway: ChatGateway,
  current: Member,
  timeoutMs = 2_000,
): Promise<void> {
  if (!chatGateway.isThinking?.(current)) return;
  if (!chatGateway.subscribeEvents) return;
  await new Promise<void>((resolveWait) => {
    let settled = false;
    let unsubscribe = (): void => {};
    const finish = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      unsubscribe();
      resolveWait();
    };
    const timer = setTimeout(finish, timeoutMs);
    timer.unref();
    unsubscribe =
      chatGateway.subscribeEvents?.(current, {
        onState: (state) => {
          if (!state.thinking) finish();
        },
      }) ?? (() => {});
    if (!chatGateway.isThinking?.(current)) {
      finish();
    }
  });
}
function routeAlias(value: string): string {
  const alias = value.trim();
  if (!SCHEDULE_ALIAS_PATTERN.test(alias)) throw new NotFoundError();
  return alias;
}

function member(response: Response): Member {
  const current = response.locals.member as Member | undefined;
  if (!current) throw new AuthenticationError();
  return current;
}

function buildPlayCompletionMessage(task: Task): string {
  const play = task.play;
  const lines = [
    `🕹️ **${task.assignee.displayName}** (@${task.assignee.username}) completed [${task.emoji} ${task.title}](/play/${task.id}) (\`${task.id}\`)!`,
  ];
  if (play && play.gradableCards > 0) {
    lines.push(
      `- First-try score: **${play.firstTryScore} / ${play.gradableCards}** (${play.totalAttempts} total ${play.totalAttempts === 1 ? "attempt" : "attempts"})`,
    );
  }
  if (task.currentStreak > 0 && Recurrence.isRepeating(task.recurrence)) {
    lines.push(
      `- Current streak: **🔥 ${task.currentStreak} ${task.currentStreak === 1 ? "day" : "days"}**`,
    );
  }
  if (play) {
    const readingTimings = play.cards
      .filter((card) => card.kind === "reading" && card.dwellSeconds !== null)
      .map((card) => `Card ${card.cardIndex + 1} (${card.dwellSeconds}s)`);
    if (readingTimings.length > 0) {
      lines.push(`- Reading time: ${readingTimings.join(", ")}`);
    }
    for (const card of play.cards) {
      if ((card.kind === "open_input" || card.kind === "exact_input") && card.response) {
        const timing = card.dwellSeconds !== null ? ` (${card.dwellSeconds}s)` : "";
        lines.push(`- Card ${card.cardIndex + 1} response${timing}: "${card.response}"`);
      } else if (card.kind === "choices" && card.attempts.length > 1) {
        const tries = card.attempts
          .map((attempt) =>
            attempt.correct ? `${attempt.submission} ✓` : `${attempt.submission} ✗`,
          )
          .join(" → ");
        lines.push(`- Card ${card.cardIndex + 1}: ${tries}`);
      }
    }
  }
  return lines.join("\n").slice(0, 2000);
}

function isAgentAssigned(task: Task, agentSubject: string): boolean {
  return task.assigner.subject === agentSubject || task.assigner.uri.startsWith("session://");
}

async function dispatchPlayCompletionEvent(
  chatGateway: ChatGateway,
  current: Member,
  task: Task,
): Promise<void> {
  const message = buildPlayCompletionMessage(task);
  const source = `funishments:///play/${encodeURIComponent(task.id)}#completed`;
  if (chatGateway.sendEvent) {
    try {
      await chatGateway.sendEvent(current, message, { source });
    } catch (error) {
      console.error("Failed to dispatch Play completion event to chat gateway:", error);
    }
    return;
  }
  const turnPromise = chatGateway.send(current, message);
  turnPromise.catch((error) => {
    console.error("Failed to dispatch completion to chat gateway:", error);
  });
  await Promise.race([
    turnPromise.catch(() => undefined),
    new Promise((resolveTimer) => setTimeout(resolveTimer, 250)),
  ]);
}

function securityHeaders(nodeEnv: Config["nodeEnv"]): RequestHandler {
  const production = nodeEnv === "production";
  return (_request, response, next) => {
    response.set({
      "Content-Security-Policy": [
        "default-src 'self'",
        "style-src 'self' 'unsafe-inline'",
        "script-src 'self'",
        `img-src 'self' data: ${ROBLOX_CDN_SOURCE}`,
        `connect-src 'self' ${ROBLOX_CDN_SOURCE}`,
        "base-uri 'none'",
        "form-action 'self'",
        "frame-ancestors 'none'",
      ].join("; "),
      "Cross-Origin-Opener-Policy": "same-origin",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
      "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
    });
    if (production) {
      response.set("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
    }
    next();
  };
}

export default function createApp({
  asset,
  chatGateway = new LoopbackChatGateway(),
  config,
  db,
  identityProvider,
  planner,
  skillsDir,
}: {
  asset: Asset;
  chatGateway?: ChatGateway;
  config: Config;
  db: SqlRite;
  identityProvider: IdentityProvider | null;
  planner: Planner;
  skillsDir?: string | null;
}): { app: Express; sessionStore: SqlriteSessionStore } {
  const app = express();
  const production = config.nodeEnv === "production";
  const cookieName = production ? "__Host-funishments" : "funishments.sid";
  const sessionStore = new SqlriteSessionStore({ db });
  const resolvedSkillsDir = skillsDir === undefined ? config.media.skillsDir : skillsDir;
  const schemeCss = readFileSync(resolve(SCHEME_CSS_DIR, `${config.scheme}.css`), "utf8");
  const themeColor = extractThemeColor(schemeCss);
  const manifestTemplate = JSON.parse(readFileSync(MANIFEST_FILE, "utf8")) as Record<
    string,
    unknown
  >;
  const manifestJson = `${JSON.stringify({ ...manifestTemplate, theme_color: themeColor }, null, 2)}\n`;
  const agentSvg =
    config.agent.emoji === null
      ? null
      : buildEmojiAvatarSvg(config.agent.emoji, config.agent.displayName, themeColor);
  const runtimeFingerprint = createHash("sha256")
    .update(`${config.scheme}\0${config.agent.emoji ?? ""}`)
    .digest("hex")
    .slice(0, 8);
  const serviceWorkerJs = loadServiceWorkerSource(runtimeFingerprint);
  planner.setRosterSubjects(config.rosterSubjects);

  app.disable("x-powered-by");
  app.set("trust proxy", "loopback");
  app.set("view engine", "ejs");
  app.set("views", "src");
  app.locals.asset = asset;
  app.locals.agent = config.agent;
  app.locals.themeColor = themeColor;
  app.locals.testAuth = config.testAuth;
  app.locals.rosterSubjects = [...config.rosterSubjects];
  app.use(securityHeaders(config.nodeEnv));

  app.get(["/legal", "/legal/"], (_request, response) => {
    response.redirect(308, LEGAL_DOCUMENT_PATH);
  });
  app.get(LEGAL_DOCUMENT_PATH, (_request, response) => {
    response.set("Cache-Control", production ? "public, max-age=3600" : "no-cache");
    response.render("legal/legal", {
      canonicalUrl: new URL(LEGAL_DOCUMENT_PATH, config.baseUrl).href,
      operatorName: config.legal.operatorName,
      contactEmail: config.legal.contactEmail,
    });
  });

  app.get("/scheme.css", (_request, response) => {
    response.set({
      "Cache-Control": "public, no-cache",
      "Content-Type": "text/css; charset=utf-8",
    });
    response.send(schemeCss);
  });

  app.get("/manifest.webmanifest", (_request, response) => {
    response.set({
      "Cache-Control": "public, no-cache",
      "Content-Type": "application/manifest+json; charset=utf-8",
    });
    response.send(manifestJson);
  });

  if (agentSvg !== null) {
    app.get("/agent.svg", (_request, response) => {
      response.set({
        "Cache-Control": "public, no-cache",
        "Content-Type": "image/svg+xml; charset=utf-8",
      });
      response.send(agentSvg);
    });
  }

  app.get("/service-worker.js", (_request, response) => {
    response.set({
      "Cache-Control": "no-cache",
      "Content-Type": "text/javascript; charset=utf-8",
      "Service-Worker-Allowed": "/",
    });
    response.send(serviceWorkerJs);
  });

  app.use(
    "/assets",
    express.static("dist/assets", {
      index: false,
      maxAge: production ? "1y" : 0,
      immutable: production,
    }),
  );
  app.use(
    express.static("dist", {
      index: false,
      maxAge: production ? "1h" : 0,
      setHeaders(response, path) {
        if (!path.endsWith("service-worker.js")) return;
        response.setHeader("Cache-Control", "no-cache");
        response.setHeader("Service-Worker-Allowed", "/");
      },
    }),
  );

  app.get(EMOJI_DATA_PATH, (_request, response) => {
    response.sendFile(EMOJI_DATA_FILE, {
      cacheControl: true,
      maxAge: production ? "1h" : 0,
    });
  });

  app.get("/healthz", async (_request, response) => {
    const row = await db.healthPing.get<{ ok: number }>();
    if (row?.ok !== 1) throw new Error("Database health probe failed.");
    response.set("Cache-Control", "no-store");
    response.json({ status: "ok" });
  });

  app.all(
    ["/mcp", "/mcp/"],
    createFunishmentsMcpHandler({
      planner,
      sessionSecret: config.sessionSecret,
      skillsDir: resolvedSkillsDir,
    }),
  );

  app.use(express.urlencoded({ extended: false, limit: "32kb" }));
  app.use(
    session({
      name: cookieName,
      secret: config.sessionSecret,
      store: sessionStore,
      resave: false,
      saveUninitialized: false,
      cookie: {
        httpOnly: true,
        sameSite: "lax",
        secure: production,
        path: "/",
        maxAge: 1000 * 60 * 60 * 24 * 30,
      },
    }),
  );
  app.use(issueCsrf);
  app.use((request, response, next) => {
    if (request.method === "POST") return requireCsrf(request, response, next);
    next();
  });

  const auth = new Auth({
    baseUrl: config.baseUrl,
    cookieName,
    identityProvider,
    planner,
    renderPage,
    rosterSubjects: config.rosterSubjects,
    sessionSecret: config.sessionSecret,
    testAuth: config.testAuth,
  });
  app.use(auth.router);

  app.use(async (request, response, next) => {
    if (!request.session.actorSubject) return next();
    try {
      if (request.session.actorSubject === "agent:inspector") {
        response.locals.member = {
          subject: "agent:inspector",
          uri: `session://${planner.agentSessionName}`,
          username: "agent_inspector",
          displayName: "Agent Inspector",
          avatarUrl: "/agent.svg",
        } satisfies Member;
      } else {
        response.locals.member = await planner.member(request.session.actorSubject);
      }
      next();
    } catch (error) {
      if (!(error instanceof NotFoundError)) return next(error);
      delete request.session.actorSubject;
      next();
    }
  });

  const shellPages: Record<string, "task" | "chat" | "play"> = {
    "/": "task",
    "/chat": "chat",
    "/play": "play",
  };

  async function renderShell(
    request: Request,
    response: Response,
    page: "task" | "chat" | "play",
    selectedPlayAlias: string | null = null,
  ): Promise<void> {
    const current = response.locals.member as Member | undefined;
    if (!current) {
      response.redirect(303, "/signin");
      return;
    }
    const refreshMode = request.get("X-Funishments-Refresh");
    const isTaskRefresh = refreshMode === "1";
    const isElicitationRefresh = refreshMode === "elicitations";
    const before = typeof request.query.before === "string" ? request.query.before : null;
    const [items, chat] = await Promise.all([
      isElicitationRefresh ? Promise.resolve([]) : planner.today(current.subject),
      isTaskRefresh
        ? Promise.resolve({ messages: [], nextCursor: null, thinking: false, elicitations: [] })
        : chatGateway.history(current, isElicitationRefresh ? { limit: 1 } : { before }),
    ]);
    const playTasks = items.filter((item) => item.hasPlay && item.occursToday);
    let activePlayTask =
      selectedPlayAlias !== null
        ? (items.find((item) => item.id === selectedPlayAlias && item.hasPlay) ?? null)
        : null;
    if (selectedPlayAlias !== null && !activePlayTask) {
      activePlayTask = await planner.getPlayTask(current.subject, selectedPlayAlias);
    }
    if (!activePlayTask) {
      activePlayTask =
        playTasks.find((item) => item.canPlay && !item.verifiedToday) ??
        playTasks.find((item) => item.canPlay) ??
        playTasks.find((item) => !item.verifiedToday) ??
        playTasks[0] ??
        items.find((item) => item.hasPlay) ??
        null;
    }
    const activePlayPreview =
      activePlayTask && !activePlayTask.canPlay && activePlayTask.content && activePlayTask.play
        ? buildPlayPreview(activePlayTask.content, activePlayTask.play)
        : null;
    if (page === "play" && activePlayTask?.canPlay && activePlayTask.play?.activeCard) {
      await planner.recordPlayCardView(current.subject, activePlayTask.id);
    }
    renderPage(response, "today/today", {
      items,
      chat,
      playTasks,
      activePlayTask,
      activePlayPreview,
      page,
    });
  }

  app.get(["/", "/chat", "/play"], async (request, response) => {
    const queryItemAlias =
      request.path === "/play" && typeof request.query.item === "string"
        ? routeAlias(request.query.item)
        : null;
    await renderShell(request, response, shellPages[request.path] ?? "task", queryItemAlias);
  });

  app.get("/play/:itemId", async (request, response) => {
    await renderShell(request, response, "play", routeAlias(request.params.itemId));
  });

  app.post("/play/:itemId/attempt", async (request, response) => {
    const current = member(response);
    const alias = routeAlias(request.params.itemId);
    const beforeTask = await planner.getPlayTask(current.subject, alias);
    const wasVerified = beforeTask.verifiedToday;
    const updated = await planner.submitPlayAttempt(
      current.subject,
      alias,
      request.body?.submission,
    );
    if (
      isAgentAssigned(updated, config.agent.subject) &&
      !wasVerified &&
      updated.verifiedToday &&
      updated.play?.completed
    ) {
      await dispatchPlayCompletionEvent(chatGateway, current, updated);
    }
    response.redirect(303, `/play/${alias}`);
  });

  app.post("/play/:itemId/reset", async (request, response) => {
    const current = member(response);
    const alias = routeAlias(request.params.itemId);
    await planner.resetPlay(current.subject, alias);
    response.redirect(303, `/play/${alias}`);
  });

  app.get("/chat/messages", async (request, response) => {
    const current = member(response);
    const after = typeof request.query.after === "string" ? request.query.after : null;
    const before = typeof request.query.before === "string" ? request.query.before : null;
    response.set("Cache-Control", "no-store, private");
    response.json(await chatGateway.history(current, { after, before }));
  });

  app.get("/chat/entries", async (request, response) => {
    member(response);
    const target = typeof request.query.target === "string" ? request.query.target.trim() : "";
    if (!target || !(chatGateway instanceof PlurnkChatGateway)) {
      throw new NotFoundError();
    }
    const ifNoneMatch = request.get("If-None-Match")?.trim() || null;
    const entry = await chatGateway.readWorkspaceEntry(target, { ifNoneMatch });
    if (!entry) {
      throw new NotFoundError();
    }
    const headers: Record<string, string> = {
      "Cache-Control": "private, no-cache",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox",
      "X-Content-Type-Options": "nosniff",
      ...(entry.etag ? { ETag: entry.etag } : {}),
    };
    if (entry.status === 304 || etagMatches(ifNoneMatch ?? undefined, entry.etag)) {
      response.set(headers).status(304).end();
      return;
    }
    response.set({
      ...headers,
      "Content-Type": entry.contentType,
    });
    response.send(entry.bytes);
  });

  app.get("/skills/media/:skill/*mediaPath", async (request, response) => {
    member(response);
    const ifNoneMatch = request.get("If-None-Match")?.trim() || null;
    try {
      const file = await readSkillMediaFile(
        request.params.skill,
        request.params.mediaPath,
        resolvedSkillsDir,
      );
      const headers: Record<string, string> = {
        "Cache-Control": "private, max-age=86400",
        "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox",
        ETag: file.etag,
        "X-Content-Type-Options": "nosniff",
      };
      if (etagMatches(ifNoneMatch ?? undefined, file.etag)) {
        response.set(headers).status(304).end();
        return;
      }
      response.set({
        ...headers,
        "Content-Type": file.contentType,
      });
      response.send(file.bytes);
      return;
    } catch (localError) {
      if (chatGateway instanceof PlurnkChatGateway) {
        const skillName =
          typeof request.params.skill === "string" ? request.params.skill.trim() : "";
        const rawMediaPath = request.params.mediaPath;
        const subpath = (
          Array.isArray(rawMediaPath)
            ? rawMediaPath.join("/")
            : typeof rawMediaPath === "string"
              ? rawMediaPath
              : ""
        )
          .trim()
          .replace(/^\/+/u, "");
        if (skillName && subpath && !subpath.includes("..")) {
          const remote = await chatGateway.readWorkspaceEntry(`skill://${skillName}/${subpath}`, {
            ifNoneMatch,
          });
          if (remote) {
            const headers: Record<string, string> = {
              "Cache-Control": "private, max-age=86400",
              "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox",
              "X-Content-Type-Options": "nosniff",
              ...(remote.etag ? { ETag: remote.etag } : {}),
            };
            if (remote.status === 304 || etagMatches(ifNoneMatch ?? undefined, remote.etag)) {
              response.set(headers).status(304).end();
              return;
            }
            response.set({
              ...headers,
              "Content-Type": remote.contentType,
            });
            response.send(remote.bytes);
            return;
          }
        }
      }
      throw localError;
    }
  });

  app.get("/chat/stream", async (request, response) => {
    const current = member(response);
    const after =
      request.get("Last-Event-ID")?.trim() ||
      (typeof request.query.after === "string" ? request.query.after.trim() : null);
    response.set({
      "Cache-Control": "no-cache, no-store, no-transform, private",
      "Content-Type": "text/event-stream; charset=utf-8",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    response.flushHeaders();
    response.write("retry: 2000\n: connected\n\n");
    const writeMessage = (message: ChatMessage): void => {
      if (!response.writableEnded) {
        const eventId = message.cursor ?? message.id;
        response.write(`id: ${eventId}\nevent: message\ndata: ${JSON.stringify(message)}\n\n`);
      }
    };
    const writeState = (state: { thinking: boolean }): void => {
      if (!response.writableEnded) {
        response.write(`event: state\ndata: ${JSON.stringify(state)}\n\n`);
      }
    };
    const writeElicitation = (elicitation: ChatElicitation): void => {
      if (!response.writableEnded) {
        response.write(`event: elicitation\ndata: ${JSON.stringify(elicitation)}\n\n`);
      }
    };
    const writeElicitationSettled = (settled: { id: string }): void => {
      if (!response.writableEnded) {
        response.write(`event: elicitation_settled\ndata: ${JSON.stringify(settled)}\n\n`);
      }
    };
    const writeSchedule = (): void => {
      if (!response.writableEnded) {
        response.write('event: schedule\ndata: {"refresh":true}\n\n');
      }
    };
    const unsubscribe = chatGateway.subscribeEvents
      ? chatGateway.subscribeEvents(current, {
          onMessage: writeMessage,
          onState: writeState,
          onElicitation: writeElicitation,
          onElicitationSettled: writeElicitationSettled,
        })
      : chatGateway.subscribe(current, writeMessage);
    const unsubscribeSchedule = planner.watchSchedules(writeSchedule);
    const heartbeat = setInterval(() => {
      if (!response.writableEnded) response.write(": heartbeat\n\n");
    }, 20_000);
    heartbeat.unref();
    request.on("close", () => {
      clearInterval(heartbeat);
      unsubscribeSchedule();
      unsubscribe();
    });
    if (after) {
      const replay = await chatGateway.history(current, { after });
      for (const message of replay.messages) {
        writeMessage(message);
      }
    }
  });

  app.post("/chat/elicitations/:elicitationId", async (request, response) => {
    const current = member(response);
    if (!chatGateway.resolveElicitation) {
      throw new NotFoundError();
    }
    const rawId =
      typeof request.params.elicitationId === "string" ? request.params.elicitationId.trim() : "";
    if (!rawId) {
      throw new NotFoundError();
    }
    const bodyRecord =
      request.body && typeof request.body === "object" && !Array.isArray(request.body)
        ? (request.body as Record<string, unknown>)
        : {};
    const resolved = await chatGateway.resolveElicitation(current, rawId, bodyRecord);
    if (request.accepts(["html", "json"]) === "json") {
      response.status(200).json(resolved);
      return;
    }
    if (resolved.action === "accept") {
      await waitForActorTurnIdle(chatGateway, current);
    }
    response.redirect(303, "/chat");
  });

  app.post("/chat", async (request, response) => {
    const current = member(response);
    const after = typeof request.body?.after === "string" ? request.body.after.trim() : null;
    const turn = await chatGateway.send(current, request.body?.message);
    if (request.accepts(["html", "json"]) === "json") {
      const messages = after
        ? (await chatGateway.history(current, { after })).messages
        : (turn.messages ?? [turn.memberMessage, turn.avatarMessage]);
      response.status(201).json({ ...turn, messages });
      return;
    }
    response.redirect(303, "/chat");
  });

  app.get("/items/recurrence-preview", (request, response) => {
    member(response);
    response.set("Cache-Control", "no-store, private");
    const { startsOn, recurrence } = parseRecurrenceFields(request.query);
    const rrule = Recurrence.build(recurrence, startsOn);
    response.json(Recurrence.preview({ startsOn, rrule }, startsOn, 3));
  });

  app.get("/items/new", async (_request, response) => {
    const current = member(response);
    const startsOn = planner.todayDate;
    const emoji = randomEmoji();
    renderPage(response, "items/form", {
      title: "New funishment",
      action: "/items",
      deleteAction: null,
      members: await planner.assignableMembers(),
      item: {
        id: null,
        emoji,
        title: "",
        note: null,
        assigneeSubject: current.subject,
        startsOn,
        rrule: null,
        sticky: false,
      },
      recurrence: Recurrence.toInput({ startsOn, rrule: null }),
      recurrencePreview: "",
      minimumDate: startsOn,
    });
  });

  app.post("/items", async (request, response) => {
    const current = member(response);
    await planner.createItem(current.subject, parseItemForm(request.body));
    response.redirect(303, "/");
  });

  app.get("/items/:itemId/edit", async (request, response) => {
    const current = member(response);
    const item = await planner.itemForAssigner(current.subject, routeAlias(request.params.itemId));
    const previewFrom =
      // biome-ignore lint/complexity/useMathMinMax: ISO calendar dates compare lexicographically as strings.
      item.startsOn > planner.todayDate ? item.startsOn : planner.todayDate;
    renderPage(response, "items/form", {
      title: "Edit funishment",
      action: `/items/${item.id}`,
      deleteAction: `/items/${item.id}/delete`,
      members: await planner.assignableMembers(),
      item,
      recurrence: item.recurrence,
      recurrencePreview:
        item.recurrence.repeat === "once" || item.recurrence.repeat === "single-day"
          ? ""
          : Recurrence.preview(item, previewFrom, 3).summary,
      // biome-ignore lint/complexity/useMathMinMax: ISO calendar dates compare lexicographically as strings.
      minimumDate: item.startsOn < planner.todayDate ? item.startsOn : planner.todayDate,
    });
  });

  app.get("/items/:itemId", async (request, response) => {
    const current = member(response);
    const item = await planner.getTaskForMember(current.subject, routeAlias(request.params.itemId));
    renderPage(response, "items/detail", {
      title: item.title,
      item,
    });
  });

  app.post("/items/:itemId", async (request, response) => {
    const current = member(response);
    await planner.updateItem(
      current.subject,
      routeAlias(request.params.itemId),
      parseItemForm(request.body),
    );
    response.redirect(303, "/");
  });

  app.post("/items/:itemId/delete", async (request, response) => {
    const current = member(response);
    await planner.deleteItem(current.subject, routeAlias(request.params.itemId));
    response.redirect(303, "/");
  });

  app.post("/items/:itemId/submit", async (request, response) => {
    const current = member(response);
    const alias = routeAlias(request.params.itemId);
    await planner.submitToday(current.subject, alias);
    response.redirect(303, "/");
  });

  app.post("/items/:itemId/unsubmit", async (request, response) => {
    const current = member(response);
    const alias = routeAlias(request.params.itemId);
    await planner.unsubmitToday(current.subject, alias);
    response.redirect(303, "/");
  });

  app.post("/items/:itemId/complete", async (request, response) => {
    const current = member(response);
    await planner.completeToday(current.subject, routeAlias(request.params.itemId));
    response.redirect(303, "/");
  });

  app.post("/items/:itemId/uncomplete", async (request, response) => {
    const current = member(response);
    const alias = routeAlias(request.params.itemId);
    await planner.uncompleteToday(current.subject, alias);
    response.redirect(303, "/");
  });

  app.use((_request, response) => {
    response.status(404);
    renderPage(response, "errors/error", {
      title: "Not found",
      heading: "Not found",
      message: "That page does not exist.",
    });
  });

  app.use((error: unknown, request: Request, response: Response, next: NextFunction) => {
    if (response.headersSent) {
      next(error);
      return;
    }
    const status = error instanceof AppError ? error.status : 500;
    const message =
      error instanceof AppError
        ? error.message
        : "The application could not complete that request.";
    if (!(error instanceof AppError)) console.error(error);
    response.status(status);
    if (request.accepts(["html", "json"]) === "json") {
      response.json({ error: error instanceof AppError ? error.code : "INTERNAL_ERROR", message });
      return;
    }
    renderPage(response, "errors/error", {
      title: status === 500 ? "Application error" : "Request error",
      heading: status === 500 ? "Application error" : "Request error",
      message,
    });
  });

  return { app, sessionStore };
}
