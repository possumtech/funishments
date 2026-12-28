import { readFile, rename, writeFile } from "node:fs/promises";
import { InputError } from "../errors.ts";
import type { Member } from "../planner/Planner.ts";
import type ChatGateway from "./ChatGateway.ts";
import type { ChatMessage, ChatPage, ChatStreamHandlers, ChatTurn } from "./ChatGateway.ts";
import { createChatMessage, renderChatMessageHtml } from "./renderChatMessage.ts";

const DEFAULT_PAGE_LIMIT = 20;
const MAXIMUM_PAGE_LIMIT = 100;
export const MAXIMUM_MESSAGE_LENGTH = 16_000;

interface PersistedState {
  sequence: number;
  threads: Record<string, ChatMessage[]>;
}

export function validateChatMessage(rawText: unknown): string {
  const text = typeof rawText === "string" ? rawText.trim() : "";
  if (!text || text.length > MAXIMUM_MESSAGE_LENGTH) {
    throw new InputError("Message must contain between 1 and 16,000 characters.");
  }
  return text;
}

export function validateEventMessage(rawText: unknown): string {
  const text = typeof rawText === "string" ? rawText.trim() : "";
  if (!text) {
    throw new InputError("Event message must be a non-empty string.");
  }
  return text;
}

function loopbackReply(text: string): string {
  return text.toLowerCase() === "ping" ? "pong" : `Pong: ${text}`;
}

export default class LoopbackChatGateway implements ChatGateway {
  readonly #threads = new Map<string, ChatMessage[]>();
  readonly #subscribers = new Map<string, Set<(message: ChatMessage) => void>>();
  readonly #defaultLimit: number;
  readonly #reply: (member: Member, text: string) => Promise<string> | string;
  readonly #storagePath: string | null;
  #loaded = false;
  #persistQueue: Promise<void> = Promise.resolve();
  #sequence = 0;

  constructor({
    defaultLimit = DEFAULT_PAGE_LIMIT,
    reply = (_member, text) => loopbackReply(text),
    storagePath = null,
  }: {
    defaultLimit?: number;
    reply?: (member: Member, text: string) => Promise<string> | string;
    storagePath?: string | null;
  } = {}) {
    this.#defaultLimit = defaultLimit;
    this.#reply = reply;
    this.#storagePath = storagePath;
  }

  async #ensureLoaded(): Promise<void> {
    if (this.#loaded) return;
    this.#loaded = true;
    if (!this.#storagePath) return;
    try {
      const raw = await readFile(this.#storagePath, "utf8");
      const parsed = JSON.parse(raw) as PersistedState;
      if (typeof parsed.sequence === "number" && Number.isSafeInteger(parsed.sequence)) {
        this.#sequence = parsed.sequence;
      }
      if (parsed.threads && typeof parsed.threads === "object") {
        for (const [subject, messages] of Object.entries(parsed.threads)) {
          if (subject.trim() && Array.isArray(messages)) {
            this.#threads.set(
              subject.trim(),
              messages.map((message) => ({
                ...message,
                cursor: message.cursor ?? message.id,
                html:
                  typeof message.html === "string" && message.html
                    ? message.html
                    : renderChatMessageHtml(message.text),
              })),
            );
          }
        }
      }
    } catch {
      // Ignore missing or unreadable state file on first boot.
    }
  }

  async #persist(): Promise<void> {
    if (!this.#storagePath) return;
    const storagePath = this.#storagePath;
    const write = this.#persistQueue.then(async () => {
      const threads: Record<string, ChatMessage[]> = {};
      for (const [subject, messages] of this.#threads.entries()) {
        threads[subject] = messages;
      }
      const temporaryPath = `${storagePath}.tmp`;
      await writeFile(
        temporaryPath,
        JSON.stringify({ sequence: this.#sequence, threads } satisfies PersistedState),
        "utf8",
      );
      await rename(temporaryPath, storagePath);
    });
    this.#persistQueue = write.then(
      () => undefined,
      () => undefined,
    );
    await write;
  }

  async history(
    member: Member,
    options: { after?: string | null; before?: string | null; limit?: number } = {},
  ): Promise<ChatPage> {
    await this.#ensureLoaded();
    const thread = this.#threads.get(member.subject) ?? [];
    const requestedLimit = options.limit ?? this.#defaultLimit;
    const limit = Math.min(Math.max(1, Math.trunc(requestedLimit)), MAXIMUM_PAGE_LIMIT);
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
    const endIndex = before ? thread.findIndex((message) => message.id === before) : thread.length;
    if (endIndex <= 0) {
      return { messages: [], nextCursor: null };
    }
    const startIndex = Math.max(0, endIndex - limit);
    const messages = thread.slice(startIndex, endIndex);
    const nextCursor = startIndex > 0 ? (messages[0]?.id ?? null) : null;
    return { messages, nextCursor, thinking: false, elicitations: [] };
  }

  async send(member: Member, rawText: unknown): Promise<ChatTurn> {
    await this.#ensureLoaded();
    const text = validateChatMessage(rawText);
    const replyText = await this.#reply(member, text);
    const thread = this.#threads.get(member.subject) ?? [];
    const memberId = String(++this.#sequence);
    const avatarId = String(++this.#sequence);
    const memberMessage = createChatMessage(memberId, "member", text, memberId);
    const avatarMessage = createChatMessage(avatarId, "avatar", replyText, avatarId);
    thread.push(memberMessage, avatarMessage);
    this.#threads.set(member.subject, thread);
    await this.#persist();
    const listeners = this.#subscribers.get(member.subject);
    if (listeners) {
      for (const listener of listeners) {
        listener(memberMessage);
        listener(avatarMessage);
      }
    }
    return {
      memberMessage,
      avatarMessage,
      messages: [memberMessage, avatarMessage],
    };
  }

  async sendEvent(
    member: Member,
    rawText: unknown,
    _options: { source: string; messageId?: string },
  ): Promise<void> {
    await this.#ensureLoaded();
    const text = validateEventMessage(rawText);
    const replyText = (await this.#reply(member, text)).trim();
    if (!replyText) return;
    const thread = this.#threads.get(member.subject) ?? [];
    const avatarId = String(++this.#sequence);
    const avatarMessage = createChatMessage(avatarId, "avatar", replyText, avatarId);
    thread.push(avatarMessage);
    this.#threads.set(member.subject, thread);
    await this.#persist();
    const listeners = this.#subscribers.get(member.subject);
    if (listeners) {
      for (const listener of listeners) {
        listener(avatarMessage);
      }
    }
  }

  subscribe(member: Member, listener: (message: ChatMessage) => void): () => void {
    let listeners = this.#subscribers.get(member.subject);
    if (!listeners) {
      listeners = new Set();
      this.#subscribers.set(member.subject, listeners);
    }
    listeners.add(listener);
    return () => {
      listeners?.delete(listener);
      if (listeners?.size === 0) this.#subscribers.delete(member.subject);
    };
  }

  subscribeEvents(member: Member, handlers: ChatStreamHandlers): () => void {
    handlers.onState?.({ thinking: false });
    if (!handlers.onMessage) return () => {};
    return this.subscribe(member, handlers.onMessage);
  }

  isThinking(): boolean {
    return false;
  }
}
