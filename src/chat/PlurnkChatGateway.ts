import { resolve } from "node:path";
import {
  type ActorHistoryPageOptions,
  type ActorMessageAttachment,
  type ActorThreadMessage,
  createActorSession,
  type ElicitationGateController,
  PlurnkAcpClient,
  type PlurnkActorSession,
} from "@plurnk/plurnk-acp/client";
import { isRecord } from "@plurnk/plurnk-contracts";
import { DEFAULT_PLURNK_SCOPES } from "../Config.ts";
import { InputError, NotFoundError } from "../errors.ts";
import type { Member } from "../planner/Planner.ts";
import { parsePlurnkTarget } from "../plurnk/PlurnkWorkspace.ts";
import type ChatGateway from "./ChatGateway.ts";
import type {
  ChatElicitation,
  ChatElicitationField,
  ChatElicitationOption,
  ChatMessage,
  ChatPage,
  ChatStreamHandlers,
  ChatTurn,
} from "./ChatGateway.ts";
import { validateChatMessage } from "./LoopbackChatGateway.ts";
import { createChatMessage, renderChatMessageHtml } from "./renderChatMessage.ts";

export const DEFAULT_COACHING_SESSION_SCOPES: readonly string[] = DEFAULT_PLURNK_SCOPES;

const DEFAULT_PLURNK_BASE_URL = "http://127.0.0.1:1066";
const DEFAULT_SESSION = "assistant";
const DEFAULT_AGENT_NAME = "Assistant";
const DEFAULT_PAGE_LIMIT = 20;
const MAXIMUM_PAGE_LIMIT = 100;
const MAXIMUM_FALLBACK_SCAN_STEPS = 4;
const DEFAULT_TURN_TIMEOUT_MS = 120_000;
const DEFAULT_DEDUP_WINDOW_MS = 5_000;
const SUBJECT_PATTERN = /^[A-Za-z0-9._-]+$/u;
const FIELD_NAME_PATTERN = /^[A-Za-z0-9_.-]{1,64}$/u;
const REPLAY_CURSOR_RE = /^(?:before|after):[1-9]\d*\/[1-9]\d*\/[1-9]\d*$/u;
const BARE_COORDINATE_RE = /^[1-9]\d*\/[1-9]\d*\/[1-9]\d*$/u;
const LOOP_CURSOR_RE = /^loop:([1-9]\d*)$/u;
const POSITIVE_INT_RE = /^[1-9]\d*$/u;
const UNNAMED_ACTORS = new Set(["", "operator", "anonymous", "client", "owner", "_plurnk"]);
const IMAGE_ATTACHMENT_EXT = /\.(?:png|jpe?g|gif|webp|svg)(?:[?#].*)?$/iu;
const SKILL_URI_RE =
  /^skill:\/\/([a-z0-9][a-z0-9._-]{0,63})\/([A-Za-z0-9][A-Za-z0-9._/-]{0,239}\.(?:png|jpe?g|gif|webp|svg))$/iu;

export interface PlurnkActorProfile {
  readonly id: string;
  readonly handle: string;
  readonly name?: string;
}

export type WorkspaceEntryReadResult =
  | {
      readonly status: 200;
      readonly bytes: Buffer;
      readonly contentType: string;
      readonly etag: string | null;
    }
  | {
      readonly status: 304;
      readonly etag: string | null;
    };

interface ActiveElicitationRecord {
  readonly actorId: string;
  readonly gate: ElicitationGateController;
  readonly elicitation: ChatElicitation;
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

function cursorForThreadMessage(message: ActorThreadMessage): string | undefined {
  if (message.coordinate && BARE_COORDINATE_RE.test(message.coordinate)) {
    return `after:${message.coordinate}`;
  }
  if (
    typeof message.loopSeq === "number" &&
    Number.isSafeInteger(message.loopSeq) &&
    message.loopSeq > 0
  ) {
    return `loop:${message.loopSeq}`;
  }
  return undefined;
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
  return createChatMessage(message.messageId, sender, combined, cursorForThreadMessage(message));
}

function encodeOlderCursor(older: ActorHistoryPageOptions | undefined): string | null {
  if (!older) return null;
  const params = new URLSearchParams();
  if (older.before !== undefined) params.set("before", String(older.before));
  if (older.loop !== undefined) params.set("loop", String(older.loop));
  if (older.afterCursor !== undefined) params.set("afterCursor", older.afterCursor);
  if (older.limit !== undefined) params.set("limit", String(older.limit));
  const encoded = params.toString();
  return encoded.length > 0 ? encoded : null;
}

function parsePositiveInt(raw: string | null): number | undefined {
  if (!raw || !POSITIVE_INT_RE.test(raw)) return undefined;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function decodeBeforeCursor(raw: string, fallbackLimit: number): ActorHistoryPageOptions | null {
  const directBefore = parsePositiveInt(raw);
  if (directBefore !== undefined) {
    return { before: directBefore, limit: fallbackLimit };
  }
  const params = new URLSearchParams(raw);
  const before = parsePositiveInt(params.get("before"));
  const loop = parsePositiveInt(params.get("loop"));
  const limit = parsePositiveInt(params.get("limit")) ?? fallbackLimit;
  const rawAfterCursor = params.get("afterCursor")?.trim();
  const afterCursor =
    rawAfterCursor && REPLAY_CURSOR_RE.test(rawAfterCursor) ? rawAfterCursor : undefined;
  if (before === undefined && loop === undefined && afterCursor === undefined) {
    return null;
  }
  return {
    ...(before !== undefined ? { before } : {}),
    ...(loop !== undefined ? { loop } : {}),
    ...(afterCursor !== undefined ? { afterCursor } : {}),
    limit,
  };
}

function extractChoiceOptions(schema: Record<string, unknown>): ChatElicitationOption[] | null {
  if (Array.isArray(schema.enum)) {
    if (schema.enum.length === 0 || schema.enum.length > 20) return null;
    const options: ChatElicitationOption[] = [];
    for (const entry of schema.enum) {
      if (typeof entry !== "string" || entry.trim().length === 0) return null;
      options.push({ value: entry, label: entry });
    }
    return options;
  }
  const variants = Array.isArray(schema.oneOf)
    ? schema.oneOf
    : Array.isArray(schema.anyOf)
      ? schema.anyOf
      : null;
  if (!variants || variants.length === 0 || variants.length > 20) return null;
  const options: ChatElicitationOption[] = [];
  for (const variant of variants) {
    if (
      !isRecord(variant) ||
      typeof variant.const !== "string" ||
      variant.const.trim().length === 0
    ) {
      return null;
    }
    const label =
      typeof variant.title === "string" && variant.title.trim().length > 0
        ? variant.title.trim()
        : variant.const;
    const description =
      typeof variant.description === "string" && variant.description.trim().length > 0
        ? variant.description.trim()
        : undefined;
    options.push({
      value: variant.const,
      label,
      ...(description !== undefined ? { description } : {}),
    });
  }
  return options;
}

export function projectQuestionElicitation(
  gate: ElicitationGateController,
): ChatElicitation | null {
  const request = gate.request;
  if (request.mode !== "form") return null;
  if (
    gate.interaction?.request.toolName !== undefined &&
    gate.interaction.request.toolName !== "question"
  ) {
    return null;
  }
  const message = typeof request.message === "string" ? request.message.trim() : "";
  if (!message) return null;
  const schema = request.requestedSchema as unknown;
  if (!isRecord(schema) || schema.type !== "object" || !isRecord(schema.properties)) {
    return null;
  }
  const entries = Object.entries(schema.properties);
  if (entries.length === 0 || entries.length > 8) return null;
  const requiredSet = new Set(
    Array.isArray(schema.required)
      ? schema.required.filter((item): item is string => typeof item === "string")
      : [],
  );

  const fields: ChatElicitationField[] = [];
  for (const [fieldName, rawProp] of entries) {
    if (!FIELD_NAME_PATTERN.test(fieldName) || !isRecord(rawProp)) return null;
    const title =
      typeof rawProp.title === "string" && rawProp.title.trim().length > 0
        ? rawProp.title.trim()
        : null;
    const label =
      title && title !== message ? title : entries.length > 1 ? (title ?? fieldName) : null;
    const required = requiredSet.has(fieldName) || entries.length === 1;

    if (rawProp.type === "boolean") {
      fields.push({
        name: fieldName,
        kind: "single_select",
        label,
        required,
        booleanChoice: true,
        options: [
          { value: "true", label: "Yes" },
          { value: "false", label: "No" },
        ],
      });
      continue;
    }

    if (rawProp.type === "string") {
      const hasChoices =
        rawProp.enum !== undefined || rawProp.oneOf !== undefined || rawProp.anyOf !== undefined;
      if (hasChoices) {
        const options = extractChoiceOptions(rawProp);
        if (!options) return null;
        fields.push({
          name: fieldName,
          kind: "single_select",
          label,
          required,
          options,
        });
      } else {
        fields.push({
          name: fieldName,
          kind: "text",
          label,
          required,
          options: [],
        });
      }
      continue;
    }

    if (rawProp.type === "array" && isRecord(rawProp.items) && rawProp.items.type === "string") {
      const options = extractChoiceOptions(rawProp.items);
      if (!options) return null;
      const minItems = typeof rawProp.minItems === "number" ? rawProp.minItems : 1;
      fields.push({
        name: fieldName,
        kind: "multi_select",
        label,
        required: required && minItems > 0,
        options,
      });
      continue;
    }

    return null;
  }

  return {
    id: gate.id,
    message,
    messageHtml: renderChatMessageHtml(message),
    singleTap: fields.length === 1 && fields[0]?.kind === "single_select",
    fields,
  };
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
      const rejectOnce = request.options.find((option) => option.kind === "reject_once");
      return rejectOnce
        ? { outcome: { outcome: "selected", optionId: rejectOnce.optionId } }
        : { outcome: { outcome: "cancelled" } };
    },
  });
}

export default class PlurnkChatGateway implements ChatGateway {
  readonly #actorSession: PlurnkActorSession;
  readonly #agentName: string;
  readonly #client: PlurnkAcpClient;
  readonly #defaultLimit: number;
  readonly #ownsClient: boolean;
  readonly #sessionTarget: ReturnType<typeof parsePlurnkTarget>;
  readonly #turnTimeoutMs: number;
  readonly #internalUnsubscribers = new Map<string, () => void>();
  readonly #streamHandlersByActor = new Map<string, Set<ChatStreamHandlers>>();
  readonly #activeGates = new Map<string, ActiveElicitationRecord>();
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

  isThinking(member: Member): boolean {
    const profile = actorProfileForMember(member);
    return this.#actorSession.getState(profile).thinking;
  }

  async readWorkspaceEntry(
    target: string,
    { ifNoneMatch = null }: { ifNoneMatch?: string | null } = {},
  ): Promise<WorkspaceEntryReadResult | null> {
    if (!target.startsWith("workspace:///") && !target.startsWith("skill://")) {
      return null;
    }
    try {
      const boundSessionId = await this.#actorSession.open();
      const trimmedEtag = ifNoneMatch?.trim();
      const response = await this.#client.readEntry({
        ...(this.#sessionTarget.workspace !== undefined
          ? { workspace: this.#sessionTarget.workspace }
          : {}),
        sessionId: boundSessionId,
        target,
        ...(trimmedEtag ? { ifNoneMatch: trimmedEtag } : {}),
      });
      if (response.status === 304) {
        return {
          status: 304,
          etag: response.etag,
        };
      }
      if (response.status !== 200) return null;
      return {
        status: 200,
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

    if (this.#client.hibernating !== null) {
      await this.#client.wake();
    }

    const limit = Math.min(Math.max(1, options.limit ?? this.#defaultLimit), MAXIMUM_PAGE_LIMIT);
    const afterRaw = options.after?.trim() || null;
    const beforeRaw = !afterRaw ? options.before?.trim() || null : null;

    if (afterRaw) {
      const messages = await this.#readHistoryAfter(profile, afterRaw, limit);
      return {
        messages,
        nextCursor: null,
        thinking: this.#actorSession.getState(profile).thinking,
        elicitations: this.#activeElicitationsForActor(profile.id),
      };
    }

    if (beforeRaw) {
      const cursorQuery = decodeBeforeCursor(beforeRaw, limit);
      if (!cursorQuery) {
        const fallbackMessages = await this.#readHistoryBeforeMessageId(profile, beforeRaw, limit);
        return {
          ...fallbackMessages,
          thinking: this.#actorSession.getState(profile).thinking,
          elicitations: this.#activeElicitationsForActor(profile.id),
        };
      }
      const page = await this.#actorSession.history(profile, cursorQuery);
      const messages = page.messages
        .map(renderThreadMessage)
        .filter((msg): msg is ChatMessage => msg !== null);
      return {
        messages,
        nextCursor: encodeOlderCursor(page.older),
        thinking: this.#actorSession.getState(profile).thinking,
        elicitations: this.#activeElicitationsForActor(profile.id),
      };
    }

    const page = await this.#actorSession.history(profile, { limit });
    const messages = page.messages
      .map(renderThreadMessage)
      .filter((msg): msg is ChatMessage => msg !== null);
    return {
      messages,
      nextCursor: encodeOlderCursor(page.older),
      thinking: this.#actorSession.getState(profile).thinking,
      elicitations: this.#activeElicitationsForActor(profile.id),
    };
  }

  async send(member: Member, rawText: unknown): Promise<ChatTurn> {
    const text = validateChatMessage(rawText);
    const profile = actorProfileForMember(member);
    this.#ensureInternalActorSubscription(profile);

    const observedMemberCursors = new Map<string, string>();
    const unsubCapture = this.#actorSession.subscribe(profile, {
      onMessage: (rawMessage) => {
        if (rawMessage.role === "user") {
          const cursor = cursorForThreadMessage(rawMessage);
          if (cursor) observedMemberCursors.set(rawMessage.messageId, cursor);
        }
      },
    });

    let result: Awaited<ReturnType<PlurnkActorSession["send"]>>;
    try {
      result = await this.#actorSession.send(profile, text, {
        signal: AbortSignal.timeout(this.#turnTimeoutMs),
      });
    } finally {
      unsubCapture();
    }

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

    const memberMessage = createChatMessage(
      result.messageId,
      "member",
      text,
      observedMemberCursors.get(result.messageId),
    );
    const renderedReplies = result.replies
      .map(renderThreadMessage)
      .filter((msg): msg is ChatMessage => msg !== null);
    const avatarMessage =
      renderedReplies.at(-1) ?? createChatMessage(`${result.messageId}:done`, "avatar", "");

    return {
      memberMessage,
      avatarMessage,
      messages: [memberMessage, ...(avatarMessage.text.length > 0 ? renderedReplies : [])],
    };
  }

  async sendEvent(
    member: Member,
    rawText: unknown,
    options: { source: string; messageId?: string },
  ): Promise<void> {
    const text = validateChatMessage(rawText);
    const profile = actorProfileForMember(member);
    this.#ensureInternalActorSubscription(profile);
    await this.#actorSession.sendEvent(profile, text, {
      source: options.source,
      ...(options.messageId ? { messageId: options.messageId } : {}),
      waitForReply: false,
      signal: AbortSignal.timeout(this.#turnTimeoutMs),
    });
  }

  subscribe(member: Member, listener: (message: ChatMessage) => void): () => void {
    return this.subscribeEvents(member, { onMessage: listener });
  }

  subscribeEvents(member: Member, handlers: ChatStreamHandlers): () => void {
    if (this.#closed) return () => {};
    const profile = actorProfileForMember(member);
    this.#ensureInternalActorSubscription(profile);

    let set = this.#streamHandlersByActor.get(profile.id);
    if (!set) {
      set = new Set();
      this.#streamHandlersByActor.set(profile.id, set);
    }
    set.add(handlers);

    try {
      handlers.onState?.({ thinking: this.#actorSession.getState(profile).thinking });
    } catch {
      // Handler errors never break subscription registration.
    }
    if (handlers.onElicitation) {
      for (const elicitation of this.#activeElicitationsForActor(profile.id)) {
        try {
          handlers.onElicitation(elicitation);
        } catch {
          // Handler errors never break subscription registration.
        }
      }
    }

    void this.#actorSession.open().catch(() => undefined);

    return () => {
      const current = this.#streamHandlersByActor.get(profile.id);
      if (current) {
        current.delete(handlers);
        if (current.size === 0) {
          this.#streamHandlersByActor.delete(profile.id);
        }
      }
    };
  }

  async resolveElicitation(
    member: Member,
    elicitationId: string,
    submission: Record<string, unknown>,
  ): Promise<{ id: string; action: "accept" | "cancel" }> {
    const profile = actorProfileForMember(member);
    this.#ensureInternalActorSubscription(profile);
    await this.#actorSession.open();

    const trimmedId = elicitationId.trim();
    const record = this.#activeGates.get(trimmedId);
    if (!record || record.actorId !== profile.id || record.gate.settled) {
      throw new NotFoundError("That question is no longer active.");
    }

    const rawAction = typeof submission._action === "string" ? submission._action.trim() : "";
    if (rawAction === "cancel") {
      this.#settleGateRecord(record.gate.id);
      record.gate.cancel();
      return { id: record.gate.id, action: "cancel" };
    }

    const content: Record<string, string | boolean | string[]> = {};
    for (const field of record.elicitation.fields) {
      const rawValue = submission[`field_${field.name}`];
      if (field.kind === "single_select") {
        const value = typeof rawValue === "string" ? rawValue.trim() : "";
        if (!value) {
          if (field.required) {
            throw new InputError("Please choose an option.");
          }
          continue;
        }
        const matched = field.options.some((option) => option.value === value);
        if (!matched) {
          throw new InputError("Selected option is not valid for this question.");
        }
        content[field.name] = field.booleanChoice ? value === "true" : value;
        continue;
      }

      if (field.kind === "multi_select") {
        const rawList = Array.isArray(rawValue)
          ? rawValue
          : typeof rawValue === "string"
            ? [rawValue]
            : [];
        const allowed = new Set(field.options.map((option) => option.value));
        const values = [
          ...new Set(
            rawList
              .filter((item): item is string => typeof item === "string")
              .map((item) => item.trim())
              .filter((item) => item.length > 0),
          ),
        ];
        if (values.some((item) => !allowed.has(item))) {
          throw new InputError("Selected option is not valid for this question.");
        }
        if (field.required && values.length === 0) {
          throw new InputError("Please select at least one option.");
        }
        if (values.length > 0 || field.required) {
          content[field.name] = values;
        }
        continue;
      }

      const textValue = typeof rawValue === "string" ? rawValue.trim() : "";
      if (!textValue) {
        if (field.required) {
          throw new InputError("Please enter an answer.");
        }
        continue;
      }
      if (textValue.length > 2000) {
        throw new InputError("Answer must contain 2,000 characters or fewer.");
      }
      content[field.name] = textValue;
    }

    this.#settleGateRecord(record.gate.id);
    record.gate.accept(content);
    return { id: record.gate.id, action: "accept" };
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    for (const off of this.#internalUnsubscribers.values()) {
      off();
    }
    this.#internalUnsubscribers.clear();
    this.#streamHandlersByActor.clear();
    this.#activeGates.clear();
    this.#actorSession.close();
  }

  #activeElicitationsForActor(actorId: string): ChatElicitation[] {
    const active: ChatElicitation[] = [];
    for (const [gateId, record] of this.#activeGates.entries()) {
      if (record.gate.settled) {
        this.#activeGates.delete(gateId);
        continue;
      }
      if (record.actorId === actorId) {
        active.push(record.elicitation);
      }
    }
    return active;
  }

  #settleGateRecord(gateId: string): void {
    const existing = this.#activeGates.get(gateId);
    if (!existing) return;
    this.#activeGates.delete(gateId);
    const listeners = this.#streamHandlersByActor.get(existing.actorId);
    if (!listeners) return;
    for (const handler of listeners) {
      try {
        handler.onElicitationSettled?.({ id: gateId });
      } catch {
        // Handler failures never break elicitation settlement fan-out.
      }
    }
  }

  #ensureInternalActorSubscription(profile: PlurnkActorProfile): void {
    if (this.#closed || this.#internalUnsubscribers.has(profile.id)) return;
    const off = this.#actorSession.subscribe(profile, {
      onMessage: (rawMessage) => {
        const rendered = renderThreadMessage(rawMessage);
        if (!rendered) return;
        const listeners = this.#streamHandlersByActor.get(profile.id);
        if (!listeners) return;
        for (const handler of listeners) {
          try {
            handler.onMessage?.(rendered);
          } catch {
            // Listener failures never break actor message fan-out.
          }
        }
      },
      onState: (state) => {
        const listeners = this.#streamHandlersByActor.get(profile.id);
        if (!listeners) return;
        for (const handler of listeners) {
          try {
            handler.onState?.({ thinking: state.thinking });
          } catch {
            // Listener failures never break actor state fan-out.
          }
        }
      },
      onElicitation: (gate) => {
        if (gate.settled) return;
        const projected = projectQuestionElicitation(gate);
        if (!projected) {
          gate.decline();
          return;
        }
        const isNew = !this.#activeGates.has(gate.id);
        this.#activeGates.set(gate.id, {
          actorId: profile.id,
          gate,
          elicitation: projected,
        });
        if (isNew) {
          gate.onCancelled(() => {
            this.#settleGateRecord(gate.id);
          });
          void gate.responsePromise.finally(() => {
            this.#settleGateRecord(gate.id);
          });
        }
        const listeners = this.#streamHandlersByActor.get(profile.id);
        if (!listeners) return;
        for (const handler of listeners) {
          try {
            handler.onElicitation?.(projected);
          } catch {
            // Listener failures never break actor elicitation fan-out.
          }
        }
      },
    });
    this.#internalUnsubscribers.set(profile.id, off);
  }

  async #readHistoryAfter(
    profile: PlurnkActorProfile,
    afterRaw: string,
    limit: number,
  ): Promise<ChatMessage[]> {
    if (REPLAY_CURSOR_RE.test(afterRaw)) {
      const page = await this.#actorSession.history(profile, { afterCursor: afterRaw, limit });
      return page.messages
        .map(renderThreadMessage)
        .filter((msg): msg is ChatMessage => msg !== null);
    }
    if (BARE_COORDINATE_RE.test(afterRaw)) {
      const page = await this.#actorSession.history(profile, {
        afterCursor: `after:${afterRaw}`,
        limit,
      });
      return page.messages
        .map(renderThreadMessage)
        .filter((msg): msg is ChatMessage => msg !== null);
    }
    const loopMatch = LOOP_CURSOR_RE.exec(afterRaw);
    if (loopMatch?.[1]) {
      const page = await this.#actorSession.history(profile, {
        after: Number(loopMatch[1]),
        limit,
      });
      return page.messages
        .map(renderThreadMessage)
        .filter((msg): msg is ChatMessage => msg !== null);
    }
    const directLoop = parsePositiveInt(afterRaw);
    if (directLoop !== undefined) {
      const page = await this.#actorSession.history(profile, { after: directLoop, limit });
      return page.messages
        .map(renderThreadMessage)
        .filter((msg): msg is ChatMessage => msg !== null);
    }

    const collected: ChatMessage[] = [];
    let cursor: ActorHistoryPageOptions | undefined = { limit };
    for (let step = 0; step < MAXIMUM_FALLBACK_SCAN_STEPS && cursor; step += 1) {
      const page = await this.#actorSession.history(profile, cursor);
      const rendered = page.messages
        .map(renderThreadMessage)
        .filter((msg): msg is ChatMessage => msg !== null);
      collected.unshift(...rendered);
      const matchIndex = collected.findIndex((entry) => entry.id === afterRaw);
      if (matchIndex >= 0) {
        return collected.slice(matchIndex + 1);
      }
      cursor = page.older ? { ...page.older, limit } : undefined;
    }
    return [];
  }

  async #readHistoryBeforeMessageId(
    profile: PlurnkActorProfile,
    beforeId: string,
    limit: number,
  ): Promise<{ messages: ChatMessage[]; nextCursor: string | null }> {
    const collected: ChatMessage[] = [];
    let cursor: ActorHistoryPageOptions | undefined = { limit };
    for (let step = 0; step < MAXIMUM_FALLBACK_SCAN_STEPS && cursor; step += 1) {
      const page = await this.#actorSession.history(profile, cursor);
      const rendered = page.messages
        .map(renderThreadMessage)
        .filter((msg): msg is ChatMessage => msg !== null);
      collected.unshift(...rendered);
      const matchIndex = collected.findIndex((entry) => entry.id === beforeId);
      cursor = page.older ? { ...page.older, limit } : undefined;
      if (matchIndex > 0) {
        const start = Math.max(0, matchIndex - limit);
        const slice = collected.slice(start, matchIndex);
        return {
          messages: slice,
          nextCursor: start > 0 ? (slice[0]?.id ?? null) : encodeOlderCursor(page.older),
        };
      }
      if (matchIndex === 0 && !cursor) {
        return { messages: [], nextCursor: null };
      }
    }
    return { messages: [], nextCursor: null };
  }
}
