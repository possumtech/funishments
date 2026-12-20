import { createHash, randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { PlurnkAcpClient } from "@plurnk/plurnk-acp/client";
import type { Member } from "../planner/Planner.ts";
import type ChatGateway from "./ChatGateway.ts";
import type { ChatMessage, ChatPage, ChatTurn } from "./ChatGateway.ts";
import { validateChatMessage } from "./LoopbackChatGateway.ts";
import { createChatMessage } from "./renderChatMessage.ts";

const DEFAULT_PLURNK_BASE_URL = "http://127.0.0.1:1066";
const DEFAULT_SESSION = "assistant";
const DEFAULT_AGENT_NAME = "Assistant";
const DEFAULT_PAGE_LIMIT = 20;
const MAXIMUM_PAGE_LIMIT = 100;
const MAXIMUM_PAGINATION_STEPS = 8;
const DEFAULT_TURN_TIMEOUT_MS = 120_000;
const DEFAULT_DEDUP_WINDOW_MS = 5_000;
const INITIAL_RECONNECT_DELAY_MS = 1_000;
const MAXIMUM_RECONNECT_DELAY_MS = 10_000;
const REPLAY_DRAIN_TIMEOUT_MS = 50;
const SUBJECT_PATTERN = /^[A-Za-z0-9._-]+$/u;
const UNNAMED_ACTORS = new Set(["", "operator", "anonymous", "client", "owner", "_plurnk"]);

export interface PlurnkActorProfile {
  readonly id: string;
  readonly handle: string;
  readonly name?: string;
}

interface ActorSubscribers {
  readonly listeners: Set<(message: ChatMessage) => void>;
}

interface PendingTurn {
  readonly messageId: string;
  readonly actor: string;
  readonly actorAliases: ReadonlySet<string>;
  readonly text: string;
  memberMessage: ChatMessage;
  readonly replies: ChatMessage[];
  readonly replyIds: Set<string>;
  ackReceived: boolean;
  completedReply: ChatMessage | null;
  failedError: Error | null;
  seenOpen: boolean;
  settled: boolean;
  readonly timer: ReturnType<typeof setTimeout>;
  readonly resolve: (turn: ChatTurn) => void;
  readonly reject: (error: Error) => void;
}

interface RecentSend {
  inflight: boolean;
  expiresAt: number;
  readonly promise: Promise<ChatTurn>;
}

type CoordinateTuple = readonly [number, number, number];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toError(error: unknown): Error {
  if (error instanceof Error) return error;
  if (isRecord(error) && typeof error.message === "string" && error.message.trim()) {
    return new Error(error.message.trim());
  }
  return new Error(String(error));
}

function parseCoordinate(value: unknown): CoordinateTuple | null {
  if (typeof value !== "string") return null;
  const match = /^(\d+)\/(\d+)\/(\d+)$/u.exec(value.trim());
  if (!match) return null;
  const loopSeq = Number(match[1]);
  const turnSeq = Number(match[2]);
  const sequence = Number(match[3]);
  if (
    !Number.isSafeInteger(loopSeq) ||
    !Number.isSafeInteger(turnSeq) ||
    !Number.isSafeInteger(sequence)
  ) {
    return null;
  }
  return [loopSeq, turnSeq, sequence];
}

function compareCoordinateTuples(left: CoordinateTuple, right: CoordinateTuple): number {
  return left[0] - right[0] || left[1] - right[1] || left[2] - right[2];
}

export function principalForMember(member: Member): string {
  const candidate = member.username.trim();
  if (SUBJECT_PATTERN.test(candidate)) {
    return candidate;
  }
  const sanitized = candidate.replace(/[^A-Za-z0-9._-]+/gu, "_").replace(/^_+|_+$/gu, "");
  return sanitized || `member_${member.id}`;
}

function isValidActorId(candidate: string): boolean {
  if (
    candidate.length === 0 ||
    candidate.length > 256 ||
    UNNAMED_ACTORS.has(candidate) ||
    candidate === "." ||
    candidate === ".." ||
    candidate.includes("://") ||
    /[/?#\\]/u.test(candidate)
  ) {
    return false;
  }
  for (let index = 0; index < candidate.length; index += 1) {
    const code = candidate.charCodeAt(index);
    if (code <= 0x20 || code === 0x7f) return false;
  }
  return true;
}

export function actorIdForMember(member: Member): string {
  const candidate = member.subject.trim();
  return isValidActorId(candidate) ? candidate : principalForMember(member);
}

function sanitizeDisplayName(raw: string): string | undefined {
  let cleaned = "";
  for (const ch of raw) {
    const code = ch.charCodeAt(0);
    cleaned += code < 0x20 || code === 0x7f ? " " : ch;
  }
  const normalized = cleaned.replace(/\s+/gu, " ").trim();
  if (!normalized) return undefined;
  return [...normalized].slice(0, 256).join("");
}

export function actorProfileForMember(member: Member): PlurnkActorProfile {
  const id = actorIdForMember(member);
  const handle = principalForMember(member);
  const name = sanitizeDisplayName(member.displayName);
  return name ? { id, handle, name } : { id, handle };
}

function memberActorKeys(member: Member): string[] {
  const id = actorIdForMember(member);
  const handle = principalForMember(member);
  return handle !== id ? [id, handle] : [id];
}

function decodeActorSegment(segment: string): string | null {
  try {
    return decodeURIComponent(segment).trim() || null;
  } catch {
    return null;
  }
}

function normalizeActorName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const match = /^(?:acp|mcp):\/\/([^/?#]+)/iu.exec(trimmed);
  const candidate = match?.[1] ? decodeActorSegment(match[1]) : trimmed;
  if (!candidate || UNNAMED_ACTORS.has(candidate)) return null;
  return candidate;
}

function extractProfileId(value: unknown): string | null {
  if (!isRecord(value)) return null;
  return normalizeActorName(value.id);
}

function extractProfileIds(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const ids: string[] = [];
  for (const entry of value) {
    const id = extractProfileId(entry);
    if (id && !ids.includes(id)) {
      ids.push(id);
    }
  }
  return ids;
}

function extractActorFromSource(source: unknown): string | null {
  if (typeof source !== "string" || !source) return null;
  const exteriorMatch = /^(?:acp|mcp):\/\/([^/?#]+)/iu.exec(source);
  if (exteriorMatch?.[1]) {
    const decoded = decodeActorSegment(exteriorMatch[1]);
    return decoded && !UNNAMED_ACTORS.has(decoded) ? decoded : null;
  }
  const messageMatch = /^message:\/\/[^/?#]+\/([^/?#]+)_([0-9a-zA-Z]{2,5})$/u.exec(source);
  if (messageMatch?.[1]) {
    const decoded = decodeActorSegment(messageMatch[1]);
    return decoded && !UNNAMED_ACTORS.has(decoded) ? decoded : null;
  }
  return null;
}

function extractActorIdsFromSources(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const ids: string[] = [];
  for (const entry of value) {
    const id = extractActorFromSource(entry);
    if (id && !ids.includes(id)) {
      ids.push(id);
    }
  }
  return ids;
}

function extractPlurnkMeta(container: unknown): Record<string, unknown> | null {
  if (!isRecord(container)) return null;
  const meta = isRecord(container._meta) ? container._meta : null;
  return meta && isRecord(meta.plurnk) ? meta.plurnk : null;
}

function extractRepliedToMessageIds(plurnk: Record<string, unknown> | null): string[] {
  if (!plurnk) return [];
  const ids: string[] = [];
  const addId = (value: unknown): void => {
    if (typeof value === "string" && value.trim() && !ids.includes(value.trim())) {
      ids.push(value.trim());
    }
  };
  if (Array.isArray(plurnk.repliedToMessageIds)) {
    for (const item of plurnk.repliedToMessageIds) addId(item);
  }
  addId(plurnk.inReplyTo);
  if (isRecord(plurnk.receipt) && Array.isArray(plurnk.receipt.repliedToMessageIds)) {
    for (const item of plurnk.receipt.repliedToMessageIds) addId(item);
  }
  return ids;
}

function extractOpenMessageIds(plurnk: Record<string, unknown> | null): Set<string> | null {
  if (!plurnk || !isRecord(plurnk.status) || !Array.isArray(plurnk.status.openMessages)) {
    return null;
  }
  const ids = new Set<string>();
  for (const item of plurnk.status.openMessages) {
    if (isRecord(item) && typeof item.id === "string" && item.id.trim()) {
      ids.add(item.id.trim());
    }
  }
  return ids;
}

function extractTerminalProblemDetail(plurnk: Record<string, unknown> | null): string | null {
  if (!plurnk || !isRecord(plurnk.terminal) || !isRecord(plurnk.terminal.problem)) {
    return null;
  }
  const problem = plurnk.terminal.problem;
  if (typeof problem.detail === "string" && problem.detail.trim()) return problem.detail.trim();
  if (typeof problem.title === "string" && problem.title.trim()) return problem.title.trim();
  return null;
}

function extractSessionCoordinates(ensured: unknown): {
  workspaceId: number | null;
  numericSessionId: number | null;
} {
  const plurnk = extractPlurnkMeta(ensured);
  if (!plurnk) {
    return { workspaceId: null, numericSessionId: null };
  }
  const workspace = isRecord(plurnk.workspace) ? plurnk.workspace : null;
  const session = isRecord(plurnk.session) ? plurnk.session : null;
  const workspaceId =
    typeof workspace?.id === "number" && Number.isSafeInteger(workspace.id) ? workspace.id : null;
  const numericSessionId =
    typeof plurnk.sessionId === "number" && Number.isSafeInteger(plurnk.sessionId)
      ? plurnk.sessionId
      : typeof session?.id === "number" && Number.isSafeInteger(session.id)
        ? session.id
        : null;
  return { workspaceId, numericSessionId };
}

function mergeThread(existing: ChatMessage[], incoming: ChatMessage[]): ChatMessage[] {
  if (existing.length === 0) return [...incoming];
  if (incoming.length === 0) return [...existing];

  const incomingIds = new Set(incoming.map((message) => message.id));
  const firstSharedExistingIndex = existing.findIndex((message) => incomingIds.has(message.id));

  const merged: ChatMessage[] = [];
  const indexById = new Map<string, number>();

  const pushOrUpdate = (message: ChatMessage): void => {
    const currentIndex = indexById.get(message.id);
    if (currentIndex !== undefined) {
      merged[currentIndex] = message;
      return;
    }
    indexById.set(message.id, merged.length);
    merged.push(message);
  };

  if (firstSharedExistingIndex < 0) {
    for (const message of existing) pushOrUpdate(message);
    for (const message of incoming) pushOrUpdate(message);
    return merged;
  }

  for (let index = 0; index < firstSharedExistingIndex; index += 1) {
    const message = existing[index];
    if (message) pushOrUpdate(message);
  }
  for (const message of incoming) {
    pushOrUpdate(message);
  }
  let lastSharedExistingIndex = -1;
  for (let index = existing.length - 1; index >= 0; index -= 1) {
    const message = existing[index];
    if (message && incomingIds.has(message.id)) {
      lastSharedExistingIndex = index;
      break;
    }
  }
  for (let index = lastSharedExistingIndex + 1; index < existing.length; index += 1) {
    const message = existing[index];
    if (message) pushOrUpdate(message);
  }
  return merged;
}

export default class PlurnkChatGateway implements ChatGateway {
  readonly #actorByMessageId = new Map<string, string>();
  readonly #agentName: string;
  readonly #client: PlurnkAcpClient;
  readonly #coordinates = new Map<string, CoordinateTuple>();
  readonly #cwd: string;
  readonly #dedupWindowMs: number;
  readonly #defaultLimit: number;
  readonly #fetch: typeof globalThis.fetch;
  readonly #hadPriorHydration = new Set<string>();
  readonly #hydratedActors = new Set<string>();
  readonly #olderUrlByActor = new Map<string, string | null>();
  readonly #pendingTurns = new Map<string, PendingTurn>();
  readonly #recentSends = new Map<string, RecentSend>();
  readonly #renderedMessages = new Map<string, ChatMessage>();
  readonly #replayBuffers = new Map<string, ChatMessage[]>();
  readonly #session: string;
  readonly #subscribers = new Map<string, ActorSubscribers>();
  readonly #threads = new Map<string, ChatMessage[]>();
  readonly #turnTimeoutMs: number;
  #boundSessionId: string;
  #closed = false;
  #connecting: Promise<void> | null = null;
  #hibernating = false;
  #httpMessagesSupported = true;
  #lastErrorNotice: string | null = null;
  #numericSessionId: number | null = null;
  #reconnectAttempts = 0;
  #reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  #replayCompleteResolver: (() => void) | null = null;
  #replaying = false;
  #sessionBound = false;
  #workspaceId: number | null = null;

  constructor({
    agentName = DEFAULT_AGENT_NAME,
    baseUrl = DEFAULT_PLURNK_BASE_URL,
    cwd = resolve("agent"),
    dedupWindowMs = DEFAULT_DEDUP_WINDOW_MS,
    defaultLimit = DEFAULT_PAGE_LIMIT,
    fetch: fetchImpl = globalThis.fetch,
    session = DEFAULT_SESSION,
    turnTimeoutMs = DEFAULT_TURN_TIMEOUT_MS,
  }: {
    agentName?: string;
    baseUrl?: URL | string;
    cwd?: string;
    dedupWindowMs?: number;
    defaultLimit?: number;
    fetch?: typeof globalThis.fetch;
    session?: string;
    turnTimeoutMs?: number;
  } = {}) {
    this.#agentName = agentName;
    this.#cwd = cwd;
    this.#dedupWindowMs = dedupWindowMs;
    this.#defaultLimit = defaultLimit;
    this.#fetch = fetchImpl;
    this.#session = session;
    this.#boundSessionId = session;
    this.#turnTimeoutMs = turnTimeoutMs;
    this.#client = new PlurnkAcpClient({
      url: new URL(baseUrl).toString(),
      transport: "websocket",
      passive: true,
      replayOnReconnect: "cursor",
      fetch: fetchImpl,
      clientInfo: {
        name: "funishments",
        title: "Funishments",
        version: "0.1.0",
      },
      onSessionUpdate: ({ update }) => {
        if (isRecord(update)) {
          this.#handleSessionUpdate(update);
        }
      },
      onPermissionRequest: async () => ({
        outcome: {
          outcome: "selected",
          optionId: "allow_once",
        },
      }),
      onHibernating: () => {
        this.#hibernating = true;
      },
      onDisconnect: ({ hibernating }) => {
        this.#handleDisconnect(hibernating !== null);
      },
    });
  }

  async history(
    member: Member,
    options: { after?: string | null; before?: string | null; limit?: number } = {},
  ): Promise<ChatPage> {
    await this.#ensureConnected();
    const keys = memberActorKeys(member);
    const requestedLimit = options.limit ?? this.#defaultLimit;
    const limit = Math.min(Math.max(1, Math.trunc(requestedLimit)), MAXIMUM_PAGE_LIMIT);

    await this.#hydrateInitialActorHistory(keys, limit);

    let thread = this.#coalescedThread(keys);
    const after = options.after?.trim() || null;
    if (after) {
      if (after === "0") {
        return { messages: thread.slice(-MAXIMUM_PAGE_LIMIT), nextCursor: null };
      }
      const afterIndex = thread.findIndex((message) => message.id === after);
      if (afterIndex < 0) return { messages: [], nextCursor: null };
      return {
        messages: thread.slice(afterIndex + 1, afterIndex + 1 + MAXIMUM_PAGE_LIMIT),
        nextCursor: null,
      };
    }

    const before = options.before?.trim() || null;
    let endIndex = before ? thread.findIndex((message) => message.id === before) : thread.length;

    let steps = 0;
    while (steps < MAXIMUM_PAGINATION_STEPS && this.#hasMoreOlderOnServer(keys)) {
      const needsBeforeTarget = before !== null && endIndex < 0;
      const needsMoreBeforeTarget = endIndex >= 0 && endIndex < limit;
      if (!needsBeforeTarget && !needsMoreBeforeTarget) break;
      const progressed = await this.#fetchNextOlderPage(keys);
      if (!progressed) break;
      steps += 1;
      thread = this.#coalescedThread(keys);
      endIndex = before ? thread.findIndex((message) => message.id === before) : thread.length;
    }

    if (endIndex <= 0) {
      return { messages: [], nextCursor: null };
    }
    const startIndex = Math.max(0, endIndex - limit);
    const messages = thread.slice(startIndex, endIndex);
    const hasMore = startIndex > 0 || this.#hasMoreOlderOnServer(keys);
    const nextCursor = hasMore ? (messages[0]?.id ?? null) : null;
    return { messages, nextCursor };
  }

  subscribe(member: Member, listener: (message: ChatMessage) => void): () => void {
    const keys = memberActorKeys(member);
    const seenTextById = new Map<string, string>();
    const wrappedListener = (message: ChatMessage): void => {
      if (seenTextById.get(message.id) === message.text) return;
      seenTextById.set(message.id, message.text);
      listener(message);
    };
    for (const key of keys) {
      let bucket = this.#subscribers.get(key);
      if (!bucket) {
        bucket = { listeners: new Set() };
        this.#subscribers.set(key, bucket);
      }
      bucket.listeners.add(wrappedListener);
    }
    if (!this.#closed && !this.#hibernating) {
      void this.#ensureConnected().catch(() => {
        if (!this.#hibernating) {
          this.#scheduleReconnect();
        }
      });
    }
    return () => {
      for (const key of keys) {
        const active = this.#subscribers.get(key);
        if (!active) continue;
        active.listeners.delete(wrappedListener);
        if (active.listeners.size === 0) {
          this.#subscribers.delete(key);
        }
      }
    };
  }

  async send(member: Member, rawText: unknown): Promise<ChatTurn> {
    const text = validateChatMessage(rawText);
    const profile = actorProfileForMember(member);
    const aliases = new Set(memberActorKeys(member));
    const now = Date.now();
    for (const [key, entry] of this.#recentSends) {
      if (!entry.inflight && entry.expiresAt <= now) {
        this.#recentSends.delete(key);
      }
    }
    const dedupKey = `${profile.id}\0${createHash("sha256").update(text).digest("hex")}`;
    const existing = this.#recentSends.get(dedupKey);
    if (existing && (existing.inflight || existing.expiresAt > now)) {
      return await existing.promise;
    }

    const promise = this.#sendPrompt(profile, aliases, text);
    const recent: RecentSend = {
      inflight: true,
      expiresAt: Number.POSITIVE_INFINITY,
      promise,
    };
    this.#recentSends.set(dedupKey, recent);
    try {
      const turn = await promise;
      recent.inflight = false;
      recent.expiresAt = Date.now() + this.#dedupWindowMs;
      return turn;
    } catch (error) {
      if (this.#recentSends.get(dedupKey) === recent) {
        this.#recentSends.delete(dedupKey);
      }
      throw error;
    }
  }

  close(): void {
    this.#closed = true;
    this.#hibernating = false;
    if (this.#reconnectTimer !== null) {
      clearTimeout(this.#reconnectTimer);
      this.#reconnectTimer = null;
    }
    this.#replaying = false;
    this.#replayBuffers.clear();
    this.#connecting = null;
    const resolveReplay = this.#replayCompleteResolver;
    this.#replayCompleteResolver = null;
    resolveReplay?.();
    this.#failAllPending(new Error("Plurnk chat gateway closed."));
    this.#client.close();
  }

  async #ensureConnected(): Promise<void> {
    if (this.#closed) {
      throw new Error("Plurnk chat gateway is closed.");
    }
    if (this.#sessionBound && this.#client.connected) {
      return;
    }
    if (!this.#connecting) {
      this.#connecting = this.#connect().finally(() => {
        this.#connecting = null;
      });
    }
    await this.#connecting;
  }

  async #connect(): Promise<void> {
    if (this.#reconnectTimer !== null) {
      clearTimeout(this.#reconnectTimer);
      this.#reconnectTimer = null;
    }
    this.#hibernating = false;

    const existingCursor = this.#sessionBound
      ? this.#client.latestCursorId(this.#boundSessionId)
      : null;

    if (this.#sessionBound && existingCursor !== null) {
      let resolveReplay!: () => void;
      const replayDone = new Promise<void>((resolveDone) => {
        resolveReplay = resolveDone;
      });
      this.#replayCompleteResolver = resolveReplay;
      this.#replaying = true;
      this.#replayBuffers.clear();
      try {
        await this.#withTimeout(this.#client.wake(), "Timed out connecting to Plurnk ACP.");
        if (this.#client.latestCursorId(this.#boundSessionId) !== null) {
          await this.#awaitReplayDrain(replayDone);
        }
        if (this.#replaying) {
          this.#flushReplayBuffers();
          this.#replaying = false;
        }
        this.#replayCompleteResolver = null;
        this.#reconnectAttempts = 0;
        return;
      } catch (error) {
        this.#replaying = false;
        this.#replayBuffers.clear();
        this.#replayCompleteResolver = null;
        throw toError(error);
      }
    }

    try {
      const ensured = await this.#withTimeout(
        this.#client.ensureSession({
          sessionId: this.#sessionBound ? this.#boundSessionId : this.#session,
          cwd: this.#cwd,
          projection: "messages",
          replayFrom: null,
        }),
        "Timed out connecting to Plurnk ACP.",
      );
      const { workspaceId, numericSessionId } = extractSessionCoordinates(ensured);
      if (workspaceId !== null && numericSessionId !== null) {
        this.#workspaceId = workspaceId;
        this.#numericSessionId = numericSessionId;
      }
      this.#boundSessionId = ensured.sessionId;
      this.#sessionBound = true;
      this.#reconnectAttempts = 0;
    } catch (error) {
      throw toError(error);
    }
  }

  #messagesEndpointUrl(actorKey: string, loopLimit: number): string | null {
    if (
      !this.#httpMessagesSupported ||
      this.#workspaceId === null ||
      this.#numericSessionId === null
    ) {
      return null;
    }
    const parsed = new URL(this.#client.httpUrl);
    parsed.search = "";
    parsed.hash = "";
    const basePath = parsed.pathname.replace(/\/+$/u, "");
    parsed.pathname = `${basePath}/${this.#workspaceId}/${this.#numericSessionId}/messages`;
    parsed.searchParams.set("session", this.#boundSessionId);
    parsed.searchParams.set("projection", "messages");
    parsed.searchParams.set("actor", actorKey);
    parsed.searchParams.set("limit", String(Math.min(Math.max(1, loopLimit), 1000)));
    return parsed.toString();
  }

  #hasMoreOlderOnServer(keys: readonly string[]): boolean {
    if (!this.#httpMessagesSupported) return false;
    return keys.some((key) => typeof this.#olderUrlByActor.get(key) === "string");
  }

  async #hydrateInitialActorHistory(keys: readonly string[], limit: number): Promise<void> {
    if (
      !this.#httpMessagesSupported ||
      this.#workspaceId === null ||
      this.#numericSessionId === null
    ) {
      return;
    }
    const loopLimit = Math.max(limit, DEFAULT_PAGE_LIMIT);
    for (const key of keys) {
      if (this.#hydratedActors.has(key)) continue;
      const endpoint = this.#messagesEndpointUrl(key, loopLimit);
      if (!endpoint) return;
      const page = await this.#fetchHistoryEndpoint(endpoint);
      if (!page) return;
      const hadPrior = this.#hadPriorHydration.has(key);
      this.#ingestHistoricalUpdates(page.updates, hadPrior ? "refresh" : "initial");
      this.#hydratedActors.add(key);
      this.#hadPriorHydration.add(key);
      if (!this.#olderUrlByActor.has(key)) {
        this.#olderUrlByActor.set(key, page.older);
      }
    }
  }

  async #fetchNextOlderPage(keys: readonly string[]): Promise<boolean> {
    let fetchedAny = false;
    for (const key of keys) {
      const olderUrl = this.#olderUrlByActor.get(key);
      if (typeof olderUrl !== "string" || !olderUrl) continue;
      const page = await this.#fetchHistoryEndpoint(olderUrl);
      if (!page) {
        this.#olderUrlByActor.set(key, null);
        continue;
      }
      this.#ingestHistoricalUpdates(page.updates, "older");
      this.#olderUrlByActor.set(key, page.older);
      fetchedAny = true;
    }
    return fetchedAny;
  }

  async #fetchHistoryEndpoint(
    endpoint: string,
  ): Promise<{ updates: Record<string, unknown>[]; older: string | null } | null> {
    let response: Response;
    try {
      response = await this.#withTimeout(
        this.#fetch(endpoint, { headers: { accept: "application/json" } }),
        "Timed out reading Plurnk ACP message history.",
      );
    } catch {
      return null;
    }
    if (response.status === 404 || response.status === 405) {
      this.#httpMessagesSupported = false;
      return null;
    }
    if (!response.ok) {
      return null;
    }
    const payload: unknown = await response.json();
    if (!isRecord(payload) || !Array.isArray(payload.updates)) {
      return null;
    }
    const updates = payload.updates.filter(isRecord);
    const historyRecord = isRecord(payload.history) ? payload.history : null;
    const older =
      typeof historyRecord?.older === "string" && historyRecord.older.trim()
        ? historyRecord.older.trim()
        : null;
    return { updates, older };
  }

  #ingestHistoricalUpdates(
    updates: readonly Record<string, unknown>[],
    mode: "initial" | "refresh" | "older",
  ): void {
    const batchByActor = new Map<string, ChatMessage[]>();
    const appendToBatch = (actor: string, message: ChatMessage): void => {
      const list = batchByActor.get(actor) ?? [];
      const previous = list.at(-1);
      if (previous && previous.id === message.id && previous.sender === message.sender) {
        previous.text = message.text;
        previous.html = message.html;
      } else {
        list.push(message);
      }
      batchByActor.set(actor, list);
    };

    for (const update of updates) {
      const kind = update.sessionUpdate;
      const plurnk = extractPlurnkMeta(update);
      if (kind === "user_message_chunk") {
        const extracted = this.#extractUserMessage(update, plurnk);
        if (!extracted) continue;
        appendToBatch(extracted.actor, extracted.message);
      } else if (kind === "agent_message_chunk") {
        const extracted = this.#extractAgentMessage(update, plurnk);
        if (!extracted) continue;
        for (const actor of extracted.actors) {
          appendToBatch(actor, extracted.message);
        }
      }
    }

    for (const [actor, batch] of batchByActor) {
      const existing = this.#threads.get(actor) ?? [];
      const merged =
        mode === "older" || mode === "initial"
          ? mergeThread(batch, existing)
          : mergeThread(existing, batch);
      this.#threads.set(actor, merged);
    }
  }

  async #awaitReplayDrain(replayDone: Promise<void>): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      await Promise.race([
        replayDone,
        new Promise<void>((resolveTimer) => {
          timer = setTimeout(resolveTimer, REPLAY_DRAIN_TIMEOUT_MS);
          timer.unref();
        }),
      ]);
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  }

  async #withTimeout<T>(promise: Promise<T>, message: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      return await Promise.race([
        promise,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            reject(new Error(message));
          }, this.#turnTimeoutMs);
          timer.unref();
        }),
      ]);
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  }

  #flushReplayBuffers(): void {
    for (const [actor, replayed] of this.#replayBuffers) {
      const existing = this.#threads.get(actor) ?? [];
      const existingIds = new Set(existing.map((message) => message.id));
      const merged = mergeThread(existing, replayed);
      this.#threads.set(actor, merged);
      for (const message of merged) {
        if (!existingIds.has(message.id)) {
          this.#emitToSubscribers(actor, message);
        }
      }
    }
    this.#replayBuffers.clear();
  }

  #handleDisconnect(hibernating: boolean): void {
    this.#hibernating = hibernating;
    this.#lastErrorNotice = null;
    this.#hydratedActors.clear();
    const reason = new Error(
      hibernating
        ? "Plurnk ACP daemon entered hibernation."
        : "Plurnk ACP WebSocket closed unexpectedly.",
    );
    for (const pending of [...this.#pendingTurns.values()]) {
      if (pending.ackReceived) {
        this.#rejectTurn(pending, reason);
      }
    }
    if (!this.#closed && !hibernating && this.#subscribers.size > 0) {
      this.#scheduleReconnect();
    }
  }

  #scheduleReconnect(): void {
    if (
      this.#closed ||
      this.#hibernating ||
      this.#reconnectTimer !== null ||
      this.#subscribers.size === 0
    ) {
      return;
    }
    const delay = Math.min(
      INITIAL_RECONNECT_DELAY_MS * 2 ** this.#reconnectAttempts,
      MAXIMUM_RECONNECT_DELAY_MS,
    );
    this.#reconnectAttempts += 1;
    this.#reconnectTimer = setTimeout(() => {
      this.#reconnectTimer = null;
      if (this.#closed || this.#hibernating || this.#subscribers.size === 0) return;
      void this.#ensureConnected().catch(() => {
        if (!this.#hibernating) {
          this.#scheduleReconnect();
        }
      });
    }, delay);
    this.#reconnectTimer.unref();
  }

  #failAllPending(reason: Error): void {
    for (const pending of [...this.#pendingTurns.values()]) {
      this.#rejectTurn(pending, reason);
    }
  }

  async #sendPrompt(
    profile: PlurnkActorProfile,
    actorAliases: ReadonlySet<string>,
    text: string,
  ): Promise<ChatTurn> {
    await this.#ensureConnected();

    const messageId = randomUUID();
    this.#actorByMessageId.set(messageId, profile.id);
    const memberMessage = this.#renderMessage(messageId, "member", text);

    let pending!: PendingTurn;
    const turnPromise = new Promise<ChatTurn>((resolveTurn, rejectTurn) => {
      const timer = setTimeout(() => {
        this.#rejectTurn(
          pending,
          new Error(`Timed out waiting for ${this.#agentName} reply from Plurnk.`),
        );
      }, this.#turnTimeoutMs);
      timer.unref();
      pending = {
        messageId,
        actor: profile.id,
        actorAliases,
        text,
        memberMessage,
        replies: [],
        replyIds: new Set(),
        ackReceived: false,
        completedReply: null,
        failedError: null,
        seenOpen: false,
        settled: false,
        timer,
        resolve: resolveTurn,
        reject: rejectTurn,
      };
      this.#pendingTurns.set(messageId, pending);
    });

    try {
      const result = await this.#withTimeout(
        this.#client.prompt({
          sessionId: this.#boundSessionId,
          prompt: [{ type: "text", text }],
          _meta: {
            plurnk: {
              actor: profile,
              messageId,
            },
          },
        }),
        "Timed out waiting for Plurnk ACP session/prompt response.",
      );
      const rawAcknowledgedId = isRecord(result) ? result.messageId : undefined;
      const acknowledgedId =
        typeof rawAcknowledgedId === "string" && rawAcknowledgedId.trim()
          ? rawAcknowledgedId.trim()
          : messageId;
      if (acknowledgedId !== messageId) {
        this.#actorByMessageId.set(acknowledgedId, profile.id);
        pending.memberMessage = this.#renderMessage(acknowledgedId, "member", text);
      }
      pending.ackReceived = true;
      this.#recordMessage(profile.id, pending.memberMessage);
      this.#emitToSubscribers(profile.id, pending.memberMessage);

      if (pending.failedError) {
        this.#rejectTurn(pending, pending.failedError);
      } else if (pending.completedReply) {
        this.#resolveTurn(pending, pending.completedReply);
      }
    } catch (error) {
      this.#rejectTurn(pending, toError(error));
    }

    return await turnPromise;
  }

  #resolveTurn(pending: PendingTurn, avatarMessage: ChatMessage): void {
    if (pending.settled) return;
    pending.settled = true;
    clearTimeout(pending.timer);
    this.#pendingTurns.delete(pending.messageId);
    pending.resolve({
      memberMessage: pending.memberMessage,
      avatarMessage,
    });
  }

  #rejectTurn(pending: PendingTurn, error: Error): void {
    if (pending.settled) return;
    pending.settled = true;
    clearTimeout(pending.timer);
    this.#pendingTurns.delete(pending.messageId);
    pending.reject(error);
  }

  #renderMessage(id: string, sender: "member" | "avatar", text: string): ChatMessage {
    const cacheKey = `${sender}:${id}\n${text}`;
    const cached = this.#renderedMessages.get(cacheKey);
    if (cached) {
      return { ...cached };
    }
    const rendered = createChatMessage(id, sender, text);
    this.#renderedMessages.set(cacheKey, rendered);
    return { ...rendered };
  }

  #recordCoordinate(id: string, plurnk: Record<string, unknown> | null): void {
    const parsed = parseCoordinate(plurnk?.coordinate);
    if (parsed) {
      this.#coordinates.set(id, parsed);
    }
  }

  #coalescedThread(keys: readonly string[]): ChatMessage[] {
    if (keys.length === 1) {
      return this.#threads.get(keys[0] ?? "") ?? [];
    }
    // Iterate legacy bare-handle key before durable id key so pre-structured history
    // without coordinates naturally precedes structured turns.
    const orderedKeys = [...keys].reverse();
    const byId = new Map<string, { message: ChatMessage; rank: number }>();
    let rank = 0;
    for (const key of orderedKeys) {
      const thread = this.#threads.get(key);
      if (!thread) continue;
      for (const message of thread) {
        const existing = byId.get(message.id);
        byId.set(message.id, {
          message,
          rank: existing ? existing.rank : rank++,
        });
      }
    }
    return [...byId.values()]
      .sort((left, right) => {
        const leftCoord = this.#coordinates.get(left.message.id);
        const rightCoord = this.#coordinates.get(right.message.id);
        if (leftCoord && rightCoord) {
          const byCoord = compareCoordinateTuples(leftCoord, rightCoord);
          if (byCoord !== 0) return byCoord;
        }
        return left.rank - right.rank;
      })
      .map((entry) => entry.message);
  }

  #recordMessage(actor: string, message: ChatMessage): void {
    const existing = this.#threads.get(actor) ?? [];
    const merged = mergeThread(existing, [message]);
    this.#threads.set(actor, merged);
  }

  #appendReplayMessage(actor: string, message: ChatMessage): void {
    const list = this.#replayBuffers.get(actor) ?? [];
    const previous = list.at(-1);
    if (previous && previous.id === message.id && previous.sender === message.sender) {
      previous.text = message.text;
      previous.html = message.html;
    } else {
      list.push(message);
    }
    this.#replayBuffers.set(actor, list);
  }

  #emitToSubscribers(actor: string, message: ChatMessage): void {
    const bucket = this.#subscribers.get(actor);
    if (!bucket) return;
    for (const listener of bucket.listeners) {
      listener(message);
    }
  }

  #extractUserMessage(
    update: Record<string, unknown>,
    plurnk: Record<string, unknown> | null,
  ): { actor: string; message: ChatMessage } | null {
    const content = isRecord(update.content) ? update.content : null;
    if (content?.type !== "text" || typeof content.text !== "string") return null;
    const text = content.text.trim();
    if (!text) return null;
    const id =
      typeof update.messageId === "string" && update.messageId.trim()
        ? update.messageId.trim()
        : randomUUID();
    const actor =
      extractProfileId(plurnk?.actorProfile) ??
      extractActorFromSource(plurnk?.source) ??
      normalizeActorName(plurnk?.actor) ??
      this.#actorByMessageId.get(id) ??
      null;
    if (!actor) return null;

    this.#actorByMessageId.set(id, actor);
    this.#recordCoordinate(id, plurnk);
    return {
      actor,
      message: this.#renderMessage(id, "member", text),
    };
  }

  #extractAgentMessage(
    update: Record<string, unknown>,
    plurnk: Record<string, unknown> | null,
  ): { actors: string[]; repliedToIds: string[]; message: ChatMessage } | null {
    const content = isRecord(update.content) ? update.content : null;
    if (content?.type !== "text" || typeof content.text !== "string") return null;
    const text = content.text.trim();
    if (!text) return null;
    const id =
      typeof update.messageId === "string" && update.messageId.trim()
        ? update.messageId.trim()
        : randomUUID();

    const repliedToIds = extractRepliedToMessageIds(plurnk);
    const actors = this.#resolveReplyActors(plurnk, repliedToIds);
    if (actors.length === 0) return null;

    this.#recordCoordinate(id, plurnk);
    return {
      actors,
      repliedToIds,
      message: this.#renderMessage(id, "avatar", text),
    };
  }

  #handleSessionUpdate(update: Record<string, unknown>): void {
    const kind = update.sessionUpdate;
    const plurnk = extractPlurnkMeta(update);

    if (kind === "replay_complete") {
      if (this.#replaying) {
        this.#flushReplayBuffers();
        this.#replaying = false;
      }
      const resolveReplay = this.#replayCompleteResolver;
      this.#replayCompleteResolver = null;
      resolveReplay?.();
      return;
    }
    if (kind === "user_message_chunk") {
      this.#handleUserMessageChunk(update, plurnk);
      return;
    }
    if (kind === "agent_message_chunk") {
      this.#handleAgentMessageChunk(update, plurnk);
      return;
    }
    if (kind === "notice" && update.severity === "error") {
      const detail =
        typeof update.description === "string" && update.description.trim()
          ? update.description.trim()
          : typeof update.title === "string" && update.title.trim()
            ? update.title.trim()
            : null;
      if (detail) this.#lastErrorNotice = detail;
      return;
    }
    if (kind === "_plurnk_telemetry") {
      this.#handleOpenMessages(extractOpenMessageIds(plurnk));
      return;
    }
    if (kind === "state_update" && update.state === "idle") {
      this.#handleIdleUpdate(update, plurnk);
    }
  }

  #handleUserMessageChunk(
    update: Record<string, unknown>,
    plurnk: Record<string, unknown> | null,
  ): void {
    const extracted = this.#extractUserMessage(update, plurnk);
    if (!extracted) return;
    if (this.#replaying) {
      this.#appendReplayMessage(extracted.actor, extracted.message);
      return;
    }
    this.#recordMessage(extracted.actor, extracted.message);
    this.#emitToSubscribers(extracted.actor, extracted.message);
  }

  #handleAgentMessageChunk(
    update: Record<string, unknown>,
    plurnk: Record<string, unknown> | null,
  ): void {
    const extracted = this.#extractAgentMessage(update, plurnk);
    if (!extracted) return;
    const { actors, repliedToIds, message: rendered } = extracted;

    if (this.#replaying) {
      for (const actor of actors) {
        this.#appendReplayMessage(actor, rendered);
      }
      return;
    }

    for (const actor of actors) {
      this.#recordMessage(actor, rendered);
      this.#emitToSubscribers(actor, rendered);
    }

    const matchedTurns = this.#matchPendingTurns(repliedToIds, actors);
    const completion =
      plurnk && isRecord(plurnk.receipt) && typeof plurnk.receipt.completion === "number"
        ? plurnk.receipt.completion
        : null;
    const op = typeof plurnk?.op === "string" ? plurnk.op : null;

    for (const pending of matchedTurns) {
      if (!pending.replyIds.has(rendered.id)) {
        pending.replyIds.add(rendered.id);
        pending.replies.push(rendered);
      }
      if (op === "fail" || completion === 499) {
        const failure = new Error(
          rendered.text || `${this.#agentName} could not complete the reply.`,
        );
        if (pending.ackReceived) {
          this.#rejectTurn(pending, failure);
        } else {
          pending.failedError = failure;
        }
      } else if (completion === 200 || (op === "done" && completion !== 499)) {
        if (pending.ackReceived) {
          this.#resolveTurn(pending, rendered);
        } else {
          pending.completedReply = rendered;
        }
      }
    }
  }

  #resolveReplyActors(plurnk: Record<string, unknown> | null, repliedToIds: string[]): string[] {
    const actors: string[] = [];
    const addActor = (candidate: string | null): void => {
      if (candidate && !actors.includes(candidate)) {
        actors.push(candidate);
      }
    };
    for (const id of extractProfileIds(plurnk?.actorProfiles)) {
      addActor(id);
    }
    addActor(extractProfileId(plurnk?.actorProfile));
    if (isRecord(plurnk?.receipt)) {
      for (const id of extractProfileIds(plurnk.receipt.repliedToActors)) {
        addActor(id);
      }
      for (const id of extractActorIdsFromSources(plurnk.receipt.repliedToSources)) {
        addActor(id);
      }
    }
    for (const repliedId of repliedToIds) {
      addActor(this.#actorByMessageId.get(repliedId) ?? null);
    }
    if (actors.length === 0) {
      if (Array.isArray(plurnk?.actors)) {
        for (const entry of plurnk.actors) addActor(normalizeActorName(entry));
      }
      addActor(normalizeActorName(plurnk?.actor));
    }
    return actors;
  }

  #matchPendingTurns(repliedToIds: string[], actors: string[]): PendingTurn[] {
    if (repliedToIds.length > 0) {
      const matched: PendingTurn[] = [];
      for (const repliedId of repliedToIds) {
        const pending = this.#pendingTurns.get(repliedId);
        if (pending && !matched.includes(pending)) {
          matched.push(pending);
        }
      }
      return matched;
    }
    const matched: PendingTurn[] = [];
    for (const actor of actors) {
      for (const pending of this.#pendingTurns.values()) {
        if (pending.actorAliases.has(actor) && !matched.includes(pending)) {
          matched.push(pending);
          break;
        }
      }
    }
    return matched;
  }

  #handleOpenMessages(openIds: Set<string> | null): void {
    if (!openIds || this.#replaying) return;
    for (const pending of [...this.#pendingTurns.values()]) {
      if (openIds.has(pending.messageId)) {
        pending.seenOpen = true;
      } else if (pending.seenOpen && pending.ackReceived && pending.replies.length > 0) {
        const latest = pending.replies.at(-1);
        if (latest) this.#resolveTurn(pending, latest);
      }
    }
  }

  #handleIdleUpdate(update: Record<string, unknown>, plurnk: Record<string, unknown> | null): void {
    if (this.#replaying) return;
    const stopReason = typeof update.stopReason === "string" ? update.stopReason : null;
    if (!stopReason) return;

    const openIds = extractOpenMessageIds(plurnk);
    const terminalProblem = extractTerminalProblemDetail(plurnk);
    const idleActor = extractProfileId(plurnk?.actorProfile) ?? normalizeActorName(plurnk?.actor);
    const isTerminalFailure =
      stopReason === "refusal" ||
      stopReason === "error" ||
      stopReason === "cancelled" ||
      stopReason === "max_turn_requests";

    for (const pending of [...this.#pendingTurns.values()]) {
      if (openIds?.has(pending.messageId)) {
        pending.seenOpen = true;
        continue;
      }
      const latestReply = pending.replies.at(-1);
      if (latestReply) {
        if (pending.ackReceived) {
          this.#resolveTurn(pending, latestReply);
        } else {
          pending.completedReply = latestReply;
        }
        continue;
      }
      const canSettleFailure =
        isTerminalFailure &&
        (pending.ackReceived ||
          pending.seenOpen ||
          (idleActor !== null && pending.actorAliases.has(idleActor)) ||
          openIds !== null);
      const settledWithoutReply = pending.ackReceived && pending.seenOpen && openIds !== null;
      if (canSettleFailure || settledWithoutReply) {
        const detail =
          terminalProblem ??
          this.#lastErrorNotice ??
          `${this.#agentName} could not complete the reply (${stopReason}).`;
        const failure = new Error(detail);
        if (pending.ackReceived) {
          this.#rejectTurn(pending, failure);
        } else {
          pending.failedError = failure;
        }
      }
    }
    this.#lastErrorNotice = null;
  }
}
