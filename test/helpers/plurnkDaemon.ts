import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import Launch, { type LaunchedDaemon } from "@plurnk/plurnk-service/launch";

export interface RecordedLlmTurn {
  readonly kind: "send" | "event" | "unknown";
  readonly text: string;
  readonly rawContent: string;
  readonly rawMessages: ReadonlyArray<{ readonly role?: string; readonly content?: unknown }>;
}

export interface ScriptedToolCall {
  readonly name: string;
  readonly arguments: Record<string, unknown>;
}

export interface TestPlurnkDaemon {
  readonly url: string;
  readonly stateRoot: string;
  readonly daemon: LaunchedDaemon;
  readonly llmTurns: RecordedLlmTurn[];
  enqueueToolTurn(calls: readonly ScriptedToolCall[]): void;
  stop(): Promise<void>;
}

const LOG_BLOCK_PATTERN =
  /### log:\/\/\/\d+\/\d+\/\d+\/(send|event)[^\n]*\n([\s\S]*?)(?=\n\n## |\n\n### |$)/gu;

function extractTextFromMessageContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) =>
        part && typeof part === "object" && "text" in part && typeof part.text === "string"
          ? part.text
          : "",
      )
      .join("");
  }
  return "";
}

function extractLatestTurnInput(
  rawUserContent: string,
  rawMessages: ReadonlyArray<{ readonly role?: string; readonly content?: unknown }>,
): RecordedLlmTurn {
  const matches = [...rawUserContent.matchAll(LOG_BLOCK_PATTERN)];
  const latest = matches.at(-1);
  if (!latest) {
    return { kind: "unknown", text: "", rawContent: rawUserContent, rawMessages };
  }
  const rawBody = latest[2] ?? "";
  const lines = rawBody.split("\n");
  let isScheduleEvent = latest[1] === "event";
  const bodyLines: string[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
      try {
        const meta = JSON.parse(trimmed) as { source?: unknown };
        if (typeof meta.source === "string" && meta.source.startsWith("schedule://")) {
          isScheduleEvent = true;
        }
        continue;
      } catch {
        // Keep ordinary content lines that happen to start with braces.
      }
    }
    bodyLines.push(line.replace(/^\d+:/u, ""));
  }
  const kind = isScheduleEvent ? "event" : "send";
  const text = bodyLines.join("\n").trim();
  return { kind, text, rawContent: rawUserContent, rawMessages };
}

export async function startTestPlurnkDaemon({
  timeZone = "UTC",
  env: extraEnv = {},
}: {
  timeZone?: string;
  env?: Readonly<Record<string, string>>;
} = {}): Promise<TestPlurnkDaemon> {
  const llmTurns: RecordedLlmTurn[] = [];
  const scriptedTurns: Array<readonly ScriptedToolCall[]> = [];
  const mockLlmServer: Server = createServer(async (req, res) => {
    if (req.url?.endsWith("/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "gpt-4o-mini", context_length: 128_000 }] }));
      return;
    }

    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
      messages?: Array<{ role?: string; content?: unknown }>;
      stream?: boolean;
    };
    const rawMessages = body.messages ?? [];
    const lastUserMessage = [...rawMessages].reverse().find((m) => m.role === "user");
    const lastMessageContent = extractTextFromMessageContent(
      lastUserMessage?.content ?? rawMessages.at(-1)?.content,
    );
    const turnInput = extractLatestTurnInput(lastMessageContent, rawMessages);
    llmTurns.push(turnInput);

    const scripted = scriptedTurns.shift();
    const replyText =
      turnInput.text.toLowerCase() === "ping" ? "pong" : `Pong: ${turnInput.text || "ok"}`;
    const wireCalls = (
      scripted ?? [
        {
          name: "done",
          arguments: {
            aside: "responding to household member",
            text: replyText,
          },
        },
      ]
    ).map((call, index) => ({
      index,
      id: `call_${llmTurns.length}_${index}`,
      type: "function" as const,
      function: {
        name: call.name,
        arguments: JSON.stringify(call.arguments),
      },
    }));

    if (body.stream === false) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: `chatcmpl-${llmTurns.length}`,
          object: "chat.completion",
          created: Math.floor(Date.now() / 1000),
          model: "gpt-4o-mini",
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: null,
                tool_calls: wireCalls.map(({ index: _index, ...rest }) => rest),
              },
              finish_reason: "tool_calls",
            },
          ],
          usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
        }),
      );
      return;
    }

    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(
      `data: ${JSON.stringify({
        id: `chatcmpl-${llmTurns.length}`,
        object: "chat.completion.chunk",
        choices: [
          {
            index: 0,
            delta: {
              role: "assistant",
              tool_calls: wireCalls,
            },
            finish_reason: null,
          },
        ],
      })}\n\n`,
    );
    res.write(
      `data: ${JSON.stringify({
        id: `chatcmpl-${llmTurns.length}`,
        object: "chat.completion.chunk",
        choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
        usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
      })}\n\n`,
    );
    res.end("data: [DONE]\n\n");
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    mockLlmServer.once("error", rejectListen);
    mockLlmServer.listen(0, "127.0.0.1", () => resolveListen());
  });
  const llmAddress = mockLlmServer.address();
  const llmPort = typeof llmAddress === "object" && llmAddress ? llmAddress.port : 0;

  const stateRoot = await mkdtemp(join(tmpdir(), "funishments-plurnk-"));
  const serviceBin = resolve("node_modules/.bin/plurnk-service");
  const cleanEnv: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(cleanEnv)) {
    if (
      key.startsWith("PLURNK_AUTH_") ||
      key.startsWith("PLURNK_MCP_") ||
      key.startsWith("PLURNK_SKILLS_")
    ) {
      delete cleanEnv[key];
    }
  }

  let daemon: LaunchedDaemon;
  try {
    daemon = await Launch.start({
      command: [serviceBin, "start"],
      stateRoot,
      host: "127.0.0.1",
      port: 0,
      env: {
        ...cleanEnv,
        HOME: stateRoot,
        TZ: timeZone,
        PLURNK_MODEL_mock: "openai/gpt-4o-mini",
        PLURNK_BASEURL_mock: `http://127.0.0.1:${llmPort}/v1`,
        PLURNK_MODEL: "mock",
        OPENAI_API_KEY: "test-key",
        ...extraEnv,
      },
      readyTimeoutMs: 20_000,
      stopGraceMs: 5_000,
    });
  } catch (error) {
    mockLlmServer.closeAllConnections();
    await new Promise<void>((r) => mockLlmServer.close(() => r()));
    await rm(stateRoot, { recursive: true, force: true });
    throw error;
  }

  let stopped = false;
  return {
    url: daemon.url,
    stateRoot,
    daemon,
    llmTurns,
    enqueueToolTurn(calls) {
      scriptedTurns.push(calls);
    },
    async stop() {
      if (stopped) return;
      stopped = true;
      await daemon.stop();
      mockLlmServer.closeAllConnections();
      await new Promise<void>((r) => mockLlmServer.close(() => r()));
      await rm(stateRoot, { recursive: true, force: true });
    },
  };
}
