import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { Duplex } from "node:stream";
import { describe, test } from "node:test";
import { Problems } from "@plurnk/plurnk-contracts";
import { InputError, NotFoundError } from "../errors.ts";
import type { Member } from "../planner/Planner.ts";
import PlurnkChatGateway, {
  actorIdForMember,
  actorProfileForMember,
  DEFAULT_COACHING_SESSION_SCOPES,
  type PlurnkActorProfile,
  principalForMember,
} from "./PlurnkChatGateway.ts";

const ALICE: Member = {
  subject: "1001",
  uri: "acp://1001",
  username: "alice",
  displayName: "Alice",
  avatarUrl: null,
};

const BOB: Member = {
  subject: "1002",
  uri: "acp://1002",
  username: "bob",
  displayName: "Bob",
  avatarUrl: null,
};

interface MockHistoryEntry {
  id: string;
  loopSeq?: number;
  coordinate?: string;
  sessionUpdate: "user_message_chunk" | "agent_message_chunk";
  text: string;
  actor: string;
  actorProfile?: PlurnkActorProfile;
  actorProfiles?: PlurnkActorProfile[];
  actors?: string[];
  source?: string;
  repliedToSources?: string[];
  inReplyTo?: string;
  repliedToMessageIds?: string[];
  op?: string;
  completion?: number;
}

interface ResumeRecord {
  sessionId: string | null;
  replayFrom: unknown;
  projection: string | null;
  scopes: readonly string[] | null;
  visibility: string | null;
  attenuate: boolean | null;
  persona: string | null;
}

interface PromptRecord {
  actor: PlurnkActorProfile | string | null;
  messageId: string | null;
  text: string;
}

function loopOfEntry(entry: MockHistoryEntry, fallbackIndex: number): number {
  if (typeof entry.loopSeq === "number") return entry.loopSeq;
  if (entry.coordinate) {
    const first = Number(entry.coordinate.split("/")[0]);
    if (Number.isSafeInteger(first) && first > 0) return first;
  }
  return fallbackIndex + 1;
}

function compareCoordinates(left: string, right: string): number {
  const l = left.split("/").map(Number);
  const r = right.split("/").map(Number);
  return (l[0] ?? 0) - (r[0] ?? 0) || (l[1] ?? 0) - (r[1] ?? 0) || (l[2] ?? 0) - (r[2] ?? 0);
}

function normalizeMockActor(raw: unknown): PlurnkActorProfile | null {
  if (typeof raw === "string" && raw.trim()) {
    const id = raw.trim();
    return { id, handle: id };
  }
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const record = raw as Record<string, unknown>;
    if (typeof record.id === "string" && record.id.trim()) {
      const id = record.id.trim();
      const handle =
        typeof record.handle === "string" && record.handle.trim() ? record.handle.trim() : id;
      const name =
        typeof record.name === "string" && record.name.trim() ? record.name.trim() : undefined;
      return name ? { id, handle, name } : { id, handle };
    }
  }
  return null;
}

function entryMatchesActor(entry: MockHistoryEntry, target: string): boolean {
  if (entry.actor === target) return true;
  if (
    entry.actorProfile &&
    (entry.actorProfile.id === target || entry.actorProfile.handle === target)
  ) {
    return true;
  }
  if (entry.actorProfiles?.some((profile) => profile.id === target || profile.handle === target)) {
    return true;
  }
  if (entry.actors?.includes(target)) return true;
  if (entry.source?.startsWith(`acp://${encodeURIComponent(target)}/`)) return true;
  if (
    entry.repliedToSources?.some((src) => src.startsWith(`acp://${encodeURIComponent(target)}/`))
  ) {
    return true;
  }
  return false;
}

function toSessionUpdatePayload(item: MockHistoryEntry): Record<string, unknown> {
  return {
    sessionUpdate: item.sessionUpdate,
    messageId: item.id,
    content: { type: "text", text: item.text },
    _meta: {
      plurnk: {
        actor: item.actor,
        ...(item.coordinate ? { coordinate: item.coordinate } : {}),
        ...(item.actorProfile ? { actorProfile: item.actorProfile } : {}),
        ...(item.actorProfiles ? { actorProfiles: item.actorProfiles } : {}),
        ...(item.actors ? { actors: item.actors } : {}),
        ...(item.source ? { source: item.source } : {}),
        ...(item.inReplyTo ? { inReplyTo: item.inReplyTo } : {}),
        ...(item.repliedToMessageIds ? { repliedToMessageIds: item.repliedToMessageIds } : {}),
        ...(item.op ? { op: item.op } : {}),
        ...(item.completion !== undefined || item.actorProfiles || item.repliedToSources
          ? {
              receipt: {
                ...(item.completion !== undefined ? { completion: item.completion } : {}),
                ...(item.actorProfiles ? { repliedToActors: item.actorProfiles } : {}),
                ...(item.repliedToSources ? { repliedToSources: item.repliedToSources } : {}),
              },
            }
          : {}),
      },
    },
  };
}

function sendWsText(socket: Duplex, payload: unknown): void {
  const data = Buffer.from(JSON.stringify(payload), "utf8");
  const header =
    data.length < 126
      ? Buffer.from([0x81, data.length])
      : Buffer.from([0x81, 126, (data.length >> 8) & 0xff, data.length & 0xff]);
  socket.write(Buffer.concat([header, data]));
}

function attachWsFrameReader(
  socket: Duplex,
  onJsonMessage: (message: Record<string, unknown>) => void,
): void {
  let buffer = Buffer.alloc(0);
  socket.on("data", (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 2) {
      const firstByte = buffer[0] ?? 0;
      const secondByte = buffer[1] ?? 0;
      const opcode = firstByte & 0x0f;
      const masked = (secondByte & 0x80) !== 0;
      let length = secondByte & 0x7f;
      let offset = 2;
      if (length === 126) {
        if (buffer.length < 4) return;
        length = buffer.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (buffer.length < 10) return;
        length = Number(buffer.readBigUInt64BE(2));
        offset = 10;
      }
      const maskLength = masked ? 4 : 0;
      if (buffer.length < offset + maskLength + length) return;
      const mask = masked ? buffer.subarray(offset, offset + 4) : null;
      offset += maskLength;
      const payload = Buffer.from(buffer.subarray(offset, offset + length));
      buffer = buffer.subarray(offset + length);
      if (opcode === 0x08) {
        socket.end();
        return;
      }
      if (opcode !== 0x01) continue;
      if (mask) {
        for (let index = 0; index < payload.length; index += 1) {
          payload[index] = (payload[index] ?? 0) ^ (mask[index % 4] ?? 0);
        }
      }
      onJsonMessage(JSON.parse(payload.toString("utf8")) as Record<string, unknown>);
    }
  });
}

async function startMockPlurnkServer(
  initialHistory: MockHistoryEntry[] = [],
  { defaultLoopLimit = 20 }: { defaultLoopLimit?: number } = {},
): Promise<{
  baseUrl: string;
  close: () => Promise<void>;
  connectionCount: () => number;
  dropAllSockets: () => void;
  elicitationResponses: () => Array<{ id: number; result: unknown }>;
  emitElicitation: (id: number, params: Record<string, unknown>) => void;
  emitHibernatingAndDrop: () => void;
  httpMessageQueries: string[];
  permissionApprovals: () => number;
  permissionRejections: () => number;
  prompts: PromptRecord[];
  pushHistory: (entry: MockHistoryEntry) => void;
  replayCount: () => number;
  resumes: ResumeRecord[];
  setNextBehavior: (
    behavior: "normal" | "wait-then-done" | "provider-error" | "multi-actor-broadcast",
  ) => void;
}> {
  const prompts: PromptRecord[] = [];
  const resumes: ResumeRecord[] = [];
  const httpMessageQueries: string[] = [];
  const elicitationResults: Array<{ id: number; result: unknown }> = [];
  const history: MockHistoryEntry[] = [...initialHistory];
  const sockets = new Set<Duplex>();
  const socketSessionIds = new Map<Duplex, string>();
  let connections = 0;
  let replays = 0;
  let approvals = 0;
  let rejections = 0;
  let seq = 0;
  let loopSeq = initialHistory.reduce(
    (highest, entry, index) => Math.max(highest, loopOfEntry(entry, index)),
    1,
  );
  let nextBehavior: "normal" | "wait-then-done" | "provider-error" | "multi-actor-broadcast" =
    "normal";
  let boundPort = 0;

  const sendHistoryEntry = (socket: Duplex, sessionId: string, item: MockHistoryEntry): void => {
    sendWsText(socket, {
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId,
        update: toSessionUpdatePayload(item),
      },
    });
  };

  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", `http://127.0.0.1:${boundPort}`);
    if (req.method === "GET" && url.pathname === "/acp/2/entries") {
      const target = url.searchParams.get("target") ?? "";
      if (
        target !== "workspace:///charts/streak.svg" &&
        target !== "skill://scouts/rank/scout/square-knot.png"
      ) {
        res.writeHead(404, { "content-type": "application/problem+json" });
        res.end(JSON.stringify({ status: 404, detail: "Not found" }));
        return;
      }
      const isSkill = target.startsWith("skill://");
      const rev = isSkill ? "rev-knot-1" : "rev-streak-1";
      const etag = `"${rev}"`;
      const ifNoneMatch = req.headers["if-none-match"];
      if (typeof ifNoneMatch === "string" && ifNoneMatch.includes(rev)) {
        res.writeHead(304, { etag, "x-plurnk-revision": rev });
        res.end();
        return;
      }
      res.writeHead(200, {
        "content-type": isSkill ? "image/png" : "image/svg+xml",
        etag,
        "x-plurnk-revision": rev,
      });
      res.end(
        isSkill
          ? Buffer.from([0x89, 0x50, 0x4e, 0x47])
          : '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 4 4"><rect width="4" height="4"/></svg>',
      );
      return;
    }
    if (
      req.method === "GET" &&
      (url.pathname === "/acp/2/assistant/messages" || url.pathname === "/acp/2/9/messages")
    ) {
      httpMessageQueries.push(url.search);
      const actor = url.searchParams.get("actor")?.trim() ?? null;
      const beforeLoopRaw = url.searchParams.get("before");
      const beforeLoop = beforeLoopRaw ? Number(beforeLoopRaw) : Number.POSITIVE_INFINITY;
      const afterLoopRaw = url.searchParams.get("after");
      const afterLoop = afterLoopRaw ? Number(afterLoopRaw) : 0;
      const afterCursorRaw = url.searchParams.get("afterCursor");
      const limitLoops = Number(url.searchParams.get("limit") ?? String(defaultLoopLimit));

      const filtered = history
        .map((entry, index) => ({
          entry,
          loop: loopOfEntry(entry, index),
          coord: entry.coordinate ?? `${loopOfEntry(entry, index)}/1/${index + 1}`,
        }))
        .filter(({ entry, loop, coord }) => {
          if (loop >= beforeLoop) return false;
          if (loop <= afterLoop) return false;
          if (afterCursorRaw?.startsWith("after:")) {
            if (compareCoordinates(coord, afterCursorRaw.slice("after:".length)) <= 0) return false;
          } else if (afterCursorRaw?.startsWith("before:")) {
            if (compareCoordinates(coord, afterCursorRaw.slice("before:".length)) >= 0)
              return false;
          }
          return actor ? entryMatchesActor(entry, actor) : true;
        });

      const distinctLoops = [...new Set(filtered.map(({ loop }) => loop))].sort((a, b) => a - b);
      const selectedLoops = new Set(
        afterCursorRaw || afterLoopRaw
          ? distinctLoops.slice(0, limitLoops)
          : distinctLoops.slice(-limitLoops),
      );
      const pageEntries = filtered
        .filter(({ loop }) => selectedLoops.has(loop))
        .map(({ entry }) => toSessionUpdatePayload(entry));

      const oldestSelectedLoop =
        selectedLoops.size > 0 ? Math.min(...selectedLoops) : Number.POSITIVE_INFINITY;
      const hasOlder =
        !afterCursorRaw && !afterLoopRaw && distinctLoops.some((loop) => loop < oldestSelectedLoop);
      const historyLinks: Record<string, string> = {};
      if (hasOlder && Number.isFinite(oldestSelectedLoop)) {
        const olderUrl = new URL(url.toString());
        olderUrl.searchParams.set("before", String(oldestSelectedLoop));
        historyLinks.older = olderUrl.toString();
      }

      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(
        JSON.stringify({
          session: url.searchParams.get("session") ?? "2#assistant",
          updates: pageEntries,
          history: historyLinks,
        }),
      );
      return;
    }
    res.writeHead(405);
    res.end();
  });

  server.on("upgrade", (req: IncomingMessage, socket: Duplex) => {
    const url = new URL(req.url ?? "/acp", "http://127.0.0.1");
    assert.equal(url.pathname, "/acp");
    assert.equal(url.searchParams.get("passive"), "1");
    assert.equal(url.searchParams.get("access_token"), null);
    const key = req.headers["sec-websocket-key"];
    if (typeof key !== "string") {
      socket.destroy();
      return;
    }
    connections += 1;
    sockets.add(socket);
    socket.on("close", () => {
      sockets.delete(socket);
      socketSessionIds.delete(socket);
    });
    const accept = createHash("sha1")
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest("base64");
    socket.write(
      [
        "HTTP/1.1 101 Switching Protocols",
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Accept: ${accept}`,
        "\r\n",
      ].join("\r\n"),
    );

    attachWsFrameReader(socket, (message) => {
      if (message.method === undefined && message.id === 99) {
        const result = message.result as {
          outcome?: { outcome?: string; optionId?: string };
        } | null;
        const outcome = result?.outcome;
        if (
          outcome?.outcome === "selected" &&
          (outcome.optionId === "allow_once" || outcome.optionId === "allow_always")
        ) {
          approvals += 1;
        } else {
          rejections += 1;
        }
        return;
      }
      if (message.method === undefined && typeof message.id === "number" && message.id >= 500) {
        elicitationResults.push({ id: message.id, result: message.result });
        return;
      }
      if (message.method === "initialize") {
        sendWsText(socket, {
          jsonrpc: "2.0",
          id: message.id,
          result: {
            protocolVersion: 2,
            info: { name: "mock-plurnk", version: "14.0.0" },
            capabilities: {},
          },
        });
        return;
      }
      if (message.method === "session/resume") {
        const params = message.params as {
          sessionId?: string;
          replayFrom?: { type?: string; cursorId?: string } | null;
          _meta?: {
            plurnk?: {
              projection?: string;
              scopes?: readonly string[];
              visibility?: string;
              attenuate?: boolean;
              persona?: string | null;
            };
          };
        };
        const boundSessionId = params.sessionId ?? "assistant";
        const plurnkMeta = params._meta?.plurnk;
        const projection = plurnkMeta?.projection ?? null;
        const effectiveScopes = plurnkMeta?.scopes ?? DEFAULT_COACHING_SESSION_SCOPES;
        const effectiveVisibility = plurnkMeta?.visibility ?? "actor";
        const effectivePersona = plurnkMeta?.persona ?? null;
        socketSessionIds.set(socket, boundSessionId);
        resumes.push({
          sessionId: params.sessionId ?? null,
          replayFrom: params.replayFrom ?? null,
          projection,
          scopes: plurnkMeta?.scopes ?? null,
          visibility: plurnkMeta?.visibility ?? null,
          attenuate: plurnkMeta?.attenuate ?? null,
          persona: effectivePersona,
        });
        if (params.replayFrom?.type === "start") {
          replays += 1;
          for (const item of history) {
            sendHistoryEntry(socket, boundSessionId, item);
          }
          sendWsText(socket, {
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: boundSessionId,
              update: { sessionUpdate: "replay_complete" },
            },
          });
        } else if (
          params.replayFrom?.type === "_plurnk_cursor" &&
          typeof params.replayFrom.cursorId === "string" &&
          params.replayFrom.cursorId.startsWith("after:")
        ) {
          const cursorCoord = params.replayFrom.cursorId.slice("after:".length);
          const hasCursor = history.some((item) => item.coordinate === cursorCoord);
          if (!hasCursor) {
            sendWsText(socket, {
              jsonrpc: "2.0",
              id: message.id,
              error: {
                code: -32602,
                message: `Unknown replay cursor ${params.replayFrom.cursorId}`,
              },
            });
            return;
          }
          replays += 1;
          for (const item of history) {
            if (item.coordinate && compareCoordinates(item.coordinate, cursorCoord) > 0) {
              sendHistoryEntry(socket, boundSessionId, item);
            }
          }
          sendWsText(socket, {
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: boundSessionId,
              update: { sessionUpdate: "replay_complete" },
            },
          });
        }
        sendWsText(socket, {
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: boundSessionId,
            update: { sessionUpdate: "state_update", state: "idle" },
          },
        });
        sendWsText(socket, {
          jsonrpc: "2.0",
          id: message.id,
          result: {
            configOptions: [],
            availableCommands: [],
            _meta: {
              plurnk: {
                sessionId: 9,
                workspace: { id: 2, name: "assistant" },
                session: {
                  id: 9,
                  name: "assistant",
                  persona: effectivePersona,
                  capabilityScope: [...effectiveScopes],
                  visibility: effectiveVisibility,
                },
              },
            },
          },
        });
        return;
      }
      if (message.method === "session/prompt") {
        const params = message.params as {
          sessionId?: string;
          prompt?: Array<{ text?: string }>;
          _meta?: { plurnk?: { actor?: PlurnkActorProfile | string; messageId?: string } };
        };
        const boundSessionId = socketSessionIds.get(socket) ?? params.sessionId ?? "assistant";
        const text = params.prompt?.[0]?.text ?? "";
        const rawActor = params._meta?.plurnk?.actor ?? null;
        const actorProfile = normalizeMockActor(rawActor);
        const actorHandle = actorProfile?.handle ?? null;
        const messageId = params._meta?.plurnk?.messageId ?? `m_${++seq}`;
        const currentLoop = ++loopSeq;
        const userCoord = `${currentLoop}/1/${++seq}`;
        const sourceUri = actorProfile
          ? `acp://${encodeURIComponent(actorProfile.id)}/sessions/assistant/messages/${encodeURIComponent(messageId)}`
          : undefined;
        prompts.push({ actor: rawActor, messageId, text });
        const behavior = nextBehavior;
        nextBehavior = "normal";

        sendWsText(socket, {
          jsonrpc: "2.0",
          id: 99,
          method: "session/request_permission",
          params: {
            sessionId: boundSessionId,
            title: "Approve tool call",
            options: [
              { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
              { optionId: "reject_once", name: "Reject once", kind: "reject_once" },
            ],
          },
        });

        sendWsText(socket, {
          jsonrpc: "2.0",
          id: message.id,
          result: {
            messageId,
            _meta: {
              plurnk: {
                loopId: currentLoop,
                ...(actorHandle ? { actor: actorHandle } : {}),
                ...(actorProfile ? { actorProfile } : {}),
              },
            },
          },
        });

        if (actorProfile && actorHandle) {
          history.push({
            id: messageId,
            loopSeq: currentLoop,
            coordinate: userCoord,
            sessionUpdate: "user_message_chunk",
            text,
            actor: actorHandle,
            actorProfile,
            source: sourceUri,
            op: "send",
          });
        }

        // Baseline idle without stopReason must never settle a pending prompt.
        sendWsText(socket, {
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: boundSessionId,
            update: { sessionUpdate: "state_update", state: "idle" },
          },
        });

        sendWsText(socket, {
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: boundSessionId,
            update: {
              sessionUpdate: "user_message_chunk",
              messageId,
              content: { type: "text", text },
              _meta: {
                plurnk: {
                  coordinate: userCoord,
                  ...(actorHandle ? { actor: actorHandle } : {}),
                  ...(actorProfile ? { actorProfile } : {}),
                  ...(sourceUri ? { source: sourceUri } : {}),
                  op: "send",
                },
              },
            },
          },
        });

        sendWsText(socket, {
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: boundSessionId,
            update: {
              sessionUpdate: "_plurnk_telemetry",
              _meta: {
                plurnk: {
                  status: {
                    openMessages: [
                      {
                        id: messageId,
                        ...(actorHandle ? { actor: actorHandle } : {}),
                        ...(actorProfile ? { actorProfile } : {}),
                      },
                    ],
                  },
                },
              },
            },
          },
        });

        if (behavior === "provider-error") {
          sendWsText(socket, {
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: boundSessionId,
              update: {
                sessionUpdate: "notice",
                severity: "error",
                title: "provider:error",
                description: "429 RESOURCE_EXHAUSTED",
              },
            },
          });
          sendWsText(socket, {
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: boundSessionId,
              update: {
                sessionUpdate: "state_update",
                state: "idle",
                stopReason: "refusal",
                _meta: {
                  plurnk: {
                    ...(actorHandle ? { actor: actorHandle } : {}),
                    ...(actorProfile ? { actorProfile } : {}),
                    status: { openMessages: [] },
                    terminal: {
                      problem: Problems.create(
                        "provider",
                        "rate-limit",
                        429,
                        "429 RESOURCE_EXHAUSTED: spending cap reached",
                      ),
                    },
                  },
                },
              },
            },
          });
          return;
        }

        if (behavior === "wait-then-done") {
          const progressId = `${currentLoop}/1/${++seq}`;
          const progressText = "Checking your tasks...";
          if (actorProfile && actorHandle) {
            history.push({
              id: progressId,
              loopSeq: currentLoop,
              coordinate: progressId,
              sessionUpdate: "agent_message_chunk",
              text: progressText,
              actor: actorHandle,
              actorProfile,
              actorProfiles: [actorProfile],
              actors: [actorHandle],
              repliedToSources: sourceUri ? [sourceUri] : undefined,
              inReplyTo: messageId,
              repliedToMessageIds: [messageId],
              op: "send",
            });
          }
          sendWsText(socket, {
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: boundSessionId,
              update: {
                sessionUpdate: "agent_message_chunk",
                messageId: progressId,
                content: { type: "text", text: progressText },
                _meta: {
                  plurnk: {
                    coordinate: progressId,
                    op: "send",
                    ...(actorHandle ? { actor: actorHandle } : {}),
                    ...(actorProfile ? { actorProfile, actorProfiles: [actorProfile] } : {}),
                    actors: actorHandle ? [actorHandle] : [],
                    inReplyTo: messageId,
                    repliedToMessageIds: [messageId],
                    receipt: {
                      ...(actorProfile ? { repliedToActors: [actorProfile] } : {}),
                      ...(sourceUri ? { repliedToSources: [sourceUri] } : {}),
                    },
                  },
                },
              },
            },
          });
        }

        const replyMsgId = `${currentLoop}/2/${++seq}`;
        const replyText = `Assistant heard (${actorHandle}): ${text}`;
        const replyProfiles: PlurnkActorProfile[] =
          behavior === "multi-actor-broadcast"
            ? [actorProfileForMember(ALICE), actorProfileForMember(BOB)]
            : actorProfile
              ? [actorProfile]
              : [];
        const replyActors = replyProfiles.map((profile) => profile.handle);
        const repliedToSources =
          behavior === "multi-actor-broadcast"
            ? [
                `acp://1001/sessions/assistant/messages/${encodeURIComponent(messageId)}`,
                `acp://1002/sessions/assistant/messages/${encodeURIComponent(messageId)}`,
              ]
            : sourceUri
              ? [sourceUri]
              : [];
        if (actorHandle) {
          history.push({
            id: replyMsgId,
            loopSeq: currentLoop,
            coordinate: replyMsgId,
            sessionUpdate: "agent_message_chunk",
            text: replyText,
            actor: actorHandle,
            ...(replyProfiles[0]
              ? { actorProfile: replyProfiles[0], actorProfiles: replyProfiles }
              : {}),
            actors: replyActors,
            repliedToSources,
            inReplyTo: messageId,
            repliedToMessageIds: [messageId],
            op: "done",
            completion: 200,
          });
        }

        sendWsText(socket, {
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: boundSessionId,
            update: {
              sessionUpdate: "agent_message_chunk",
              messageId: replyMsgId,
              content: { type: "text", text: replyText },
              _meta: {
                plurnk: {
                  coordinate: replyMsgId,
                  op: "done",
                  ...(actorHandle ? { actor: actorHandle } : {}),
                  ...(replyProfiles[0]
                    ? { actorProfile: replyProfiles[0], actorProfiles: replyProfiles }
                    : {}),
                  actors: replyActors,
                  inReplyTo: messageId,
                  repliedToMessageIds: [messageId],
                  receipt: {
                    completion: 200,
                    ...(replyProfiles.length > 0 ? { repliedToActors: replyProfiles } : {}),
                    ...(repliedToSources.length > 0 ? { repliedToSources } : {}),
                  },
                },
              },
            },
          },
        });

        sendWsText(socket, {
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: boundSessionId,
            update: {
              sessionUpdate: "state_update",
              state: "idle",
              stopReason: "end_turn",
              _meta: {
                plurnk: {
                  status: { openMessages: [] },
                },
              },
            },
          },
        });
      }
    });
  });

  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", () => resolveListen()));
  const address = server.address();
  boundPort = typeof address === "object" && address ? address.port : 0;
  return {
    baseUrl: `http://127.0.0.1:${boundPort}`,
    close: () =>
      new Promise<void>((resolveClose) => {
        server.closeAllConnections();
        server.close(() => resolveClose());
      }),
    connectionCount: () => connections,
    dropAllSockets: () => {
      for (const socket of sockets) socket.destroy();
    },
    elicitationResponses: () => [...elicitationResults],
    emitElicitation: (id: number, params: Record<string, unknown>) => {
      for (const socket of sockets) {
        const boundSessionId = socketSessionIds.get(socket) ?? "2#assistant";
        sendWsText(socket, {
          jsonrpc: "2.0",
          id,
          method: "elicitation/create",
          params: {
            scope: "session",
            sessionId: boundSessionId,
            ...params,
          },
        });
      }
    },
    emitHibernatingAndDrop: () => {
      for (const socket of [...sockets]) {
        const boundSessionId = socketSessionIds.get(socket) ?? "assistant";
        sendWsText(socket, {
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: boundSessionId,
            update: {
              sessionUpdate: "_plurnk_telemetry",
              _meta: {
                plurnk: {
                  hibernating: {
                    idleSince: "2026-12-05T21:00:00.000Z",
                    nextWakeAt: null,
                  },
                },
              },
            },
          },
        });
        socket.end();
      }
    },
    httpMessageQueries,
    permissionApprovals: () => approvals,
    permissionRejections: () => rejections,
    prompts,
    pushHistory: (entry: MockHistoryEntry) => {
      history.push(entry);
    },
    replayCount: () => replays,
    resumes,
    setNextBehavior: (behavior) => {
      nextBehavior = behavior;
    },
  };
}

describe("PlurnkChatGateway", () => {
  test("attaches without full-session replay, multiplexes members over one loopback ACP WebSocket, and preserves history across reconnects", async () => {
    const mock = await startMockPlurnkServer();
    const gateway = new PlurnkChatGateway({ baseUrl: mock.baseUrl, turnTimeoutMs: 5_000 });
    try {
      const aliceStream: Array<{ id: string; sender: string; text: string }> = [];
      const bobStream: Array<{ id: string; sender: string; text: string }> = [];
      const unsubAlice = gateway.subscribe(ALICE, (message) => {
        aliceStream.push({ id: message.id, sender: message.sender, text: message.text });
      });
      const unsubBob = gateway.subscribe(BOB, (message) => {
        bobStream.push({ id: message.id, sender: message.sender, text: message.text });
      });

      mock.setNextBehavior("wait-then-done");
      const [aliceTurn, bobTurn] = await Promise.all([
        gateway.send(ALICE, "What are my tasks?"),
        gateway.send(BOB, "Bob message"),
      ]);

      assert.equal(
        mock.connectionCount(),
        1,
        "one persistent loopback WebSocket serves all actors",
      );
      assert.equal(mock.replayCount(), 0, "initial attach uses replayFrom: null");
      assert.deepEqual(mock.resumes[0], {
        sessionId: "assistant",
        replayFrom: null,
        projection: "messages",
        scopes: [...DEFAULT_COACHING_SESSION_SCOPES],
        visibility: "actor",
        attenuate: true,
        persona: null,
      });
      assert.equal(aliceTurn.memberMessage.text, "What are my tasks?");
      assert.equal(aliceTurn.avatarMessage.text, "Assistant heard (alice): What are my tasks?");
      assert.equal(bobTurn.avatarMessage.text, "Assistant heard (bob): Bob message");

      assert.deepEqual(
        aliceStream.map((entry) => [entry.sender, entry.text]),
        [
          ["member", "What are my tasks?"],
          ["avatar", "Checking your tasks..."],
          ["avatar", "Assistant heard (alice): What are my tasks?"],
        ],
      );
      assert.deepEqual(
        bobStream.map((entry) => [entry.sender, entry.text]),
        [
          ["member", "Bob message"],
          ["avatar", "Assistant heard (bob): Bob message"],
        ],
      );

      mock.setNextBehavior("multi-actor-broadcast");
      await gateway.send(ALICE, "Tell Bob hi too");
      assert.equal(bobStream.at(-1)?.text, "Assistant heard (alice): Tell Bob hi too");

      unsubAlice();
      unsubBob();

      const aliceHistory = await gateway.history(ALICE);
      assert.equal(aliceHistory.messages.length, 5);
      assert.ok(aliceTurn.memberMessage.cursor?.startsWith("after:"));
      const aliceAfterCursor = await gateway.history(ALICE, {
        after: aliceTurn.memberMessage.cursor,
      });
      assert.equal(aliceAfterCursor.messages.length, 4);
      const aliceAfterIdFallback = await gateway.history(ALICE, {
        after: aliceTurn.memberMessage.id,
      });
      assert.equal(aliceAfterIdFallback.messages.length, 4);

      mock.dropAllSockets();
      await new Promise((resolveTimer) => setTimeout(resolveTimer, 50));
      const aliceHistoryAfterReconnect = await gateway.history(ALICE);
      assert.equal(mock.connectionCount(), 2);
      assert.equal(aliceHistoryAfterReconnect.messages.length, 5);
      const bobHistory = await gateway.history(BOB);
      assert.equal(bobHistory.messages.length, 3);
      assert.equal(
        mock.permissionApprovals(),
        0,
        "unattended web gateway never auto-approves permission requests",
      );
      assert.ok(mock.permissionRejections() >= 1);
    } finally {
      gateway.close();
      await mock.close();
    }
  });

  test("paginates per-actor message history over HTTP /messages and follows history.older cursors on demand", async () => {
    const seeded: MockHistoryEntry[] = [];
    for (let loop = 1; loop <= 3; loop += 1) {
      seeded.push(
        {
          id: `alice-u-${loop}`,
          loopSeq: loop,
          coordinate: `${loop}/1/1`,
          sessionUpdate: "user_message_chunk",
          text: `Alice question ${loop}`,
          actor: "alice",
          actorProfile: actorProfileForMember(ALICE),
          source: `acp://1001/sessions/assistant/messages/alice-u-${loop}`,
          op: "send",
        },
        {
          id: `alice-a-${loop}`,
          loopSeq: loop,
          coordinate: `${loop}/1/2`,
          sessionUpdate: "agent_message_chunk",
          text: `Alice answer ${loop}`,
          actor: "alice",
          actorProfile: actorProfileForMember(ALICE),
          actorProfiles: [actorProfileForMember(ALICE)],
          actors: ["alice"],
          repliedToSources: [`acp://1001/sessions/assistant/messages/alice-u-${loop}`],
          inReplyTo: `alice-u-${loop}`,
          repliedToMessageIds: [`alice-u-${loop}`],
          op: "done",
          completion: 200,
        },
      );
    }
    // Add 4 trailing Bob loops so Alice is behind a small global window.
    for (let loop = 4; loop <= 7; loop += 1) {
      seeded.push({
        id: `bob-u-${loop}`,
        loopSeq: loop,
        coordinate: `${loop}/1/1`,
        sessionUpdate: "user_message_chunk",
        text: `Bob question ${loop}`,
        actor: "bob",
        actorProfile: actorProfileForMember(BOB),
        source: `acp://1002/sessions/assistant/messages/bob-u-${loop}`,
        op: "send",
      });
    }

    const mock = await startMockPlurnkServer(seeded, { defaultLoopLimit: 1 });
    // Force small 1-loop HTTP pages via custom fetch wrapper rewriting initial limit=1.
    const smallPageFetch: typeof globalThis.fetch = (input, init) => {
      const url = new URL(typeof input === "string" ? input : input.toString());
      if (url.pathname.endsWith("/messages") && !url.searchParams.has("before")) {
        url.searchParams.set("limit", "1");
      }
      return globalThis.fetch(url, init);
    };
    const gateway = new PlurnkChatGateway({
      baseUrl: mock.baseUrl,
      fetch: smallPageFetch,
      turnTimeoutMs: 5_000,
    });
    try {
      const page1 = await gateway.history(ALICE, { limit: 2 });
      assert.deepEqual(
        page1.messages.map((message) => message.text),
        ["Alice question 3", "Alice answer 3"],
      );
      assert.equal(page1.nextCursor, "before=3&limit=1");

      const page2 = await gateway.history(ALICE, { before: page1.nextCursor, limit: 2 });
      assert.deepEqual(
        page2.messages.map((message) => message.text),
        ["Alice question 2", "Alice answer 2"],
      );
      assert.equal(page2.nextCursor, "before=2&limit=1");

      const page3 = await gateway.history(ALICE, { before: page2.nextCursor, limit: 2 });
      assert.deepEqual(
        page3.messages.map((message) => message.text),
        ["Alice question 1", "Alice answer 1"],
      );
      assert.equal(page3.nextCursor, null);
    } finally {
      gateway.close();
      await mock.close();
    }
  });

  test("deduplicates concurrent and short-window identical sends while allowing retries after provider failures", async () => {
    const mock = await startMockPlurnkServer();
    const gateway = new PlurnkChatGateway({
      baseUrl: mock.baseUrl,
      dedupWindowMs: 5_000,
      turnTimeoutMs: 5_000,
    });
    try {
      const [turnA, turnB] = await Promise.all([
        gateway.send(ALICE, "Reading completed!"),
        gateway.send(ALICE, "Reading completed!"),
      ]);
      const turnC = await gateway.send(ALICE, "Reading completed!");
      assert.equal(mock.prompts.length, 1);
      assert.equal(turnA.memberMessage.id, turnB.memberMessage.id);
      assert.equal(turnA.memberMessage.id, turnC.memberMessage.id);

      mock.setNextBehavior("provider-error");
      await assert.rejects(
        () => gateway.send(ALICE, "Did my progress count?"),
        /429 RESOURCE_EXHAUSTED: spending cap reached/,
      );

      const retryTurn = await gateway.send(ALICE, "Did my progress count?");
      assert.equal(mock.prompts.length, 3);
      assert.equal(retryTurn.avatarMessage.text, "Assistant heard (alice): Did my progress count?");
    } finally {
      gateway.close();
      await mock.close();
    }
  });

  test("validates message bounds and sanitizes fallback principals", async () => {
    assert.equal(principalForMember(ALICE), "alice");
    assert.equal(actorIdForMember(ALICE), "1001");
    assert.deepEqual(actorProfileForMember(ALICE), {
      id: "1001",
      handle: "alice",
      name: "Alice",
    });
    assert.equal(principalForMember({ ...ALICE, username: "Alice Member!" }), "Alice_Member");
    assert.equal(actorIdForMember({ ...ALICE, subject: "agent:inspector" }), "agent:inspector");
    assert.equal(actorIdForMember({ ...ALICE, subject: "bad/subject" }), "alice");
    const mock = await startMockPlurnkServer();
    const gateway = new PlurnkChatGateway({ baseUrl: mock.baseUrl, workspace: "2" });
    try {
      await assert.rejects(() => gateway.send(ALICE, "   "), InputError);
      await assert.rejects(() => gateway.send(ALICE, "x".repeat(16_001)), InputError);
      await assert.rejects(
        () => gateway.sendEvent(ALICE, "   ", { source: "funishments:///play/essay#completed" }),
        InputError,
      );
      await gateway.sendEvent(ALICE, "e".repeat(48_000), {
        source: "funishments:///play/essay#completed",
      });
    } finally {
      gateway.close();
      await mock.close();
    }
  });

  test("preserves thread continuity across handle renames and isolates colliding handles by durable id", async () => {
    const seededHistory: MockHistoryEntry[] = [
      {
        id: "prior-user-1",
        loopSeq: 1,
        sessionUpdate: "user_message_chunk",
        text: "Earlier message under initial handle",
        actor: "alice_old",
        actorProfile: { id: "1001", handle: "alice_old" },
        source: "acp://1001/sessions/assistant/messages/prior-user-1",
        op: "send",
      },
      {
        id: "1/1/2",
        loopSeq: 1,
        sessionUpdate: "agent_message_chunk",
        text: "Earlier Assistant reply",
        actor: "alice_old",
        actorProfile: { id: "1001", handle: "alice_old" },
        actorProfiles: [{ id: "1001", handle: "alice_old" }],
        actors: ["alice_old"],
        repliedToSources: ["acp://1001/sessions/assistant/messages/prior-user-1"],
        inReplyTo: "prior-user-1",
        repliedToMessageIds: ["prior-user-1"],
        op: "done",
        completion: 200,
      },
    ];
    const mock = await startMockPlurnkServer(seededHistory);
    const gateway = new PlurnkChatGateway({ baseUrl: mock.baseUrl, turnTimeoutMs: 5_000 });
    try {
      const beforeNew = await gateway.history(ALICE);
      assert.deepEqual(
        beforeNew.messages.map((message) => [message.sender, message.text]),
        [
          ["member", "Earlier message under initial handle"],
          ["avatar", "Earlier Assistant reply"],
        ],
      );

      await gateway.send(ALICE, "Structured actor turn");
      assert.deepEqual(mock.prompts[0]?.actor, {
        id: "1001",
        handle: "alice",
        name: "Alice",
      });

      const merged = await gateway.history(ALICE);
      assert.deepEqual(
        merged.messages.map((message) => [message.sender, message.text]),
        [
          ["member", "Earlier message under initial handle"],
          ["avatar", "Earlier Assistant reply"],
          ["member", "Structured actor turn"],
          ["avatar", "Assistant heard (alice): Structured actor turn"],
        ],
      );

      const afterLegacy = await gateway.history(ALICE, { after: "1/1/2" });
      assert.equal(afterLegacy.messages.length, 2);
      assert.equal(afterLegacy.messages[0]?.text, "Structured actor turn");

      const renamedAlice: Member = {
        ...ALICE,
        username: "alice_renamed",
        displayName: "Alice Prime",
      };
      const freshGateway = new PlurnkChatGateway({ baseUrl: mock.baseUrl, turnTimeoutMs: 5_000 });
      try {
        await freshGateway.send(renamedAlice, "After rename");
        assert.deepEqual(mock.prompts[1]?.actor, {
          id: "1001",
          handle: "alice_renamed",
          name: "Alice Prime",
        });
        const afterRenameHistory = await freshGateway.history(renamedAlice);
        assert.deepEqual(
          afterRenameHistory.messages.map((message) => [message.sender, message.text]),
          [
            ["member", "Earlier message under initial handle"],
            ["avatar", "Earlier Assistant reply"],
            ["member", "Structured actor turn"],
            ["avatar", "Assistant heard (alice): Structured actor turn"],
            ["member", "After rename"],
            ["avatar", "Assistant heard (alice_renamed): After rename"],
          ],
        );

        const alexOne: Member = {
          subject: "2001",
          uri: "acp://2001",
          username: "alex",
          displayName: "Alex One",
          avatarUrl: null,
        };
        const alexTwo: Member = {
          subject: "2002",
          uri: "acp://2002",
          username: "alex",
          displayName: "Alex Two",
          avatarUrl: null,
        };
        await freshGateway.send(alexOne, "From Alex 1");
        await freshGateway.send(alexTwo, "From Alex 2");
        assert.deepEqual(
          (await freshGateway.history(alexOne)).messages.map((message) => message.text),
          ["From Alex 1", "Assistant heard (alex): From Alex 1"],
        );
        assert.deepEqual(
          (await freshGateway.history(alexTwo)).messages.map((message) => message.text),
          ["From Alex 2", "Assistant heard (alex): From Alex 2"],
        );
      } finally {
        freshGateway.close();
      }
    } finally {
      gateway.close();
      await mock.close();
    }
  });

  test("replays deltas via _plurnk_cursor across wakes and pauses reconnect during hibernation", async () => {
    const initialHistory: MockHistoryEntry[] = [
      {
        id: "initial-user-1",
        loopSeq: 1,
        coordinate: "1/1/1",
        sessionUpdate: "user_message_chunk",
        text: "Earlier prompt",
        actor: "alice",
        actorProfile: actorProfileForMember(ALICE),
        source: "acp://1001/sessions/assistant/messages/initial-user-1",
        op: "send",
      },
      {
        id: "1/1/2",
        loopSeq: 1,
        coordinate: "1/1/2",
        sessionUpdate: "agent_message_chunk",
        text: "Earlier reply",
        actor: "alice",
        actorProfile: actorProfileForMember(ALICE),
        actorProfiles: [actorProfileForMember(ALICE)],
        actors: ["alice"],
        repliedToSources: ["acp://1001/sessions/assistant/messages/initial-user-1"],
        inReplyTo: "initial-user-1",
        repliedToMessageIds: ["initial-user-1"],
        op: "done",
        completion: 200,
      },
    ];
    const mock = await startMockPlurnkServer(initialHistory);
    const gateway = new PlurnkChatGateway({ baseUrl: mock.baseUrl, turnTimeoutMs: 5_000 });
    try {
      const received: string[] = [];
      const unsub = gateway.subscribe(ALICE, (message) => {
        received.push(message.text);
      });

      const initial = await gateway.history(ALICE);
      assert.deepEqual(
        initial.messages.map((message) => message.text),
        ["Earlier prompt", "Earlier reply"],
      );
      assert.deepEqual(mock.resumes[0], {
        sessionId: "assistant",
        replayFrom: null,
        projection: "messages",
        scopes: [...DEFAULT_COACHING_SESSION_SCOPES],
        visibility: "actor",
        attenuate: true,
        persona: null,
      });

      await gateway.send(ALICE, "Live before hibernate");
      received.length = 0;

      mock.emitHibernatingAndDrop();
      await new Promise((resolveTimer) => setTimeout(resolveTimer, 1_200));
      assert.equal(mock.connectionCount(), 1, "hibernating passive gateway stays asleep");

      mock.pushHistory({
        id: "3/1/2",
        loopSeq: 3,
        coordinate: "3/1/2",
        sessionUpdate: "agent_message_chunk",
        text: "Delta reply while asleep",
        actor: "alice",
        actorProfile: actorProfileForMember(ALICE),
        actorProfiles: [actorProfileForMember(ALICE)],
        actors: ["alice"],
        repliedToSources: ["acp://1001/sessions/assistant/messages/initial-user-1"],
        op: "done",
        completion: 200,
      });

      const afterWake = await gateway.history(ALICE);
      assert.equal(mock.connectionCount(), 2);
      assert.equal(mock.resumes[1]?.sessionId, "2#assistant");
      assert.equal(mock.resumes[1]?.projection, "messages");
      assert.deepEqual(mock.resumes[1]?.replayFrom, {
        type: "_plurnk_cursor",
        cursorId: "after:2/2/2",
      });
      assert.deepEqual(received, ["Delta reply while asleep"]);
      assert.deepEqual(
        afterWake.messages.map((message) => message.text),
        [
          "Earlier prompt",
          "Earlier reply",
          "Live before hibernate",
          "Assistant heard (alice): Live before hibernate",
          "Delta reply while asleep",
        ],
      );

      unsub();
    } finally {
      gateway.close();
      await mock.close();
    }
  });

  test("renders native Plurnk skill:// and workspace:/// message attachments through authenticated same-origin routes", async () => {
    const attachmentHistory: MockHistoryEntry[] = [
      {
        id: "att-1",
        loopSeq: 1,
        coordinate: "1/1/2",
        sessionUpdate: "agent_message_chunk",
        text: "Here are your diagrams:",
        actor: "alice",
        actorProfile: actorProfileForMember(ALICE),
        actorProfiles: [actorProfileForMember(ALICE)],
        op: "done",
        completion: 200,
      },
    ];
    const mock = await startMockPlurnkServer(attachmentHistory);
    // Inject structured _meta.plurnk.attachments via custom fetch wrapper on /messages:
    const withAttachmentsFetch: typeof globalThis.fetch = async (input, init) => {
      const response = await globalThis.fetch(input, init);
      const url = new URL(typeof input === "string" ? input : input.toString());
      if (!url.pathname.endsWith("/messages")) return response;
      const payload = (await response.json()) as {
        session: string;
        updates: Array<Record<string, unknown>>;
        history: Record<string, string>;
      };
      for (const update of payload.updates) {
        const meta = update._meta as { plurnk: Record<string, unknown> };
        meta.plurnk.attachments = [
          {
            uri: "skill://scouts/rank/scout/square-knot.png",
            url: "/acp/2/entries?target=skill%3A%2F%2Fscouts%2Frank%2Fscout%2Fsquare-knot.png",
            name: "Square Knot",
            mimeType: "image/png",
          },
          {
            uri: "workspace:///charts/streak.svg",
            url: "/acp/2/entries?target=workspace%3A%2F%2F%2Fcharts%2Fstreak.svg",
            name: "Streak Chart",
            mimeType: "image/svg+xml",
          },
        ];
      }
      return new Response(JSON.stringify(payload), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };
    const gateway = new PlurnkChatGateway({
      baseUrl: mock.baseUrl,
      fetch: withAttachmentsFetch,
      turnTimeoutMs: 5_000,
    });
    try {
      const page = await gateway.history(ALICE);
      assert.equal(page.messages.length, 1);
      const html = page.messages[0]?.html ?? "";
      assert.match(
        html,
        /src="\/chat\/entries\?target=skill%3A%2F%2Fscouts%2Frank%2Fscout%2Fsquare-knot\.png"/u,
      );
      assert.match(
        html,
        /src="\/chat\/entries\?target=workspace%3A%2F%2F%2Fcharts%2Fstreak\.svg"/u,
      );

      const skillEntry200 = await gateway.readWorkspaceEntry(
        "skill://scouts/rank/scout/square-knot.png",
      );
      assert.equal(skillEntry200?.status, 200);
      assert.equal(skillEntry200?.etag, '"rev-knot-1"');
      const skillEntry304 = await gateway.readWorkspaceEntry(
        "skill://scouts/rank/scout/square-knot.png",
        { ifNoneMatch: skillEntry200?.etag },
      );
      assert.equal(skillEntry304?.status, 304);

      const entry200 = await gateway.readWorkspaceEntry("workspace:///charts/streak.svg");
      assert.equal(entry200?.status, 200);
      assert.equal(entry200?.etag, '"rev-streak-1"');
      const entry304 = await gateway.readWorkspaceEntry("workspace:///charts/streak.svg", {
        ifNoneMatch: entry200?.etag,
      });
      assert.equal(entry304?.status, 304);
      assert.equal(entry304?.etag, '"rev-streak-1"');
    } finally {
      gateway.close();
      await mock.close();
    }
  });

  test("streams actor-scoped onState thinking and resolves plurnk.question elicitations while declining unsupported schemas", async () => {
    const mock = await startMockPlurnkServer();
    const gateway = new PlurnkChatGateway({
      baseUrl: mock.baseUrl,
      workspace: "2",
      turnTimeoutMs: 5_000,
    });
    try {
      const aliceStates: boolean[] = [];
      const aliceElicitations: string[] = [];
      const aliceSettled: string[] = [];
      const bobElicitations: string[] = [];

      const unsubAlice = gateway.subscribeEvents(ALICE, {
        onState: ({ thinking }) => aliceStates.push(thinking),
        onElicitation: (elicitation) => aliceElicitations.push(elicitation.id),
        onElicitationSettled: ({ id }) => aliceSettled.push(id),
      });
      const unsubBob = gateway.subscribeEvents(BOB, {
        onElicitation: (elicitation) => bobElicitations.push(elicitation.id),
      });
      await gateway.actorSession.open();

      mock.emitElicitation(501, {
        mode: "form",
        toolCallId: "int:501",
        elicitationId: "int:501",
        message: "Pick your **next** merit badge:",
        requestedSchema: {
          type: "object",
          properties: {
            answer: {
              type: "string",
              enum: ["Botany", "Astronomy"],
            },
          },
          required: ["answer"],
        },
        _meta: {
          plurnk: {
            actor: "alice",
            actorProfile: actorProfileForMember(ALICE),
            interaction: {
              interactionId: 501,
              sessionId: 9,
              loopId: 1,
              turnId: 1,
              recipient: "acp://operator",
              targetActor: actorProfileForMember(ALICE),
              request: {
                toolName: "question",
                mode: "form",
                message: "Pick your **next** merit badge:",
                requestedSchema: {
                  type: "object",
                  properties: {
                    answer: {
                      type: "string",
                      enum: ["Botany", "Astronomy"],
                    },
                  },
                  required: ["answer"],
                },
              },
            },
          },
        },
      });

      await new Promise((r) => setTimeout(r, 30));
      assert.deepEqual(aliceElicitations, ["501"]);
      assert.deepEqual(bobElicitations, []);

      const alicePage = await gateway.history(ALICE);
      assert.equal(alicePage.elicitations?.length, 1);
      assert.equal(alicePage.elicitations?.[0]?.singleTap, true);

      // Cross-actor isolation: Bob cannot resolve Alice's elicitation!
      await assert.rejects(
        () => gateway.resolveElicitation(BOB, "501", { field_answer: "Botany" }),
        NotFoundError,
      );

      const resolved = await gateway.resolveElicitation(ALICE, "501", {
        field_answer: "Botany",
      });
      assert.deepEqual(resolved, { id: "501", action: "accept" });
      assert.deepEqual(aliceSettled, ["501"]);

      await new Promise((r) => setTimeout(r, 30));
      assert.deepEqual(mock.elicitationResponses()[0], {
        id: 501,
        result: { action: "accept", content: { answer: "Botany" } },
      });

      // Unsupported `mode: "url"` elicitation is automatically declined without hanging!
      mock.emitElicitation(502, {
        mode: "url",
        toolCallId: "int:502",
        elicitationId: "int:502",
        message: "Authorize external URL",
        url: "https://example.test/oauth",
        _meta: {
          plurnk: {
            actor: "alice",
            actorProfile: actorProfileForMember(ALICE),
          },
        },
      });
      await new Promise((r) => setTimeout(r, 30));
      assert.deepEqual(mock.elicitationResponses()[1], {
        id: 502,
        result: { action: "decline" },
      });
      assert.ok(aliceStates.includes(false));

      unsubAlice();
      unsubBob();
    } finally {
      gateway.close();
      await mock.close();
    }
  });
});
