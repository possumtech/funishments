import { resolve } from "node:path";
import {
  type ActorHistoryPageOptions,
  type ActorMessageAttachment,
  type ActorThreadMessage,
  createActorSession,
  PlurnkAcpClient,
  type PlurnkActorSession,
} from "@plurnk/plurnk-acp/client";
import { DEFAULT_PLURNK_SCOPES } from "../Config.ts";
import type { Member } from "../planner/Planner.ts";
import { parsePlurnkTarget } from "../plurnk/PlurnkWorkspace.ts";
import type ChatGateway from "./ChatGateway.ts";
import type { ChatMessage, ChatPage, ChatTurn } from "./ChatGateway.ts";
import { validateChatMessage } from "./LoopbackChatGateway.ts";
import { createChatMessage } from "./renderChatMessage.ts";

export const DEFAULT_COACHING_SESSION_SCOPES: readonly string[] = DEFAULT_PLURNK_SCOPES;

const DEFAULT_PLURNK_BASE_URL = "http://127.0.0.1:1066";
const DEFAULT_SESSION = "assistant";
const DEFAULT_AGENT_NAME = "Assistant";
const DEFAULT_PAGE_LIMIT = 20;
const MAXIMUM_PAGE_LIMIT = 100;
const MAXIMUM_PAGINATION_STEPS = 8;
const DEFAULT_TURN_TIMEOUT_MS = 120_000;
const DEFAULT_DEDUP_WINDOW_MS = 5_000;
const SUBJECT_PATTERN = /^[A-Za-z0-9._-]+$/u;
const UNNAMED_ACTORS = new Set(["", "operator", "anonymous", "client", "owner", "_plurnk"]);
const IMAGE_ATTACHMENT_EXT = /\.(?:png|jpe?g|gif|webp|svg)(?:[?#].*)?$/iu;
const SKILL_URI_RE =
  /^skill:\/\/([a-z0-9][a-z0-9._-]{0,63})\/([A-Za-z0-9][A-Za-z0-9._/-]{0,239}\.(?:png|jpe?g|gif|webp|svg))$/iu;

export interface PlurnkActorProfile {
  readonly id: string;
  readonly handle: string;
  readonly name?: string;
}

export function principalForMember(member: Member): string {
  const candidate = member.username.trim();
  if (SUBJECT_PATTERN.test(candidate)) {
    return candidate;
  }
  const sanitized = candidate.replace(/[^A-Za-z0-9._-]+/gu, "_").replace(/^_+|_+$/gu, "");
  return sanitized || `member_${member.subject.replace(/[^A-Za-z0-9._-]+/gu, "_")}`;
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

function encodeSubpath(subpath: string): string {
  return subpath
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

function formatAttachmentMarkdown(attachment: ActorMessageAttachment): string | null {
  const rawUri = attachment.uri.trim();
  if (!rawUri) return null;

  let proxiedHref: string | null = null;
  const skillMatch = SKILL_URI_RE.exec(rawUri);
  if (skillMatch?.[1] && skillMatch[2] && !skillMatch[2].includes("..")) {
    proxiedHref = `/skills/media/${encodeURIComponent(skillMatch[1])}/${encodeSubpath(skillMatch[2])}`;
  } else if (rawUri.startsWith("workspace:///") || rawUri.startsWith("skill://")) {
    proxiedHref = `/chat/entries?target=${encodeURIComponent(rawUri)}`;
  } else if (rawUri.startsWith("/") && !rawUri.startsWith("//")) {
    proxiedHref = rawUri;
  }

  if (!proxiedHref) return null;
  const label = (attachment.name?.trim() || "Attachment").replace(/[[\]]/gu, "");
  const isImage =
    (typeof attachment.mimeType === "string" &&
      attachment.mimeType.toLowerCase().startsWith("image/")) ||
    IMAGE_ATTACHMENT_EXT.test(rawUri);
  return isImage ? `![${label}](${proxiedHref})` : `[${label}](${proxiedHref})`;
}

function renderThreadMessage(message: ActorThreadMessage): ChatMessage | null {
  const sender = message.role === "user" ? "member" : "avatar";
  const parts: string[] = [];
  const trimmedText = message.text.trim();
  if (trimmedText.length > 0) {
    parts.push(message.text);
  }
  for (const attachment of message.attachments) {
    if (message.text.includes(attachment.uri) || message.text.includes(attachment.url)) {
      continue;
    }
    const md = formatAttachmentMarkdown(attachment);
    if (md) parts.push(md);
  }
  const combined = parts.join("\n\n").trim();
  if (!combined) return null;
  return createChatMessage(message.messageId, sender, combined);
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

function prependOlderMessages(existing: ChatMessage[], olderPage: ChatMessage[]): ChatMessage[] {
  if (olderPage.length === 0) return existing;
  if (existing.length === 0) return [...olderPage];
  const merged: ChatMessage[] = [];
  const indexById = new Map<string, number>();
  for (const message of [...olderPage, ...existing]) {
    const idx = indexById.get(message.id);
    if (idx !== undefined) {
      merged[idx] = message;
    } else {
      indexById.set(message.id, merged.length);
      merged.push(message);
    }
  }
  return merged;
}

export function createPlurnkClient({
  baseUrl = DEFAULT_PLURNK_BASE_URL,
  token,
  fetch: fetchImpl = globalThis.fetch,
}: {
  baseUrl?: string;
  token?: string | null;
  fetch?: typeof globalThis.fetch;
} = {}): PlurnkAcpClient {
  const cleanBase = baseUrl.replace(/\/+$/u, "");
  const acpUrl = cleanBase.endsWith("/acp") ? cleanBase : `${cleanBase}/acp`;
  return new PlurnkAcpClient({
    url: acpUrl,
    transport: "websocket",
    passive: true,
    replayOnReconnect: "cursor",
    ...(token ? { token } : {}),
    fetch: fetchImpl,
    clientInfo: { name: "funishments", version: "0.1.0" },
    onPermissionRequest: async (request) => {
      const preferred =
        request.options.find(
          (option) => option.kind === "allow_always" || option.kind === "allow_once",
        ) ?? request.options[0];
      return preferred
        ? { outcome: { outcome: "selected", optionId: preferred.optionId } }
        : { outcome: { outcome: "cancelled" } };
    },
  });
}

export default class PlurnkChatGateway implements ChatGateway {
  readonly #actorSession: PlurnkActorSession;
  readonly #agentName: string;
  readonly #client: PlurnkAcpClient;
  readonly #defaultLimit: number;
  readonly #hydratedActors = new Set<string>();
  readonly #olderCursorByActor = new Map<string, ActorHistoryPageOptions | null>();
  readonly #ownsClient: boolean;
  readonly #sessionTarget: ReturnType<typeof parsePlurnkTarget>;
  readonly #threads = new Map<string, ChatMessage[]>();
  readonly #turnTimeoutMs: number;
  readonly #internalUnsubscribers = new Map<string, () => void>();
  readonly #listenersByActor = new Map<string, Set<(message: ChatMessage) => void>>();
  #closed = false;

  constructor({
    client,
    baseUrl = DEFAULT_PLURNK_BASE_URL,
    token,
    session = DEFAULT_SESSION,
    workspace,
    persona = null,
    scopes = DEFAULT_COACHING_SESSION_SCOPES,
    agentName = DEFAULT_AGENT_NAME,
    cwd = resolve("."),
    defaultLimit = DEFAULT_PAGE_LIMIT,
    turnTimeoutMs = DEFAULT_TURN_TIMEOUT_MS,
    dedupWindowMs = DEFAULT_DEDUP_WINDOW_MS,
    createSession = true,
    fetch: fetchImpl = globalThis.fetch,
  }: {
    client?: PlurnkAcpClient;
    baseUrl?: string;
    token?: string | null;
    session?: string;
    workspace?: string | null;
    persona?: string | null;
    scopes?: readonly string[];
    agentName?: string;
    cwd?: string;
    defaultLimit?: number;
    turnTimeoutMs?: number;
    dedupWindowMs?: number;
    createSession?: boolean;
    fetch?: typeof globalThis.fetch;
  } = {}) {
    this.#agentName = agentName.trim() || DEFAULT_AGENT_NAME;
    this.#defaultLimit = Math.min(Math.max(1, defaultLimit), MAXIMUM_PAGE_LIMIT);
    this.#turnTimeoutMs = turnTimeoutMs;
    this.#sessionTarget = parsePlurnkTarget(session, workspace, DEFAULT_SESSION);
    this.#ownsClient = client === undefined;
    this.#client =
      client ??
      createPlurnkClient({
        baseUrl,
        token,
        fetch: fetchImpl,
      });

    const rawSessionTrimmed = session.trim() || DEFAULT_SESSION;
    this.#actorSession = createActorSession(this.#client, {
      cwd,
      sessionId: rawSessionTrimmed,
      ...(this.#sessionTarget.workspaceId !== undefined
        ? { workspaceId: this.#sessionTarget.workspaceId }
        : {}),
      ...(this.#sessionTarget.workspaceName !== undefined && !rawSessionTrimmed.includes("#")
        ? { workspaceName: this.#sessionTarget.workspaceName }
        : {}),
      ...(persona ? { persona } : {}),
      scopes,
      visibility: "actor",
      attenuate: true,
      create: createSession,
      delegateActor: true,
      projection: "messages",
      dedupeWindowMs: dedupWindowMs,
      closeClientOnDispose: this.#ownsClient,
    });
  }

  get client(): PlurnkAcpClient {
    return this.#client;
  }

  get actorSession(): PlurnkActorSession {
    return this.#actorSession;
  }

  async readWorkspaceEntry(target: string): Promise<{
    bytes: Buffer;
    contentType: string;
    etag: string | null;
  } | null> {
    if (!target.startsWith("workspace:///") && !target.startsWith("skill://")) {
      return null;
    }
    try {
      const boundSessionId = await this.#actorSession.open();
      const response = await this.#client.readEntry({
        ...(this.#sessionTarget.workspace !== undefined
          ? { workspace: this.#sessionTarget.workspace }
          : {}),
        sessionId: boundSessionId,
        target,
      });
      if (response.status !== 200) return null;
      return {
        bytes: Buffer.from(response.bytes),
        contentType: response.contentType,
        etag: response.etag,
      };
    } catch {
      return null;
    }
  }

  async history(
    member: Member,
    options: { after?: string | null; before?: string | null; limit?: number } = {},
  ): Promise<ChatPage> {
    const profile = actorProfileForMember(member);
    this.#ensureInternalActorSubscription(profile);

    const limit = Math.min(Math.max(1, options.limit ?? this.#defaultLimit), MAXIMUM_PAGE_LIMIT);
    const afterId = options.after?.trim() || null;
    const beforeId = !afterId ? options.before?.trim() || null : null;

    if (
      !this.#hydratedActors.has(profile.id) ||
      this.#client.hibernating !== null ||
      !this.#client.connected
    ) {
      if (this.#client.hibernating !== null) {
        await this.#client.wake();
      }
      await this.#hydrateLatest(profile);
    }

    if (afterId) {
      let thread = this.#threads.get(profile.id) ?? [];
      let afterIndex = thread.findIndex((entry) => entry.id === afterId);
      if (afterIndex < 0) {
        await this.#hydrateLatest(profile);
        thread = this.#threads.get(profile.id) ?? [];
        afterIndex = thread.findIndex((entry) => entry.id === afterId);
      }
      const messages = afterIndex >= 0 ? thread.slice(afterIndex + 1) : thread.slice(-limit);
      return { messages, nextCursor: null };
    }

    if (beforeId) {
      await this.#ensureOlderLoadedBefore(profile, beforeId, limit);
      const thread = this.#threads.get(profile.id) ?? [];
      const beforeIndex = thread.findIndex((entry) => entry.id === beforeId);
      if (beforeIndex <= 0) {
        return { messages: [], nextCursor: null };
      }
      const startIndex = Math.max(0, beforeIndex - limit);
      const messages = thread.slice(startIndex, beforeIndex);
      const hasMoreOlder =
        startIndex > 0 || (this.#olderCursorByActor.get(profile.id) ?? null) !== null;
      return {
        messages,
        nextCursor: hasMoreOlder && messages[0] ? messages[0].id : null,
      };
    }

    await this.#ensureInitialCount(profile, limit);
    const thread = this.#threads.get(profile.id) ?? [];
    const startIndex = Math.max(0, thread.length - limit);
    const messages = thread.slice(startIndex);
    const hasMoreOlder =
      startIndex > 0 || (this.#olderCursorByActor.get(profile.id) ?? null) !== null;
    return {
      messages,
      nextCursor: hasMoreOlder && messages[0] ? messages[0].id : null,
    };
  }

  async send(member: Member, rawText: unknown): Promise<ChatTurn> {
    const text = validateChatMessage(rawText);
    const profile = actorProfileForMember(member);
    this.#ensureInternalActorSubscription(profile);

    const result = await this.#actorSession.send(profile, text, {
      signal: AbortSignal.timeout(this.#turnTimeoutMs),
    });

    if (
      result.problem ||
      result.stopReason === "error" ||
      result.stopReason === "refusal" ||
      result.stopReason === "cancelled"
    ) {
      throw new Error(
        result.problem?.detail ?? `${this.#agentName} stopped (${result.stopReason ?? "error"}).`,
      );
    }

    const memberMessage = createChatMessage(result.messageId, "member", text);
    const renderedReplies = result.replies
      .map(renderThreadMessage)
      .filter((msg): msg is ChatMessage => msg !== null);
    const avatarMessage =
      renderedReplies.at(-1) ?? createChatMessage(`${result.messageId}:done`, "avatar", "");

    const existing = this.#threads.get(profile.id) ?? [];
    const additions = [memberMessage, ...(avatarMessage.text.length > 0 ? renderedReplies : [])];
    this.#threads.set(profile.id, mergeThread(existing, additions));

    return {
      memberMessage,
      avatarMessage,
    };
  }

  subscribe(member: Member, listener: (message: ChatMessage) => void): () => void {
    if (this.#closed) return () => {};
    const profile = actorProfileForMember(member);
    this.#ensureInternalActorSubscription(profile);

    let set = this.#listenersByActor.get(profile.id);
    if (!set) {
      set = new Set();
      this.#listenersByActor.set(profile.id, set);
    }
    set.add(listener);
    void this.#actorSession.open().catch(() => undefined);

    return () => {
      const current = this.#listenersByActor.get(profile.id);
      if (current) {
        current.delete(listener);
        if (current.size === 0) {
          this.#listenersByActor.delete(profile.id);
        }
      }
    };
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    for (const off of this.#internalUnsubscribers.values()) {
      off();
    }
    this.#internalUnsubscribers.clear();
    this.#listenersByActor.clear();
    this.#actorSession.close();
  }

  #ensureInternalActorSubscription(profile: PlurnkActorProfile): void {
    if (this.#closed || this.#internalUnsubscribers.has(profile.id)) return;
    const off = this.#actorSession.subscribe(profile, {
      onMessage: (rawMessage) => {
        const rendered = renderThreadMessage(rawMessage);
        if (!rendered) return;
        const current = this.#threads.get(profile.id) ?? [];
        this.#threads.set(profile.id, mergeThread(current, [rendered]));
        const listeners = this.#listenersByActor.get(profile.id);
        if (!listeners) return;
        for (const listener of listeners) {
          try {
            listener(rendered);
          } catch {
            // Listener failures never break actor message fan-out.
          }
        }
      },
    });
    this.#internalUnsubscribers.set(profile.id, off);
  }

  async #hydrateLatest(profile: PlurnkActorProfile): Promise<void> {
    const page = await this.#actorSession.history(profile);
    const incoming = page.messages
      .map(renderThreadMessage)
      .filter((msg): msg is ChatMessage => msg !== null);
    const existing = this.#threads.get(profile.id) ?? [];
    this.#threads.set(profile.id, mergeThread(existing, incoming));
    if (!this.#olderCursorByActor.has(profile.id) || existing.length === 0) {
      this.#olderCursorByActor.set(profile.id, page.older ?? null);
    }
    this.#hydratedActors.add(profile.id);
  }

  async #ensureInitialCount(profile: PlurnkActorProfile, needed: number): Promise<void> {
    for (let step = 0; step < MAXIMUM_PAGINATION_STEPS; step += 1) {
      const thread = this.#threads.get(profile.id) ?? [];
      const olderCursor = this.#olderCursorByActor.get(profile.id) ?? null;
      if (thread.length >= needed || !olderCursor) return;
      await this.#fetchOlderPage(profile, olderCursor);
    }
  }

  async #ensureOlderLoadedBefore(
    profile: PlurnkActorProfile,
    beforeId: string,
    needed: number,
  ): Promise<void> {
    for (let step = 0; step < MAXIMUM_PAGINATION_STEPS; step += 1) {
      const thread = this.#threads.get(profile.id) ?? [];
      const beforeIndex = thread.findIndex((entry) => entry.id === beforeId);
      const olderCursor = this.#olderCursorByActor.get(profile.id) ?? null;
      if ((beforeIndex >= needed && beforeIndex >= 0) || !olderCursor) return;
      await this.#fetchOlderPage(profile, olderCursor);
    }
  }

  async #fetchOlderPage(
    profile: PlurnkActorProfile,
    cursor: ActorHistoryPageOptions,
  ): Promise<void> {
    const page = await this.#actorSession.history(profile, cursor);
    const olderMessages = page.messages
      .map(renderThreadMessage)
      .filter((msg): msg is ChatMessage => msg !== null);
    const existing = this.#threads.get(profile.id) ?? [];
    this.#threads.set(profile.id, prependOlderMessages(existing, olderMessages));
    this.#olderCursorByActor.set(profile.id, page.older ?? null);
  }
}
