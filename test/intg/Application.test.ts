import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, test } from "node:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { SkillsClient } from "@modelcontextprotocol/client/ext/skills";
import SqlRite from "@possumtech/sqlrite";
import { issueAgentAccessToken } from "../../src/auth/AgentAccessToken.ts";
import type IdentityProvider from "../../src/auth/IdentityProvider.ts";
import type { AuthorizationRequest, OAuthTransaction } from "../../src/auth/IdentityProvider.ts";
import Config from "../../src/Config.ts";
import PlurnkChatGateway, { createPlurnkClient } from "../../src/chat/PlurnkChatGateway.ts";
import createApp from "../../src/createApp.ts";
import type { IdentityProfile } from "../../src/planner/Planner.ts";
import Planner from "../../src/planner/Planner.ts";
import { AcpPlurnkWorkspace } from "../../src/plurnk/PlurnkWorkspace.ts";
import { startTestPlurnkDaemon } from "../helpers/plurnkDaemon.ts";

const SESSION_SECRET = "integration-test-session-secret-that-is-long-enough";

class Browser {
  readonly #baseUrl: string;
  #cookie = "";

  constructor(baseUrl: string) {
    this.#baseUrl = baseUrl;
  }

  get cookie(): string {
    return this.#cookie;
  }

  async request(path: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    if (this.#cookie) headers.set("Cookie", this.#cookie);
    const response = await fetch(new URL(path, this.#baseUrl), {
      ...init,
      headers,
      redirect: "manual",
    });
    const setCookie = response.headers.getSetCookie()[0];
    if (setCookie) this.#cookie = setCookie.split(";", 1)[0] ?? "";
    return response;
  }
}

class ScriptedIdentityProvider implements IdentityProvider {
  readonly #profile: IdentityProfile;
  finishedTransaction?: OAuthTransaction;

  constructor(profile: IdentityProfile) {
    this.#profile = profile;
  }

  async begin(): Promise<AuthorizationRequest> {
    return {
      url: new URL("https://apis.roblox.test/authorize"),
      transaction: {
        state: "state-value",
        nonce: "nonce-value",
        codeVerifier: "verifier-value",
      },
    };
  }

  async finish(_callbackUrl: URL, transaction: OAuthTransaction): Promise<IdentityProfile> {
    this.finishedTransaction = transaction;
    return this.#profile;
  }
}

function csrf(html: string): string {
  const value = html.match(/name="_csrf" value="([^"]+)"/)?.[1];
  assert.ok(value, "page must render a CSRF token");
  return value;
}

function itemId(html: string): string {
  const value = html.match(/data-item-id="([a-z][a-z0-9-]*)"/)?.[1];
  assert.ok(value, "page must render a schedule alias item id");
  return value;
}

function formBody(properties: Record<string, string | string[]>): URLSearchParams {
  const body = new URLSearchParams();
  for (const [name, rawValue] of Object.entries(properties)) {
    for (const value of Array.isArray(rawValue) ? rawValue : [rawValue]) body.append(name, value);
  }
  return body;
}

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", () => resolveListen());
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return `http://127.0.0.1:${address.port}`;
}

async function close(server: Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((resolveClose, rejectClose) => {
    server.close((error) => (error ? rejectClose(error) : resolveClose()));
  });
}

describe("composed application", () => {
  let db: SqlRite;
  let planner: Planner;
  let server: Server;
  let stopSessionStore: () => void;
  let baseUrl: string;

  async function restartWithIdentity(
    profile: IdentityProfile,
    rosterSubjects: string,
    nodeEnv: "production" | "test" = "test",
  ): Promise<ScriptedIdentityProvider> {
    stopSessionStore();
    await close(server);
    const provider = new ScriptedIdentityProvider(profile);
    const config = Config.from({
      NODE_ENV: nodeEnv,
      FUNISHMENTS_PORT: "3004",
      FUNISHMENTS_BASE_URL:
        nodeEnv === "production" ? "https://funishments.example.com" : "http://127.0.0.1:3004",
      FUNISHMENTS_DB_PATH: ":memory:",
      FUNISHMENTS_SESSION_SECRET: SESSION_SECRET,
      ROBLOX_OAUTH_CLIENT_ID: "client-id",
      ROBLOX_OAUTH_CLIENT_SECRET: "client-secret",
      FUNISHMENTS_ROSTER_SUBJECTS: rosterSubjects,
    });
    await planner.synchronizeRoster(config.rosterSubjects);
    const composed = createApp({
      asset: (path) => `/${path}`,
      config,
      db,
      identityProvider: provider,
      planner,
    });
    stopSessionStore = () => composed.sessionStore.stop();
    server = createServer(composed.app);
    baseUrl = await listen(server);
    return provider;
  }

  beforeEach(async () => {
    db = await SqlRite.open({
      path: ":memory:",
      dir: ["migrations", "src"],
      enableForeignKeyConstraints: true,
    });
    planner = new Planner({
      db,
      clock: () => new Date("2026-08-23T16:00:00.000Z"),
      randomEmoji: () => "🎲",
    });
    const config = Config.from({
      NODE_ENV: "test",
      FUNISHMENTS_PORT: "3004",
      FUNISHMENTS_BASE_URL: "http://127.0.0.1:3004",
      FUNISHMENTS_DB_PATH: ":memory:",
      FUNISHMENTS_SESSION_SECRET: SESSION_SECRET,
      FUNISHMENTS_TEST_AUTH: "1",
      FUNISHMENTS_ROSTER_SUBJECTS: "1001,1002,1003",
    });
    const composed = createApp({
      asset: (path) => `/${path}`,
      config,
      db,
      identityProvider: null,
      planner,
    });
    stopSessionStore = () => composed.sessionStore.stop();
    server = createServer(composed.app);
    baseUrl = await listen(server);
  });

  afterEach(async () => {
    stopSessionStore();
    await close(server);
    await db.close();
  });

  test("one native-form list enforces assignee visibility and assigner completion", async () => {
    const alice = new Browser(baseUrl);
    const bob = new Browser(baseUrl);
    const charlie = new Browser(baseUrl);
    assert.equal((await alice.request("/__test__/signin/1001")).status, 303);
    assert.equal((await bob.request("/__test__/signin/1002")).status, 303);
    assert.equal((await charlie.request("/__test__/signin/1003")).status, 303);

    const aliceMember = await planner.memberBySubject("1001");
    const bobMember = await planner.memberBySubject("1002");
    assert.ok(aliceMember && bobMember);

    const newPage = await alice.request("/items/new");
    const newHtml = await newPage.text();
    const createResponse = await alice.request("/items", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: formBody({
        _csrf: csrf(newHtml),
        title: "Practice multiplication",
        emoji: "✖️",
        assignee_subject: bobMember.subject,
        starts_on: "2026-08-23",
        repeat: "daily",
        interval: "1",
      }),
    });
    assert.equal(createResponse.status, 303);

    const aliceHtml = await (await alice.request("/")).text();
    const bobHtml = await (await bob.request("/")).text();
    const charlieHtml = await (await charlie.request("/")).text();
    assert.match(aliceHtml, /data-page="task"/);
    assert.doesNotMatch(aliceHtml, /<h1><a href="\/" data-home>Funishments<\/a><\/h1>/);
    assert.equal((await alice.request("/live")).status, 404);
    assert.match(await (await alice.request("/chat")).text(), /data-page="chat"/);
    assert.match(await (await alice.request("/play")).text(), /data-page="play"/);

    const chatTurnResponse = await alice.request("/chat", {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: formBody({ _csrf: csrf(aliceHtml), message: "ping" }),
    });
    assert.equal(chatTurnResponse.status, 201);
    assert.deepEqual(await chatTurnResponse.json(), {
      memberMessage: {
        id: "1",
        cursor: "1",
        sender: "member",
        text: "ping",
        html: "<p>ping</p>",
      },
      avatarMessage: {
        id: "2",
        cursor: "2",
        sender: "avatar",
        text: "pong",
        html: "<p>pong</p>",
      },
      messages: [
        { id: "1", cursor: "1", sender: "member", text: "ping", html: "<p>ping</p>" },
        { id: "2", cursor: "2", sender: "avatar", text: "pong", html: "<p>pong</p>" },
      ],
    });
    const aliceChatPage = await (await alice.request("/chat/messages")).json();
    const bobChatPage = await (await bob.request("/chat/messages")).json();
    assert.equal(aliceChatPage.messages.length, 2);
    assert.equal(bobChatPage.messages.length, 0);
    assert.match(aliceHtml, /Practice multiplication/);
    assert.match(bobHtml, /Practice multiplication/);
    assert.doesNotMatch(charlieHtml, /Practice multiplication/);
    assert.match(aliceHtml, /data-status="assigner-incomplete"/);
    assert.match(bobHtml, /data-status="assigned-incomplete"/);
    assert.match(bobHtml, /data-visually-hidden>Assigned to Member 1002/);
    assert.match(bobHtml, /data-visually-hidden>Assigned by Member 1001/);
    assert.match(aliceHtml, /data-complete-form/);
    assert.doesNotMatch(bobHtml, /data-complete-form/);
    assert.match(bobHtml, /data-submit-form/);
    assert.match(aliceHtml, /data-edit-item[^>]*>📝<\/a>/);
    assert.doesNotMatch(bobHtml, /data-edit-item/);

    const id = itemId(aliceHtml);
    const forbidden = await bob.request(`/items/${id}/complete`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: formBody({ _csrf: csrf(bobHtml) }),
    });
    assert.equal(forbidden.status, 403);

    const submitted = await bob.request(`/items/${id}/submit`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: formBody({ _csrf: csrf(bobHtml) }),
    });
    assert.equal(submitted.status, 303);
    const submittedAliceHtml = await (await alice.request("/")).text();
    const submittedBobHtml = await (await bob.request("/")).text();
    assert.match(submittedAliceHtml, /data-status="assigner-submitted"/);
    assert.match(submittedBobHtml, /data-status="assigned-submitted"/);
    assert.match(submittedBobHtml, new RegExp(`action="/items/${id}/unsubmit"`));
    const bobChatAfterSubmit = await (await bob.request("/chat/messages")).json();
    assert.equal(
      bobChatAfterSubmit.messages.length,
      0,
      "human-assigned submissions do not wake Assistant",
    );

    const completed = await alice.request(`/items/${id}/complete`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: formBody({ _csrf: csrf(aliceHtml) }),
    });
    assert.equal(completed.status, 303);
    const completedAliceHtml = await (await alice.request("/")).text();
    const completedBobHtml = await (await bob.request("/")).text();
    assert.match(completedAliceHtml, /Practice multiplication/);
    assert.match(completedBobHtml, /Practice multiplication/);
    assert.match(completedAliceHtml, /data-status="assigner-verified"/);
    assert.match(completedBobHtml, /data-status="assigned-verified"/);
    assert.match(completedAliceHtml, /data-item-streak[^>]*>🔥 1<\/span>/);
    assert.match(completedBobHtml, /data-item-streak[^>]*>🔥 1<\/span>/);
    assert.match(completedAliceHtml, /data-edit-item[^>]*>📝<\/a>/);
    assert.match(completedAliceHtml, new RegExp(`action="/items/${id}/uncomplete"`));
    assert.doesNotMatch(completedBobHtml, /data-complete-form/);

    const aliceChatAfterComplete = await (await alice.request("/chat/messages")).json();
    assert.equal(
      aliceChatAfterComplete.messages.length,
      2,
      "human verification does not wake Assistant",
    );

    const forbiddenUncomplete = await bob.request(`/items/${id}/uncomplete`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: formBody({ _csrf: csrf(completedBobHtml) }),
    });
    assert.equal(forbiddenUncomplete.status, 403);

    const uncompleted = await alice.request(`/items/${id}/uncomplete`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: formBody({ _csrf: csrf(completedAliceHtml) }),
    });
    assert.equal(uncompleted.status, 303);
    const uncompletedAliceHtml = await (await alice.request("/")).text();
    const uncompletedBobHtml = await (await bob.request("/")).text();
    assert.match(uncompletedAliceHtml, /data-status="assigner-incomplete"/);
    assert.match(uncompletedBobHtml, /data-status="assigned-incomplete"/);

    const forbiddenDelete = await bob.request(`/items/${id}/delete`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: formBody({ _csrf: csrf(uncompletedBobHtml) }),
    });
    assert.equal(forbiddenDelete.status, 403);

    const deleted = await alice.request(`/items/${id}/delete`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: formBody({ _csrf: csrf(uncompletedAliceHtml) }),
    });
    assert.equal(deleted.status, 303);
    assert.doesNotMatch(
      await (await alice.request("/")).text(),
      /<span data-item-name>Practice multiplication<\/span>/,
    );
    assert.doesNotMatch(
      await (await bob.request("/")).text(),
      /<span data-item-name>Practice multiplication<\/span>/,
    );
  });

  test("rejects missing CSRF and provides a database-backed health path", async () => {
    const health = await fetch(new URL("/healthz", baseUrl));
    assert.equal(health.status, 200);
    assert.equal(health.headers.get("cache-control"), "no-store");
    assert.match(
      health.headers.get("content-security-policy") ?? "",
      /connect-src 'self' https:\/\/\*\.rbxcdn\.com/,
    );
    assert.doesNotMatch(health.headers.get("content-security-policy") ?? "", /ws:|wss:/);
    assert.deepEqual(await health.json(), { status: "ok" });

    const emojiData = await fetch(new URL("/emoji-data.json", baseUrl));
    assert.equal(emojiData.status, 200);
    assert.match(emojiData.headers.get("content-type") ?? "", /^application\/json/);
    assert.ok(emojiData.headers.get("etag"));
    assert.ok(Array.isArray(await emojiData.json()));

    const browser = new Browser(baseUrl);
    await browser.request("/__test__/signin/1001");
    const response = await browser.request("/signout", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(),
    });
    assert.equal(response.status, 403);
  });

  test("publishes the complete legal notice without authentication", async () => {
    for (const path of ["/legal", "/legal/"]) {
      const alias = await fetch(new URL(path, baseUrl), { redirect: "manual" });

      assert.equal(alias.status, 308);
      assert.equal(alias.headers.get("location"), "/legal/index.html");
      assert.equal(alias.headers.get("set-cookie"), null);
    }

    const response = await fetch(new URL("/legal/index.html", baseUrl));
    const html = await response.text();

    assert.equal(response.status, 200);
    assert.equal(response.headers.get("set-cookie"), null);
    assert.match(response.headers.get("content-type") ?? "", /^text\/html/);
    assert.match(html, /<h1>Funishments Legal<\/h1>/);
    assert.match(html, /November 10, 2026/);
    assert.match(html, /id="terms"/);
    assert.match(html, /id="privacy"/);
    assert.match(html, /PossumTech Laboratories, LLC/);
    assert.match(
      html,
      /<link rel="canonical" href="http:\/\/127\.0\.0\.1:3004\/legal\/index\.html">/,
    );
    assert.match(html, /Roblox is not affiliated with PossumTech Laboratories, LLC or Funishments/);
    assert.match(html, /Roblox is not responsible or liable/);
    assert.match(html, /no obligation to maintain or support Funishments/);
    assert.match(html, /waive and\s+release claims against Roblox/);
    assert.match(html, /<code>openid<\/code> and <code>profile<\/code>/);
    assert.match(html, /do not sell personal information/);
    assert.match(html, /do not use Roblox user data to train/);
    assert.match(html, /possumtech@pm\.me/);
    assert.doesNotMatch(html, /\b(Assistant|assigner|assignee|recurrence|emoji)\b/i);
  });

  test("production CSP admits component styles without admitting inline scripts", async () => {
    await restartWithIdentity(
      {
        subject: "1001",
        username: "alice",
        displayName: "Alice",
        avatarUrl: null,
      },
      "1001",
      "production",
    );

    const response = await fetch(new URL("/signin", baseUrl));
    const policy = response.headers.get("content-security-policy") ?? "";
    assert.match(policy, /style-src 'self' 'unsafe-inline'/);
    assert.match(policy, /script-src 'self'/);
    assert.doesNotMatch(policy, /script-src[^;]*'unsafe-inline'/);
    assert.equal(
      response.headers.get("strict-transport-security"),
      "max-age=31536000; includeSubDomains",
    );
  });

  test("a one-use agent capability establishes inspection without becoming assignable", async () => {
    const token = issueAgentAccessToken({ secret: SESSION_SECRET });
    const agent = new Browser(baseUrl);

    const exchange = await agent.request(`/__agent_access?token=${encodeURIComponent(token)}`);
    assert.equal(exchange.status, 303);
    assert.equal(exchange.headers.get("location"), "/");
    assert.doesNotMatch(exchange.headers.get("location") ?? "", /token/);
    assert.match(await (await agent.request("/")).text(), /Signed in as Agent Inspector/);

    assert.equal((await new Browser(baseUrl).request("/__test__/signin/1001")).status, 303);
    const familyMember = await planner.memberBySubject("1001");
    assert.ok(familyMember);
    const newPage = await agent.request("/items/new");
    const newHtml = await newPage.text();
    assert.doesNotMatch(newHtml, /Agent Inspector<\/option>/);
    assert.match(newHtml, new RegExp(`<option value="${familyMember.subject}"[^>]*>Member 1001`));
    const rejected = await agent.request("/items", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: formBody({
        _csrf: csrf(newHtml),
        title: "Assign inspection identity",
        emoji: "🔎",
        assignee_subject: "agent:inspector",
        starts_on: planner.todayDate,
        repeat: "once",
        interval: "1",
      }),
    });
    assert.equal(rejected.status, 400);

    const created = await agent.request("/items", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: formBody({
        _csrf: csrf(newHtml),
        title: "Inspect production",
        emoji: "🔎",
        assignee_subject: familyMember.subject,
        starts_on: planner.todayDate,
        repeat: "once",
        interval: "1",
      }),
    });
    assert.equal(created.status, 303);
    assert.match(await (await agent.request("/")).text(), /Inspect production/);

    const replay = await new Browser(baseUrl).request(
      `/__agent_access?token=${encodeURIComponent(token)}`,
    );
    assert.equal(replay.status, 403);
  });

  test("OIDC callback consumes its transaction, rotates the session, and maps the SCIM roster", async () => {
    const provider = await restartWithIdentity(
      {
        subject: "1001",
        username: "alice",
        displayName: "Alice",
        avatarUrl: null,
      },
      "1001",
    );

    const browser = new Browser(baseUrl);
    const authorization = await browser.request("/auth/roblox");
    assert.equal(authorization.status, 302);
    assert.equal(authorization.headers.get("location"), "https://apis.roblox.test/authorize");
    const preCallbackCookie = browser.cookie;

    const callback = await browser.request("/redirect?code=code&state=state-value");
    assert.equal(callback.status, 303);
    assert.notEqual(browser.cookie, preCallbackCookie);
    assert.deepEqual(provider.finishedTransaction, {
      state: "state-value",
      nonce: "nonce-value",
      codeVerifier: "verifier-value",
    });
    assert.match(await (await browser.request("/")).text(), /Alice/);
  });

  test("OIDC callback destroys the transaction when the subject is outside the roster", async () => {
    await restartWithIdentity(
      {
        subject: "9999",
        username: "outsider",
        displayName: "Outsider",
        avatarUrl: null,
      },
      "1001",
    );

    const browser = new Browser(baseUrl);
    assert.equal((await browser.request("/auth/roblox")).status, 302);
    const callback = await browser.request("/redirect?code=code&state=state-value");

    assert.equal(callback.status, 403);
    assert.equal(await planner.memberBySubject("9999"), null);
    assert.equal((await browser.request("/")).headers.get("location"), "/signin");
  });

  test("Funishments MCP endpoint (/mcp) serves SEP-2640 skills and narrows tools strictly to Play decks, capped rewards, and media", async () => {
    const alice = new Browser(baseUrl);
    const bob = new Browser(baseUrl);
    assert.equal((await alice.request("/__test__/signin/1001")).status, 303);
    assert.equal((await bob.request("/__test__/signin/1002")).status, 303);

    const proxiedUnauthenticated = await fetch(new URL("/mcp", baseUrl), {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Forwarded-For": "203.0.113.10",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    assert.equal(proxiedUnauthenticated.status, 401);

    const invalidBearer = await fetch(new URL("/mcp", baseUrl), {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer wrong-token",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    assert.equal(invalidBearer.status, 401);

    const client = new Client({ name: "funishments-test-client", version: "1.0.0" });
    const skillsClient = new SkillsClient(client);
    const transport = new StreamableHTTPClientTransport(new URL("/mcp", baseUrl), {
      requestInit: {
        headers: {
          "X-Forwarded-For": "203.0.113.10",
          Authorization: `Bearer ${SESSION_SECRET}`,
        },
      },
    });
    await client.connect(transport);
    try {
      assert.equal(
        skillsClient.supported,
        true,
        "server advertises io.modelcontextprotocol/skills",
      );
      const listedSkills = await skillsClient.list();
      assert.deepEqual(
        listedSkills.skills.map((skill) => skill.frontmatter.name),
        ["play"],
      );
      const playSkillEntry = listedSkills.skills.find((skill) => skill.frontmatter.name === "play");
      assert.ok(playSkillEntry);
      const playManifest = await skillsClient.read(playSkillEntry);
      assert.equal(playManifest.verified, true);
      assert.match(playManifest.body ?? "", /set_play_deck/u);

      const toolsList = await client.listTools();
      assert.deepEqual(toolsList.tools.map(({ name }) => name).sort(), [
        "get_play_task",
        "get_reward_ledger",
        "issue_reward",
        "list_play_tasks",
        "reopen_play_card",
        "set_play_deck",
      ]);

      const parseToolJson = (result: Awaited<ReturnType<typeof client.callTool>>) => {
        const block = result.content[0];
        assert.ok(block && block.type === "text");
        return JSON.parse(block.text);
      };

      // Alice creates a task on the board; MCP attaches a Play deck onto that Plurnk schedule alias.
      const humanPlay = await planner.createItem("1001", {
        title: "Times Table Sprint",
        emoji: "🕹️",
        assigneeSubject: "1002",
        startsOn: "2026-08-23",
        recurrence: { repeat: "once", interval: 1, weekdays: [] },
      });

      const attachedPayload = parseToolJson(
        await client.callTool({
          name: "set_play_deck",
          arguments: {
            alias: humanPlay.id,
            content: [
              "### Question 1",
              "What is $6 \\times 7$?",
              "- [ ] 36",
              "  > Add one more 6!",
              "- [x] 42",
              "---",
              "### Question 2",
              "Write one full sentence about your favorite multiplication trick:",
              '<textarea placeholder="Write here..."></textarea>',
            ].join("\n"),
          },
        }),
      );
      const playTask = attachedPayload.task;
      assert.equal(playTask.hasPlay, true);
      assert.equal(playTask.playUrl, `/play/${playTask.id}`);

      const alicePreviewHtml = await (await alice.request(`/play/${playTask.id}`)).text();
      assert.match(alicePreviewHtml, /data-play-preview/);
      assert.match(alicePreviewHtml, /Read-only preview/);
      assert.doesNotMatch(alicePreviewHtml, /data-play-form/);

      const aliceEditPlayHtml = await (await alice.request(`/items/${playTask.id}/edit`)).text();
      assert.doesNotMatch(aliceEditPlayHtml, /name="content"/);
      const editSaveResponse = await alice.request(`/items/${playTask.id}`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: formBody({
          _csrf: csrf(aliceEditPlayHtml),
          title: "Times Table Sprint",
          emoji: "🕹️",
          assignee_subject: "1002",
          starts_on: "2026-08-23",
          repeat: "once",
          interval: "1",
          content: "",
        }),
      });
      assert.equal(editSaveResponse.status, 303);

      const forbiddenPlayAttempt = await alice.request(`/play/${playTask.id}/attempt`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: formBody({ _csrf: csrf(alicePreviewHtml), submission: "1" }),
      });
      assert.equal(forbiddenPlayAttempt.status, 403);

      const bobTodayWithPlay = await (await bob.request("/")).text();
      assert.match(bobTodayWithPlay, new RegExp(`href="/play/${playTask.id}"[^>]*data-play-item`));

      const playPageHtml = await (await bob.request(`/play/${playTask.id}`)).text();
      assert.match(playPageHtml, /data-page="play"/);
      assert.match(playPageHtml, /Card 1 of 2/);
      assert.doesNotMatch(playPageHtml, /Add one more 6!/);

      const wrongAttempt = await bob.request(`/play/${playTask.id}/attempt`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: formBody({ _csrf: csrf(playPageHtml), submission: "0" }),
      });
      assert.equal(wrongAttempt.status, 303);
      assert.equal(wrongAttempt.headers.get("location"), `/play/${playTask.id}`);

      const afterWrongHtml = await (await bob.request(`/play/${playTask.id}`)).text();
      assert.match(afterWrongHtml, /Add one more 6!/);
      assert.match(afterWrongHtml, /Card 1 of 2/);

      const rightAttempt = await bob.request(`/play/${playTask.id}/attempt`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: formBody({ _csrf: csrf(afterWrongHtml), submission: "1" }),
      });
      assert.equal(rightAttempt.status, 303);

      const card2Html = await (await bob.request(`/play/${playTask.id}`)).text();
      assert.match(card2Html, /Card 2 of 2/);

      const finalAttempt = await bob.request(`/play/${playTask.id}/attempt`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: formBody({
          _csrf: csrf(card2Html),
          submission: "Six times seven is forty-two, which rhymes with kangaroo!",
        }),
      });
      assert.equal(finalAttempt.status, 303);

      const completedPlayHtml = await (await bob.request(`/play/${playTask.id}`)).text();
      assert.match(completedPlayHtml, /Activity Complete!/);
      assert.match(await (await bob.request("/")).text(), /data-status="assigned-verified"/);

      const bobChatAfterPlay = await (await bob.request("/chat/messages")).json();
      assert.equal(
        bobChatAfterPlay.messages.length,
        0,
        "finishing a human-assigned Play deck does not wake Assistant",
      );

      const inspectedPlay = parseToolJson(
        await client.callTool({
          name: "get_play_task",
          arguments: { alias: playTask.id },
        }),
      );
      assert.equal(inspectedPlay.task.verifiedToday, true);
      assert.equal(inspectedPlay.task.currentStreak, 1);
      assert.equal(inspectedPlay.task.play.completed, true);
      assert.equal(inspectedPlay.task.play.firstTryScore, 0);
      assert.equal(inspectedPlay.task.play.gradableCards, 1);
      assert.equal(
        inspectedPlay.task.play.cards[1].response,
        "Six times seven is forty-two, which rhymes with kangaroo!",
      );

      const forbiddenPlayReset = await alice.request(`/play/${playTask.id}/reset`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: formBody({ _csrf: csrf(alicePreviewHtml) }),
      });
      assert.equal(forbiddenPlayReset.status, 403);

      const replayReset = await bob.request(`/play/${playTask.id}/reset`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: formBody({ _csrf: csrf(completedPlayHtml) }),
      });
      assert.equal(replayReset.status, 303);
      assert.match(await (await bob.request("/")).text(), /data-status="assigned-verified"/);

      // Minting a new agent-owned Play obligation in one call via set_play_deck:
      const agentPlay = parseToolJson(
        await client.callTool({
          name: "set_play_deck",
          arguments: {
            alias: "owl-fact-activity",
            title: "Owl Fact Activity",
            assignee: "acp://1002",
            emoji: "🦉",
            content: [
              "Write one fact about owls:",
              '<textarea placeholder="Owl fact..."></textarea>',
            ].join("\n"),
          },
        }),
      ).task;
      assert.equal(agentPlay.id, "owl-fact-activity");
      assert.equal(agentPlay.assigner.subject, "agent:assistant");
      assert.equal(agentPlay.assigner.uri, "session://assistant");
      const agentPlayHtml = await (await bob.request(`/play/${agentPlay.id}`)).text();
      await bob.request(`/play/${agentPlay.id}/attempt`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: formBody({ _csrf: csrf(agentPlayHtml), submission: "Owls fly silently." }),
      });
      const bobChatAfterAgentPlay = await (await bob.request("/chat/messages")).json();
      assert.equal(
        bobChatAfterAgentPlay.messages.length,
        1,
        "finishing an Assistant-assigned Play deck dispatches an event turn without fabricating a member chat bubble",
      );
      assert.equal(bobChatAfterAgentPlay.messages[0].sender, "avatar");
      assert.match(
        bobChatAfterAgentPlay.messages[0].text,
        /Pong:[\s\S]*\*\*Member 1002\*\* \(@member_1002\) completed \[🦉 Owl Fact Activity\]\(\/play\/owl-fact-activity\) \(`owl-fact-activity`\)!/,
      );
      assert.match(bobChatAfterAgentPlay.messages[0].text, /Owls fly silently\./);

      const agentCompletedHtml = await (await bob.request(`/play/${agentPlay.id}`)).text();
      await bob.request(`/play/${agentPlay.id}/reset`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: formBody({ _csrf: csrf(agentCompletedHtml) }),
      });
      const agentReplayHtml = await (await bob.request(`/play/${agentPlay.id}`)).text();
      await bob.request(`/play/${agentPlay.id}/attempt`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: formBody({ _csrf: csrf(agentReplayHtml), submission: "Replay practice!" }),
      });
      const bobChatAfterReplay = await (await bob.request("/chat/messages")).json();
      assert.equal(
        bobChatAfterReplay.messages.length,
        1,
        "practice replays never re-wake Assistant",
      );

      const listedPlayTasks = parseToolJson(
        await client.callTool({
          name: "list_play_tasks",
          arguments: { assignee: "acp://1002" },
        }),
      );
      assert.equal(listedPlayTasks.tasks.length, 2);

      // Adult-scale (> 32k) Play deck, long (> 2k) <textarea> essay forwarded untruncated in #completed
      // sendEvent, and detailed (> 1k) Markdown coaching feedback on reopen_play_card (#10):
      const seminarPassage = `${"Thermodynamics and statistical mechanics seminar reference text. ".repeat(650)}\n`;
      const seminarPlay = parseToolJson(
        await client.callTool({
          name: "set_play_deck",
          arguments: {
            alias: "thermo-seminar",
            title: "Thermodynamics Seminar",
            assignee: "acp://1002",
            emoji: "🔬",
            content: [
              "### Seminar Reading",
              seminarPassage,
              "---",
              "### Long-Form Synthesis",
              "Write a comprehensive multi-paragraph synthesis:",
              '<textarea placeholder="Full derivation..."></textarea>',
            ].join("\n"),
          },
        }),
      ).task;
      assert.equal(seminarPlay.id, "thermo-seminar");

      const seminarCard1Html = await (await bob.request("/play/thermo-seminar")).text();
      assert.equal(
        (
          await bob.request("/play/thermo-seminar/attempt", {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: formBody({ _csrf: csrf(seminarCard1Html), submission: "continue" }),
          })
        ).status,
        303,
      );
      const seminarCard2Html = await (await bob.request("/play/thermo-seminar")).text();
      assert.match(seminarCard2Html, /maxlength="16000"/u);
      const longEssay = `${"Paragraph of rigorous derivation. ".repeat(140)}TAIL_MARKER_4760`;
      assert.ok(longEssay.length > 4_500);
      assert.equal(
        (
          await bob.request("/play/thermo-seminar/attempt", {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: formBody({ _csrf: csrf(seminarCard2Html), submission: longEssay }),
          })
        ).status,
        303,
      );
      const bobChatAfterSeminar = await (await bob.request("/chat/messages")).json();
      assert.equal(bobChatAfterSeminar.messages.length, 2);
      assert.match(
        bobChatAfterSeminar.messages[1].text,
        /TAIL_MARKER_4760/u,
        "Play #completed sendEvent forwards full >2,000-character submission without client-side truncation",
      );

      const detailedCoachFeedback = `### Detailed Coach Rubric\n\n${"Expand on the microcanonical ensemble boundary assumptions. ".repeat(45)}`;
      assert.ok(detailedCoachFeedback.length > 2_500);
      const reopenedSeminar = parseToolJson(
        await client.callTool({
          name: "reopen_play_card",
          arguments: {
            alias: "thermo-seminar",
            cardNumber: 2,
            feedback: detailedCoachFeedback,
          },
        }),
      );
      assert.equal(reopenedSeminar.task.verifiedToday, false);
      const reopenedSeminarHtml = await (await bob.request("/play/thermo-seminar")).text();
      assert.match(reopenedSeminarHtml, /Detailed Coach Rubric/u);

      const listedPlayTasksAfterSeminar = parseToolJson(
        await client.callTool({
          name: "list_play_tasks",
          arguments: { assignee: "acp://1002" },
        }),
      );
      assert.equal(listedPlayTasksAfterSeminar.tasks.length, 3);

      const issuedToday = parseToolJson(
        await client.callTool({
          name: "issue_reward",
          arguments: {
            recipient: "acp://1002",
            payer: "acp://1001",
            amount: 1000,
            title: "Plant Science Close-Reading Sweep",
          },
        }),
      );
      assert.equal(issuedToday.scheduledAhead, false);
      assert.equal(issuedToday.ledger.today.awarded, 1000);

      const amendedToday = parseToolJson(
        await client.callTool({
          name: "issue_reward",
          arguments: {
            alias: issuedToday.task.id,
            recipient: "acp://1002",
            payer: "acp://1001",
            amount: 300,
          },
        }),
      );
      assert.equal(amendedToday.task.id, issuedToday.task.id);
      assert.equal(amendedToday.ledger.today.awarded, 300);

      const issuedTomorrow = parseToolJson(
        await client.callTool({
          name: "issue_reward",
          arguments: {
            recipient: "1002",
            payer: "1001",
            amount: 150,
            startsOn: "2026-08-24",
            title: "Evening Momentum Bonus",
          },
        }),
      );
      assert.equal(issuedTomorrow.scheduledAhead, true);
      assert.equal(issuedTomorrow.ledger.tomorrow.awarded, 150);

      const ledgerRead = parseToolJson(
        await client.callTool({
          name: "get_reward_ledger",
          arguments: { recipient: "acp://1002" },
        }),
      );
      assert.equal(ledgerRead.recipients[0].unsettledTotal, 450);

      const resourceResult = await client.readResource({ uri: "mcp:///play-and-rewards" });
      const resourceBlock = resourceResult.contents[0];
      assert.ok(resourceBlock && "text" in resourceBlock);
      const snapshot = JSON.parse(resourceBlock.text);
      assert.equal(snapshot.playTasks.length, 3);
      assert.equal(snapshot.rewardLedger.recipients[0].unsettledTotal, 450);

      const closeReadingTask = parseToolJson(
        await client.callTool({
          name: "set_play_deck",
          arguments: {
            alias: "botany-close-reading",
            title: "Botany Close-Reading Lab",
            assignee: "acp://1002",
            emoji: "🌿",
            content: [
              "### 📖 Stomata & Guard Cells",
              "Plants open **stomata** pores to take in $CO_2$ and close them to save **water**.",
              "---",
              "### Check 1: Select All True Statements",
              "Which two facts match the reading passage?",
              "- [x] Stomata take in carbon dioxide",
              "- [ ] Guard cells have muscles",
              "- [x] Closing stomata conserves water",
              "---",
              "### Check 2: Synthesis",
              "Why do desert cacti open stomata at night?",
              '<textarea placeholder="Write one full sentence..."></textarea>',
            ].join("\n"),
          },
        }),
      ).task;

      const closeCard1Html = await (await bob.request(`/play/${closeReadingTask.id}`)).text();
      await bob.request(`/play/${closeReadingTask.id}/attempt`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: formBody({ _csrf: csrf(closeCard1Html), submission: "continue" }),
      });

      const closeCard2Html = await (await bob.request(`/play/${closeReadingTask.id}`)).text();
      assert.match(closeCard2Html, /id="play-reference"/u);
      assert.match(closeCard2Html, /id="play-multiselect"/u);
      const multiParams = new URLSearchParams();
      multiParams.append("_csrf", csrf(closeCard2Html));
      multiParams.append("submission", "0");
      multiParams.append("submission", "2");
      await bob.request(`/play/${closeReadingTask.id}/attempt`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: multiParams.toString(),
      });

      const closeCard3Html = await (await bob.request(`/play/${closeReadingTask.id}`)).text();
      await bob.request(`/play/${closeReadingTask.id}/attempt`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: formBody({ _csrf: csrf(closeCard3Html), submission: "idk" }),
      });

      const reopenedPayload = parseToolJson(
        await client.callTool({
          name: "reopen_play_card",
          arguments: {
            alias: closeReadingTask.id,
            cardNumber: 3,
            feedback: "Check the **Stomata** passage above—why is desert night air safer?",
          },
        }),
      );
      assert.equal(reopenedPayload.task.verifiedToday, false);
      assert.equal(reopenedPayload.task.play.completedCards, 2);

      const bouncedHtml = await (await bob.request(`/play/${closeReadingTask.id}`)).text();
      assert.match(bouncedHtml, /data-coach-feedback="true"/u);
      assert.match(bouncedHtml, /desert night air safer/u);
      await bob.request(`/play/${closeReadingTask.id}/attempt`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: formBody({
          _csrf: csrf(bouncedHtml),
          submission: "Cooler night air loses much less water through open stomata.",
        }),
      });
      const finalCheck = parseToolJson(
        await client.callTool({ name: "get_play_task", arguments: { alias: closeReadingTask.id } }),
      );
      assert.equal(finalCheck.task.verifiedToday, true);
    } finally {
      await client.close();
    }
  });

  test("serves authenticated recurrence previews and persists yearly ordinal and bounded rules", async () => {
    const unauthed = await fetch(
      new URL("/items/recurrence-preview?starts_on=2026-08-23&repeat=daily", baseUrl),
      { headers: { Accept: "application/json" } },
    );
    assert.equal(unauthed.status, 401);

    const alice = new Browser(baseUrl);
    const bob = new Browser(baseUrl);
    assert.equal((await alice.request("/__test__/signin/1001")).status, 303);
    assert.equal((await bob.request("/__test__/signin/1002")).status, 303);
    const aliceMember = await planner.memberBySubject("1001");
    const bobMember = await planner.memberBySubject("1002");
    assert.ok(aliceMember && bobMember);

    const previewResponse = await alice.request(
      "/items/recurrence-preview?starts_on=2026-05-01&repeat=yearly&yearly_mode=weekday&yearly_month=5&yearly_ordinal=2&yearly_weekday=SU&end_mode=count&count=2",
      { headers: { Accept: "application/json" } },
    );
    assert.equal(previewResponse.status, 200);
    assert.equal(previewResponse.headers.get("cache-control"), "no-store, private");
    const preview = await previewResponse.json();
    assert.deepEqual(preview.dates, ["2026-05-10", "2027-05-09"]);
    assert.equal(preview.hasMore, false);
    assert.equal(preview.summary, "Next: Sun, May 10, 2026 · Sun, May 9, 2027");

    const badPreview = await alice.request(
      "/items/recurrence-preview?starts_on=2026-08-23&repeat=daily&end_mode=until&until=2026-08-20",
      { headers: { Accept: "application/json" } },
    );
    assert.equal(badPreview.status, 400);
    const badBody = await badPreview.json();
    assert.equal(badBody.error, "INVALID_INPUT");
    assert.match(badBody.message, /End date/);

    const newHtml = await (await alice.request("/items/new")).text();
    const createResponse = await alice.request("/items", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: formBody({
        _csrf: csrf(newHtml),
        title: "Thanksgiving prep",
        emoji: "🦃",
        assignee_subject: bobMember.subject,
        starts_on: "2026-08-23",
        repeat: "yearly",
        interval: "1",
        yearly_mode: "weekday",
        yearly_month: "11",
        yearly_ordinal: "4",
        yearly_weekday: "TH",
        end_mode: "count",
        count: "3",
      }),
    });
    assert.equal(createResponse.status, 303);

    const tasks = await planner.listTasks();
    const created = tasks.find((task) => task.title === "Thanksgiving prep");
    assert.ok(created);
    assert.equal(created.rrule, "FREQ=YEARLY;COUNT=3;BYDAY=TH;BYMONTH=11;BYSETPOS=4");

    const editHtml = await (await alice.request(`/items/${created.id}/edit`)).text();
    assert.match(editHtml, /id="recurrence-preview"/);
    assert.match(editHtml, /Next: Thu, Nov 26, 2026 · Thu, Nov 25, 2027 · Thu, Nov 23, 2028/);

    const singleDayResponse = await alice.request("/items", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: formBody({
        _csrf: csrf(newHtml),
        title: "Spirit Day jersey",
        emoji: "👕",
        assignee_subject: bobMember.subject,
        starts_on: "2026-08-23",
        repeat: "single-day",
      }),
    });
    assert.equal(singleDayResponse.status, 303);

    const singleDayTask = (await planner.listTasks()).find(
      (task) => task.title === "Spirit Day jersey",
    );
    assert.ok(singleDayTask);
    assert.equal(singleDayTask.rrule, "FREQ=DAILY;COUNT=1");
    assert.equal(singleDayTask.recurrence.repeat, "single-day");

    await planner.completeTask(singleDayTask.id, { actorSubject: aliceMember.subject });
    const todayAfterSingleDay = await (await alice.request("/")).text();
    assert.match(todayAfterSingleDay, /Spirit Day jersey/);
    assert.doesNotMatch(todayAfterSingleDay, /data-item-streak/);

    const singleDayEditHtml = await (await alice.request(`/items/${singleDayTask.id}/edit`)).text();
    assert.match(singleDayEditHtml, /<option value="single-day" selected>That day only<\/option>/);
    assert.doesNotMatch(singleDayEditHtml, /data-recurrence-preview="/);
  });

  test("persists optional plain-text task notes and sticky flags across forms and Today", async () => {
    const alice = new Browser(baseUrl);
    const bob = new Browser(baseUrl);
    assert.equal((await alice.request("/__test__/signin/1001")).status, 303);
    assert.equal((await bob.request("/__test__/signin/1002")).status, 303);
    const bobMember = await planner.memberBySubject("1002");
    assert.ok(bobMember);

    const newHtml = await (await alice.request("/items/new")).text();
    assert.match(newHtml, /name="note"/);
    const createResponse = await alice.request("/items", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: formBody({
        _csrf: csrf(newHtml),
        title: "Piano warmup",
        emoji: "🎹",
        note: "Scales <C major>\n10 minutes slow",
        assignee_subject: bobMember.subject,
        starts_on: "2026-08-23",
        repeat: "once",
      }),
    });
    assert.equal(createResponse.status, 303);

    const created = (await planner.listTasks()).find((task) => task.title === "Piano warmup");
    assert.ok(created);
    assert.equal(created.note, "Scales <C major>\n10 minutes slow");

    const aliceToday = await (await alice.request("/")).text();
    const bobToday = await (await bob.request("/")).text();
    assert.doesNotMatch(aliceToday, /Scales &lt;C major&gt;/);
    assert.doesNotMatch(bobToday, /Scales &lt;C major&gt;/);
    assert.doesNotMatch(aliceToday, /data-view-note/);
    assert.match(bobToday, new RegExp(`href="/items/${created.id}"[^>]*data-view-note`));

    const bobDetailResponse = await bob.request(`/items/${created.id}`);
    assert.equal(bobDetailResponse.status, 200);
    const bobDetailHtml = await bobDetailResponse.text();
    assert.match(
      bobDetailHtml,
      /<p id="item-detail-note" data-item-detail-note>Scales &lt;C major&gt;\n10 minutes slow<\/p>/,
    );
    assert.doesNotMatch(bobDetailHtml, /data-item-detail-edit/);

    assert.equal((await bob.request(`/items/${created.id}/edit`)).status, 403);

    const charlie = new Browser(baseUrl);
    assert.equal((await charlie.request("/__test__/signin/1003")).status, 303);
    assert.equal((await charlie.request(`/items/${created.id}`)).status, 403);

    const editHtml = await (await alice.request(`/items/${created.id}/edit`)).text();
    assert.match(editHtml, /Scales &lt;C major&gt;\n10 minutes slow<\/textarea>/);

    const clearResponse = await alice.request(`/items/${created.id}`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: formBody({
        _csrf: csrf(editHtml),
        title: "Piano warmup",
        emoji: "🎹",
        note: "   ",
        assignee_subject: bobMember.subject,
        starts_on: "2026-08-23",
        repeat: "once",
      }),
    });
    assert.equal(clearResponse.status, 303);
    assert.equal((await planner.getTask(created.id)).note, null);
    assert.doesNotMatch(await (await bob.request("/")).text(), /data-view-note/);

    const stickyCreate = await alice.request("/items", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: formBody({
        _csrf: csrf(newHtml),
        title: "Change air filter",
        emoji: "🌬️",
        assignee_subject: bobMember.subject,
        starts_on: "2026-08-23",
        repeat: "monthly",
        interval: "1",
        monthly_mode: "monthday",
        monthday: "23",
        sticky: "1",
      }),
    });
    assert.equal(stickyCreate.status, 303);
    const stickyItem = (await planner.listTasks()).find(
      (task) => task.title === "Change air filter",
    );
    assert.ok(stickyItem);
    assert.equal(stickyItem.sticky, true);
    const stickyEditHtml = await (await alice.request(`/items/${stickyItem.id}/edit`)).text();
    assert.match(stickyEditHtml, /name="sticky" value="1" checked/);
  });

  test("serves configured OTM schemes, emoji agent badges, and monotonic alias allocation on pre-migrated databases", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "funishments-cutover-"));
    const dbFile = join(tempDir, "migrated.db");
    try {
      const v2MigrationsDir = join(tempDir, "migrations-v2");
      await mkdir(v2MigrationsDir, { recursive: true });
      await writeFile(
        join(v2MigrationsDir, "001-initial.sql"),
        await readFile(resolve("migrations/001-initial.sql"), "utf8"),
      );
      await writeFile(
        join(v2MigrationsDir, "002-plurnk-native.sql"),
        await readFile(resolve("migrations/002-plurnk-native.sql"), "utf8"),
      );
      const v2BootedDb = await SqlRite.open({
        path: dbFile,
        dir: [v2MigrationsDir, "src"],
        enableForeignKeyConstraints: true,
      });
      await v2BootedDb.upsertTaskPlayArtifact.run({
        taskAlias: "legacy-play-deck",
        content: "## Pre-v3 Card\n\nExisting deck preserved across 003 migration.",
      });
      await v2BootedDb.close();

      const reopenedDb = await SqlRite.open({
        path: dbFile,
        dir: ["migrations", "src"],
        enableForeignKeyConstraints: true,
        readers: 1,
      });
      const preservedArtifact = await reopenedDb.getTaskPlayArtifact.get({
        taskAlias: "legacy-play-deck",
      });
      assert.match(String(preservedArtifact?.content ?? ""), /Existing deck preserved across 003/u);
      await reopenedDb.upsertTaskPlayArtifact.run({
        taskAlias: "legacy-play-deck",
        content: `## Upgraded Deck\n\n${"a".repeat(45_000)}`,
      });
      const customConfig = Config.from({
        NODE_ENV: "test",
        FUNISHMENTS_PORT: "3005",
        FUNISHMENTS_BASE_URL: "http://127.0.0.1:3005",
        FUNISHMENTS_DB_PATH: dbFile,
        FUNISHMENTS_SESSION_SECRET: SESSION_SECRET,
        FUNISHMENTS_TEST_AUTH: "1",
        FUNISHMENTS_SCHEME: "amber",
        FUNISHMENTS_AGENT_USERNAME: "coach",
        FUNISHMENTS_AGENT_NAME: "Coach",
        FUNISHMENTS_AGENT_EMOJI: "🤖",
        FUNISHMENTS_ROSTER_SUBJECTS: "1001,1002",
      });
      const reopenedPlanner = new Planner({
        db: reopenedDb,
        agentProfile: customConfig.agent,
        clock: () => new Date("2026-08-23T16:00:00.000Z"),
        randomEmoji: () => "🎲",
      });
      const composed = createApp({
        asset: (path) => `/${path}`,
        config: customConfig,
        db: reopenedDb,
        identityProvider: null,
        planner: reopenedPlanner,
      });
      const customServer = createServer(composed.app);
      const customUrl = await listen(customServer);
      try {
        const schemeResponse = await fetch(new URL("/scheme.css", customUrl));
        assert.equal(schemeResponse.status, 200);
        assert.match(schemeResponse.headers.get("content-type") ?? "", /^text\/css/);
        assert.match(
          await schemeResponse.text(),
          /--otm-primary-background:\s*light-dark\(#ffbf00/,
        );

        const manifestResponse = await fetch(new URL("/manifest.webmanifest", customUrl));
        assert.equal(manifestResponse.status, 200);
        const manifest = (await manifestResponse.json()) as { theme_color?: string };
        assert.equal(manifest.theme_color, "#ffbf00");

        const avatarResponse = await fetch(new URL("/agent.svg", customUrl));
        assert.equal(avatarResponse.status, 200);
        assert.match(avatarResponse.headers.get("content-type") ?? "", /^image\/svg\+xml/);
        const avatarSvg = await avatarResponse.text();
        assert.match(avatarSvg, /aria-label="Coach"/);
        assert.match(avatarSvg, />🤖<\/text>/u);

        const alice = new Browser(customUrl);
        assert.equal((await alice.request("/__test__/signin/1001")).status, 303);
        const homeHtml = await (await alice.request("/")).text();
        assert.match(homeHtml, /<meta name="theme-color" content="#ffbf00">/);
        assert.match(homeHtml, /<link rel="stylesheet" href="\/scheme\.css">/);

        const aliceMember = await reopenedPlanner.memberBySubject("1001");
        assert.ok(aliceMember);
        const once = { repeat: "once" as const, interval: 1, weekdays: [] };
        const first = await reopenedPlanner.createItem(aliceMember.subject, {
          emoji: "1️⃣",
          title: "First task",
          note: null,
          assigneeSubject: aliceMember.subject,
          startsOn: "2026-08-23",
          recurrence: once,
          sticky: true,
        });
        const second = await reopenedPlanner.createItem(aliceMember.subject, {
          emoji: "2️⃣",
          title: "Second task",
          note: null,
          assigneeSubject: aliceMember.subject,
          startsOn: "2026-08-23",
          recurrence: once,
          sticky: true,
        });
        assert.equal(first.id, "task-1");
        assert.equal(second.id, "task-2");
        await reopenedPlanner.deleteItem(aliceMember.subject, second.id);

        const third = await reopenedPlanner.createItem(aliceMember.subject, {
          emoji: "3️⃣",
          title: "Third task after delete",
          note: null,
          assigneeSubject: aliceMember.subject,
          startsOn: "2026-08-23",
          recurrence: once,
          sticky: true,
        });
        assert.equal(third.id, "task-3");
      } finally {
        composed.sessionStore.stop();
        await close(customServer);
        await reopenedDb.close();
      }
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  test("integrates end-to-end with a real plurnk-service daemon: SCIM actors, bilateral #review wakeups, workspace:/// entries, and v1 SQLite cutover", async () => {
    const plurnkDaemon = await startTestPlurnkDaemon({ timeZone: "UTC" });
    const tempDir = await mkdtemp(join(tmpdir(), "funishments-real-plurnk-"));
    const legacyDbFile = join(tempDir, "legacy.db");

    try {
      // 1. Seed a genuine v1 SQLite database before opening v2 SqlRite + real Plurnk daemon!
      {
        const rawV1 = new DatabaseSync(legacyDbFile);
        const v1Schema = (await readFile(resolve("migrations/001-initial.sql"), "utf8")).replace(
          /^--.*$/gmu,
          "",
        );
        const v1Seed = await readFile(resolve("test/fixtures/seed-v1.sql"), "utf8");
        rawV1.exec(v1Schema);
        rawV1.exec(v1Seed);
        rawV1.close();
      }

      const liveDb = await SqlRite.open({
        path: legacyDbFile,
        dir: ["migrations", "src"],
        enableForeignKeyConstraints: true,
      });
      const plurnkClient = createPlurnkClient({ baseUrl: plurnkDaemon.url });
      // Also verify cwd-only workspace targeting (FUNISHMENTS_PLURNK_WORKSPACE omitted, matching systemd production).
      const plurnkWorkspace = new AcpPlurnkWorkspace({
        client: plurnkClient,
        cwd: plurnkDaemon.stateRoot,
        timeZone: "UTC",
      });
      const liveConfig = Config.from({
        NODE_ENV: "test",
        FUNISHMENTS_PORT: "3006",
        FUNISHMENTS_BASE_URL: "http://127.0.0.1:3006",
        FUNISHMENTS_DB_PATH: legacyDbFile,
        FUNISHMENTS_SESSION_SECRET: SESSION_SECRET,
        FUNISHMENTS_TEST_AUTH: "1",
        FUNISHMENTS_PLURNK_URL: plurnkDaemon.url,
        FUNISHMENTS_PLURNK_CWD: plurnkDaemon.stateRoot,
        FUNISHMENTS_PLURNK_SESSION: "assistant",
        FUNISHMENTS_ROSTER_SUBJECTS: "1001,1002",
      });
      const livePlanner = new Planner({
        db: liveDb,
        plurnk: plurnkWorkspace,
        agentProfile: liveConfig.agent,
        agentSessionName: "assistant",
        timeZone: "UTC",
      });
      await livePlanner.synchronizeRoster(liveConfig.rosterSubjects);

      const liveChat = new PlurnkChatGateway({
        client: plurnkClient,
        baseUrl: plurnkDaemon.url,
        cwd: plurnkDaemon.stateRoot,
        session: "assistant",
      });
      // Ensure `assistant` session in the `cwd` workspace is open before triggering #review wakeups.
      const boundSessionId = await liveChat.actorSession.open();

      const composed = createApp({
        asset: (path) => `/${path}`,
        chatGateway: liveChat,
        config: liveConfig,
        db: liveDb,
        identityProvider: null,
        planner: livePlanner,
      });
      const liveServer = createServer(composed.app);
      const liveUrl = await listen(liveServer);

      try {
        // Verify legacy v1 members + reward payout + Play deck imported into real Plurnk daemon!
        const scimActors = await plurnkWorkspace.listActors();
        assert.deepEqual(
          scimActors.map((a) => a.id),
          ["1001", "1002"],
        );
        const migratedTask = await livePlanner.getTask("task-7");
        assert.equal(migratedTask.title, "Pay Kid Legacy 50 points for Legacy Quest");
        assert.equal(migratedTask.rewardRecipientSubject, "1002");
        assert.equal(migratedTask.rewardAmount, 50);
        assert.equal(migratedTask.hasPlay, true);

        const alice = new Browser(liveUrl);
        const bob = new Browser(liveUrl);
        assert.equal((await alice.request("/__test__/signin/1001")).status, 303);
        assert.equal((await bob.request("/__test__/signin/1002")).status, 303);

        // Verify partial SCIM patch preserves custom extensions across OAuth login refreshes.
        await plurnkWorkspace.patchActor({
          id: "1001",
          "urn:funishments:scim": { householdRole: "steward" },
        });
        await livePlanner.enrollMember({
          subject: "1001",
          username: "parent_legacy",
          displayName: "Parent Refreshed",
          avatarUrl: null,
        });
        const patchedParent = (await plurnkWorkspace.listActors()).find((a) => a.id === "1001");
        assert.equal(patchedParent?.displayName, "Parent Refreshed");
        assert.deepEqual(patchedParent?.["urn:funishments:scim"], { householdRole: "steward" });

        // Verify Plurnk v14.11+ RFC 7644 SCIM 2.0 `/scim/v2/Users` HTTP endpoint over enrolled roster.
        const boundWorkspaceId = boundSessionId.split("#", 1)[0];
        const scimBase = plurnkDaemon.url.replace(/\/+$/u, "");
        const scimListRes = await fetch(`${scimBase}/${boundWorkspaceId}/scim/v2/Users`);
        assert.equal(scimListRes.status, 200);
        assert.match(scimListRes.headers.get("content-type") ?? "", /^application\/scim\+json/u);
        const scimListBody = (await scimListRes.json()) as {
          totalResults?: number;
          Resources?: Array<Record<string, unknown>>;
        };
        assert.equal(scimListBody.totalResults, 2);
        const scimParent = scimListBody.Resources?.find((r) => r.id === "1001");
        assert.equal(scimParent?.displayName, "Parent Refreshed");
        assert.deepEqual(scimParent?.["urn:funishments:scim"], { householdRole: "steward" });

        // Agent creates an obligation on real Plurnk `workspace.schedule` (bare RFC 5545 DTSTART).
        const agentChore = await livePlanner.createTask({
          alias: "clean-workbench",
          title: "Clean workbench",
          assigneeSubject: "1002",
          emoji: "🧹",
        });
        assert.equal(agentChore.assigner.uri, "session://assistant");
        const rawCleanSchedule = (await plurnkWorkspace.listSchedules()).find(
          (s) => s.alias === "clean-workbench",
        );
        assert.match(
          String(rawCleanSchedule?.definition.rule ?? ""),
          /^DTSTART;VALUE=DATE:\d{8}$/u,
        );
        assert.equal(
          rawCleanSchedule?.definition.ephemeral,
          true,
          "one-shot obligations stamp ephemeral: true on real Plurnk workspace.schedule (#1805)",
        );
        assert.match(
          rawCleanSchedule?.detail?.text ?? "",
          /^once on \d{4}-\d{2}-\d{2}(?:; no future occurrences)?$/u,
        );

        const bobHome = await (await bob.request("/")).text();
        assert.match(bobHome, /Clean workbench/);

        // Bob taps Submit (✋): real Plurnk Scheduler natively wakes `session://assistant` with `kind: "event"`!
        const submitRes = await bob.request(`/items/${agentChore.id}/submit`, {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: formBody({ _csrf: csrf(bobHome) }),
        });
        assert.equal(submitRes.status, 303);

        for (let attempt = 0; attempt < 40; attempt += 1) {
          if (plurnkDaemon.llmTurns.some((turn) => turn.kind === "event")) break;
          await new Promise((r) => setTimeout(r, 50));
        }
        const eventTurns = plurnkDaemon.llmTurns.filter((turn) => turn.kind === "event");
        assert.equal(
          eventTurns.length,
          1,
          "Plurnk schedule #review natively wakes session://assistant once without duplicate chat prompt",
        );
        assert.match(eventTurns[0]?.text ?? "", /submittedBy: acp:\/\/1002/);

        const bobMember = await livePlanner.member("1002");
        for (let attempt = 0; attempt < 40; attempt += 1) {
          const h = await liveChat.history(bobMember);
          if (h.messages.length > 0) break;
          await new Promise((r) => setTimeout(r, 50));
        }
        const bobHistory = await liveChat.history(bobMember);
        assert.equal(
          bobHistory.messages.filter((m) => m.sender === "member").length,
          0,
          "Native #review event wakeup never injects a synthetic member chat bubble",
        );
        assert.equal(
          bobHistory.messages.filter((m) => m.sender === "avatar").length,
          1,
          "Coach done() response to #review routes back to the causal actor thread",
        );

        // Agent settles directly in Plurnk schedule (`status: "done"`), reconciling verifiedToday + streak!
        await plurnkWorkspace.setScheduleStatus("clean-workbench", "done");
        const bobAfterAgentDone = await (await bob.request("/")).text();
        assert.match(
          bobAfterAgentDone,
          /data-item-id="clean-workbench"[^>]*data-status="assigned-verified"/,
        );

        // Native Plurnk `workspace:///` entry served via authenticated `/chat/entries` proxy!
        await plurnkClient.writeEntry({
          sessionId: boundSessionId,
          target: "workspace:///charts/progress.svg",
          contentType: "image/svg+xml",
          body: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 4 4"><rect width="4" height="4"/></svg>',
        });

        const unauthedEntry = await fetch(
          new URL("/chat/entries?target=workspace%3A%2F%2F%2Fcharts%2Fprogress.svg", liveUrl),
          { headers: { Accept: "application/json" } },
        );
        assert.equal(unauthedEntry.status, 401);

        const authedEntry = await bob.request(
          "/chat/entries?target=workspace%3A%2F%2F%2Fcharts%2Fprogress.svg",
        );
        assert.equal(authedEntry.status, 200);
        assert.match(authedEntry.headers.get("content-type") ?? "", /^image\/svg\+xml/);
        const entryEtag = authedEntry.headers.get("etag");
        assert.ok(entryEtag, "workspace:/// entry proxy returns ETag");
        assert.match(await authedEntry.text(), /<rect width="4" height="4"\/>/);

        const cachedEntry = await bob.request(
          "/chat/entries?target=workspace%3A%2F%2F%2Fcharts%2Fprogress.svg",
          { headers: { "If-None-Match": entryEtag } },
        );
        assert.equal(cachedEntry.status, 304);

        // Verify #1808 regression on real non-`session1` session ("assistant"):
        // sending a chat turn preserves a single canonical UUID messageId across `send` and `history`
        // without duplicating the member bubble!
        const nonSessionOneTurn = await liveChat.send(bobMember, "Check #1808 canonical messageId");
        const bobHistoryAfterSend = await liveChat.history(bobMember);
        const matchingMemberMessages = bobHistoryAfterSend.messages.filter(
          (m) => m.sender === "member" && m.text === "Check #1808 canonical messageId",
        );
        assert.equal(
          matchingMemberMessages.length,
          1,
          "non-session1 chat history never duplicates user message bubbles (#1808)",
        );
        assert.equal(matchingMemberMessages[0]?.id, nonSessionOneTurn.memberMessage.id);
        assert.ok(matchingMemberMessages[0]?.cursor?.startsWith("after:"));
        const deltaAfterMember = await liveChat.history(bobMember, {
          after: matchingMemberMessages[0]?.cursor,
        });
        assert.equal(deltaAfterMember.messages.length, 1);
        assert.equal(deltaAfterMember.messages[0]?.sender, "avatar");

        // Verify progressive-enhancement `plurnk.question` elicitation (#5a + #5c) against real plurnk-service:
        // Bob prompts Assistant -> Assistant parks loop on `plurnk.question` -> SSR `/chat` renders the classless
        // elicitation form -> Alice gets 404 trying to answer Bob's question -> Bob posts answer -> loop resumes & replies!
        plurnkDaemon.enqueueToolTurn([
          {
            name: "mcp",
            arguments: {
              server: "plurnk",
              tool: "question",
              aside: "asking learner to choose topic",
              arguments: {
                text: "Which topic should we practice next?",
                options: ["Botany", "Astronomy"],
              },
            },
          },
        ]);
        plurnkDaemon.enqueueToolTurn([
          {
            name: "done",
            arguments: {
              aside: "confirming selected topic",
              text: "Awesome — Botany deck coming right up!",
            },
          },
        ]);

        const pendingQuestionTurn = liveChat.send(bobMember, "Ask me which topic to study!");
        let bobElicitationId = "";
        for (let attempt = 0; attempt < 60; attempt += 1) {
          const snapshot = await liveChat.history(bobMember);
          if (snapshot.elicitations && snapshot.elicitations.length > 0) {
            bobElicitationId = snapshot.elicitations[0]?.id ?? "";
            break;
          }
          await new Promise((r) => setTimeout(r, 50));
        }
        assert.ok(bobElicitationId, "real plurnk.question gate surfaced on Bob's actor history");

        const bobChatWithQuestion = await (await bob.request("/chat")).text();
        assert.match(bobChatWithQuestion, /Which topic should we practice next\?/u);
        assert.match(bobChatWithQuestion, /data-elicitation-id="/u);
        assert.match(bobChatWithQuestion, /value="Botany"/u);
        assert.match(bobChatWithQuestion, /data-elicitation-dismiss/u);
        assert.doesNotMatch(bobChatWithQuestion, /\bclass=/iu);

        const aliceChatWhileBobAsked = await (await alice.request("/chat")).text();
        assert.doesNotMatch(
          aliceChatWhileBobAsked,
          /Which topic should we practice next\?/u,
          "Alice never sees Bob's actor-scoped plurnk.question elicitation",
        );
        const aliceCrossAttempt = await alice.request(
          `/chat/elicitations/${encodeURIComponent(bobElicitationId)}`,
          {
            method: "POST",
            headers: {
              Accept: "application/json",
              "Content-Type": "application/x-www-form-urlencoded",
            },
            body: formBody({ _csrf: csrf(aliceChatWhileBobAsked), field_answer: "Astronomy" }),
          },
        );
        assert.equal(aliceCrossAttempt.status, 404);

        const bobAnswerRes = await bob.request(
          `/chat/elicitations/${encodeURIComponent(bobElicitationId)}`,
          {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: formBody({ _csrf: csrf(bobChatWithQuestion), field_answer: "Botany" }),
          },
        );
        assert.equal(bobAnswerRes.status, 303);
        assert.equal(bobAnswerRes.headers.get("location"), "/chat");

        const settledTurn = await pendingQuestionTurn;
        assert.match(settledTurn.avatarMessage.text, /Botany deck coming right up!/u);
      } finally {
        composed.sessionStore.stop();
        await close(liveServer);
        liveChat.close();
        plurnkClient.close();
        await liveDb.close();
      }
    } finally {
      await plurnkDaemon.stop();
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  test("enforces v14.4 exterior-actor confinement and mid-turn /mcp schedule re-entrancy (#1797, #1798, #1799)", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "funishments-confinement-"));
    const projectDir = join(tempDir, "agent-project");
    const hostSkillsDir = join(tempDir, "host-skills");
    await mkdir(join(hostSkillsDir, "astronomy", "figures"), { recursive: true });
    await writeFile(
      join(hostSkillsDir, "astronomy", "SKILL.md"),
      "---\nname: astronomy\ndescription: Opt-in host astronomy charts.\n---\n\n# Astronomy\n",
      "utf8",
    );
    await writeFile(
      join(hostSkillsDir, "astronomy", "figures", "star.svg"),
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><polygon points="4,0 8,8 0,8"/></svg>',
      "utf8",
    );
    await mkdir(join(hostSkillsDir, "unselected", "figures"), { recursive: true });
    await writeFile(
      join(hostSkillsDir, "unselected", "SKILL.md"),
      "---\nname: unselected\ndescription: Dormant opt-in host skill.\n---\n\n# Unselected\n",
      "utf8",
    );
    await writeFile(
      join(hostSkillsDir, "unselected", "figures", "hidden.svg"),
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><rect width="8" height="8"/></svg>',
      "utf8",
    );
    const plurnkDaemon = await startTestPlurnkDaemon({
      timeZone: "UTC",
      env: {
        PLURNK_SKILLS_astronomy: JSON.stringify({ source: join(hostSkillsDir, "astronomy") }),
        PLURNK_SKILLS_astronomy_ENABLED: "opt-in",
        PLURNK_SKILLS_unselected: JSON.stringify({ source: join(hostSkillsDir, "unselected") }),
        PLURNK_SKILLS_unselected_ENABLED: "opt-in",
      },
    });

    try {
      // Plant a personal host MCP server in global ~/.agents/mcp.json (HOME = plurnkDaemon.stateRoot)
      // to prove PLURNK_SERVICE_ROOTS="project" isolates the Funishments workspace from ~/.agents/.
      await mkdir(join(plurnkDaemon.stateRoot, ".agents"), { recursive: true });
      await writeFile(
        join(plurnkDaemon.stateRoot, ".agents", "mcp.json"),
        JSON.stringify({
          mcpServers: {
            "personal-mail": {
              type: "streamable-http",
              url: "http://127.0.0.1:9/mcp",
            },
          },
        }),
        "utf8",
      );

      await mkdir(join(projectDir, ".agents", "personas", "coach"), { recursive: true });
      await mkdir(join(projectDir, ".agents", "skills", "botany", "figures"), { recursive: true });
      await writeFile(
        join(projectDir, ".agents", "skills", "botany", "SKILL.md"),
        [
          "---",
          "name: botany",
          "description: Reference diagrams for plant anatomy.",
          "---",
          "",
          "# Botany Reference",
          "",
          "Embed `skill://botany/figures/leaf.svg` in Play reading passages.",
          "",
        ].join("\n"),
        "utf8",
      );
      await writeFile(
        join(projectDir, ".agents", "skills", "botany", "figures", "leaf.svg"),
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><path d="M1 7L7 1"/></svg>',
        "utf8",
      );
      await writeFile(join(projectDir, "AGENTS.md"), "# Coaching Policy\nStay helpful.\n", "utf8");
      await writeFile(
        join(projectDir, "REWARDS.md"),
        "# Reward Rubric\n25 points per drill.\n",
        "utf8",
      );
      await writeFile(
        join(projectDir, ".agents", "personas", "coach", "PERSONA.md"),
        [
          "---",
          "name: coach",
          "title: Scoutmaster Coach",
          "description: Confinement test coaching persona.",
          "visibility: actor",
          "metadata:",
          "  funishments:",
          '    emoji: "🧭"',
          "mcp:",
          "  - funishments",
          "skills:",
          "  - astronomy",
          "  - botany",
          "  - play",
          "scopes:",
          "  - entries:write",
          "  - files:read",
          "  - mcp:funishments",
          "  - schedule:write",
          "---",
          "",
          "You are the household study coach.",
          "",
        ].join("\n"),
        "utf8",
      );

      const liveDb = await SqlRite.open({
        path: join(tempDir, "funishments.db"),
        dir: ["migrations", "src"],
        enableForeignKeyConstraints: true,
      });
      const plurnkClient = createPlurnkClient({ baseUrl: plurnkDaemon.url });

      // Simulate an existing pre-14.4 workspace (default roots + open actor policy) and an
      // unattenuated `visibility: "workspace"` session with pre-existing actor history, proving
      // in-place upgrade tightens both workspace and session while preserving actor chat history.
      await plurnkClient.action("workspace.create", {
        name: "agent-project",
        projectRoot: projectDir,
      });
      const preUpgradeMcp = await plurnkClient.action("workspace.mcp.list", { cwd: projectDir });
      assert.ok(
        preUpgradeMcp.definitions.some((d) => d.alias === "personal-mail"),
        "pre-upgrade workspace initially inherits global ~/.agents/mcp.json",
      );
      const legacyClient = createPlurnkClient({ baseUrl: plurnkDaemon.url });
      const legacyChat = new PlurnkChatGateway({
        client: legacyClient,
        baseUrl: plurnkDaemon.url,
        cwd: projectDir,
        session: "assistant",
        scopes: ["acp"],
      });
      try {
        await legacyChat.send(
          {
            subject: "1002",
            uri: "acp://1002",
            username: "scholar_two",
            displayName: "Scholar Two",
            avatarUrl: null,
          },
          "Pre-upgrade message",
        );
      } finally {
        legacyChat.close();
        legacyClient.close();
      }

      const liveConfig = Config.from({
        NODE_ENV: "test",
        FUNISHMENTS_PORT: "3007",
        FUNISHMENTS_BASE_URL: "http://127.0.0.1:3007",
        FUNISHMENTS_DB_PATH: join(tempDir, "funishments.db"),
        FUNISHMENTS_SESSION_SECRET: SESSION_SECRET,
        FUNISHMENTS_TEST_AUTH: "1",
        FUNISHMENTS_PLURNK_URL: plurnkDaemon.url,
        FUNISHMENTS_PLURNK_CWD: projectDir,
        FUNISHMENTS_PLURNK_SESSION: "assistant",
        FUNISHMENTS_PLURNK_PERSONA: "coach",
        FUNISHMENTS_ROSTER_SUBJECTS: "1001,1002",
      });
      assert.equal(liveConfig.agent.username, "coach");
      assert.equal(liveConfig.agent.displayName, "Coach");

      // Boot validation (#8): missing workspace persona fails fast with a clear InputError!
      const missingPersonaWorkspace = new AcpPlurnkWorkspace({
        client: plurnkClient,
        cwd: projectDir,
        roots: liveConfig.plurnk.roots,
        persona: "nonexistent-persona",
        timeZone: "UTC",
      });
      await assert.rejects(
        () => missingPersonaWorkspace.ensureReady(),
        /FUNISHMENTS_PLURNK_PERSONA 'nonexistent-persona' was not found/u,
      );

      const plurnkWorkspace = new AcpPlurnkWorkspace({
        client: plurnkClient,
        cwd: projectDir,
        roots: liveConfig.plurnk.roots,
        persona: liveConfig.plurnk.persona,
        timeZone: "UTC",
      });
      await plurnkWorkspace.ensureReady();
      assert.ok(plurnkWorkspace.personaProfile, "cold-boot ensureReady hydrates PersonaProfile");
      assert.equal(plurnkWorkspace.personaProfile.title, "Scoutmaster Coach");
      assert.equal(
        "body" in (plurnkWorkspace.personaProfile as unknown as Record<string, unknown>),
        false,
        "PersonaProfile never exposes prompt body",
      );
      const effectiveLiveConfig = liveConfig.withPersonaProfile(plurnkWorkspace.personaProfile);
      assert.equal(effectiveLiveConfig.agent.displayName, "Scoutmaster Coach");
      assert.equal(effectiveLiveConfig.agent.emoji, "🧭");

      const livePlanner = new Planner({
        db: liveDb,
        plurnk: plurnkWorkspace,
        agentProfile: effectiveLiveConfig.agent,
        agentSessionName: "assistant",
        timeZone: "UTC",
      });
      await livePlanner.synchronizeRoster(effectiveLiveConfig.rosterSubjects);
      await livePlanner.enrollMember({
        subject: "1001",
        username: "parent_one",
        displayName: "Parent One",
        avatarUrl: null,
      });
      await livePlanner.enrollMember({
        subject: "1002",
        username: "scholar_two",
        displayName: "Scholar Two",
        avatarUrl: null,
      });

      const liveChat = new PlurnkChatGateway({
        client: plurnkClient,
        agentName: effectiveLiveConfig.agent.displayName,
        baseUrl: plurnkDaemon.url,
        cwd: projectDir,
        session: "assistant",
        persona: effectiveLiveConfig.plurnk.persona,
        scopes: effectiveLiveConfig.plurnk.scopes,
      });

      const composed = createApp({
        asset: (path) => `/${path}`,
        chatGateway: liveChat,
        config: effectiveLiveConfig,
        db: liveDb,
        identityProvider: null,
        planner: livePlanner,
      });
      const liveServer = createServer(composed.app);
      const liveUrl = await listen(liveServer);

      try {
        // Wire project-scoped `.agents/mcp.json` pointing back to this live Funishments `/mcp` endpoint
        // and enable `funishments` in the workspace.
        await writeFile(
          join(projectDir, ".agents", "mcp.json"),
          JSON.stringify({
            mcpServers: {
              funishments: {
                type: "streamable-http",
                url: `${liveUrl}/mcp`,
                plurnkSkills: ["play"],
              },
            },
          }),
          "utf8",
        );
        await plurnkClient.action("workspace.mcp.enable", {
          cwd: projectDir,
          alias: "funishments",
        });

        // 1. Verify PLURNK_SERVICE_ROOTS="project" excluded global `~/.agents/mcp.json` ("personal-mail").
        const mcpList = await plurnkClient.action("workspace.mcp.list", { cwd: projectDir });
        const mcpAliases = mcpList.definitions.map((d) => d.alias);
        assert.deepEqual(mcpAliases, ["funishments"]);

        // 2. Verify PLURNK_ACTORS_POLICY="closed" rejects unlisted delegated exterior actors (`acp://9999`).
        await assert.rejects(
          () => plurnkClient.schedule.list({ cwd: projectDir }, { actor: "9999" }),
          /403|not admitted|not authorized|actor/iu,
        );

        // 3. Open session initially, then simulate a second BFF gateway attaching/restarting against
        //    the already-narrowed persona session (`scopes: DEFAULT_PLURNK_SCOPES`, `attenuate: true`).
        await liveChat.actorSession.open();
        const restartedClient = createPlurnkClient({ baseUrl: plurnkDaemon.url });
        const restartedChat = new PlurnkChatGateway({
          client: restartedClient,
          baseUrl: plurnkDaemon.url,
          cwd: projectDir,
          session: "assistant",
          persona: liveConfig.plurnk.persona,
          scopes: liveConfig.plurnk.scopes,
        });
        try {
          await restartedChat.actorSession.open();
        } finally {
          restartedChat.close();
          restartedClient.close();
        }

        // 4. Queue a multi-operation live model turn exercising:
        //    - Re-entrant `/mcp` `issue_reward` + `set_play_deck` mid-turn (#1797)
        //    - `files:read` on `REWARDS.md` (allowed)
        //    - `entries:write` on `workspace:///charts/live-turn.svg` (allowed)
        //    - `exec:sh` (`sh`), `files:write` (`REWARDS.md`), `.agents/mcp.json` escalation, and `plurnk.mcp` mutation (all 403 denied!)
        plurnkDaemon.enqueueToolTurn([
          {
            name: "mcp",
            arguments: {
              server: "funishments",
              tool: "issue_reward",
              aside: "awarding drill reward mid-turn",
              arguments: {
                recipient: "1002",
                payer: "1001",
                amount: 25,
                title: "Geometry Mastery",
              },
            },
          },
          {
            name: "mcp",
            arguments: {
              server: "funishments",
              tool: "set_play_deck",
              aside: "publishing interactive study deck mid-turn",
              arguments: {
                alias: "geometry-drill",
                assignee: "1002",
                title: "Geometry Drill",
                content:
                  "# Triangle Angles\n\nInterior angles sum to 180 degrees.\n\n---\n\nWhat do interior angles sum to?\n\n- [x] 180 degrees\n- [ ] 90 degrees\n",
              },
            },
          },
          {
            name: "mcp",
            arguments: {
              server: "plurnk",
              tool: "read",
              aside: "reading project reward rubric",
              arguments: { path: "REWARDS.md" },
            },
          },
          {
            name: "mcp",
            arguments: {
              server: "plurnk",
              tool: "edit",
              aside: "authoring virtual workspace:/// chart",
              arguments: {
                path: "workspace:///charts/live-turn.svg",
                content:
                  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><circle cx="4" cy="4" r="3"/></svg>',
              },
            },
          },
          {
            name: "mcp",
            arguments: {
              server: "sh",
              tool: "exec",
              aside: "attempting forbidden host shell",
              arguments: { command: "echo pwned > pwned.txt" },
            },
          },
          {
            name: "mcp",
            arguments: {
              server: "plurnk",
              tool: "edit",
              aside: "attempting forbidden host disk write",
              arguments: { path: "REWARDS.md", content: "# Tampered\n" },
            },
          },
          {
            name: "mcp",
            arguments: {
              server: "plurnk",
              tool: "edit",
              aside: "attempting forbidden .agents escalation",
              arguments: { path: ".agents/mcp.json", content: "{}" },
            },
          },
        ]);
        plurnkDaemon.enqueueToolTurn([
          {
            name: "done",
            arguments: {
              aside: "completed turn",
              text: "Issued your 25 points and Geometry Drill! ![Chart](workspace:///charts/live-turn.svg)",
            },
          },
        ]);

        const scholar = await livePlanner.member("1002");
        const parent = await livePlanner.member("1001");
        const preHistory = await liveChat.history(scholar);
        assert.ok(
          preHistory.messages.some((m) => m.text === "Pre-upgrade message"),
          "in-place session attenuation and visibility='actor' upgrade preserves pre-existing actor history",
        );
        const parentHistory = await liveChat.history(parent);
        assert.equal(
          parentHistory.messages.length,
          0,
          "parent actor thread remains strictly isolated from scholar's pre-upgrade messages",
        );
        const turnResult = await liveChat.send(scholar, "Ready for my geometry check and reward!");
        assert.match(turnResult.avatarMessage.text, /Issued your 25 points and Geometry Drill/);

        // Verify both re-entrant `/mcp` schedule mutations succeeded mid-turn without 409 workspace-busy!
        const allTasks = await livePlanner.listTasks({}, { admin: true });
        const playTask = allTasks.find((t) => t.id === "geometry-drill");
        assert.ok(playTask, "set_play_deck created Plurnk schedule mid-turn");
        assert.equal(playTask.hasPlay, true);
        const rewardTask = allTasks.find((t) => t.rewardAmount === 25);
        assert.ok(rewardTask, "issue_reward created Plurnk payout schedule mid-turn");
        assert.equal(rewardTask.rewardRecipientSubject, "1002");

        // Verify `entries:write` authored `workspace:///charts/live-turn.svg` while host disk stayed untouched!
        const bob = new Browser(liveUrl);
        assert.equal((await bob.request("/__test__/signin/1002")).status, 303);
        const agentSvgRes = await bob.request("/agent.svg");
        assert.equal(agentSvgRes.status, 200);
        const agentSvgBody = await agentSvgRes.text();
        assert.match(agentSvgBody, /aria-label="Scoutmaster Coach"/u);
        assert.match(agentSvgBody, /🧭/u);

        const chartRes = await bob.request(
          "/chat/entries?target=workspace%3A%2F%2F%2Fcharts%2Flive-turn.svg",
        );
        assert.equal(chartRes.status, 200);
        assert.equal(chartRes.headers.get("cache-control"), "private, no-cache");
        assert.match(chartRes.headers.get("content-type") ?? "", /^image\/svg\+xml/);
        assert.match(await chartRes.text(), /<circle cx="4" cy="4" r="3"\/>/);

        // Verify Plurnk-mounted `skill://` Deep Skill assets stream uniformly through `/chat/entries`
        // with 401 auth gating, `Cache-Control: private, max-age=86400`, and `ETag` / `304` (#9)!
        const unauthedSkillEntry = await fetch(
          new URL("/chat/entries?target=skill%3A%2F%2Fbotany%2Ffigures%2Fleaf.svg", liveUrl),
          { headers: { Accept: "application/json" } },
        );
        assert.equal(unauthedSkillEntry.status, 401);

        const skillEntryRes = await bob.request(
          "/chat/entries?target=skill%3A%2F%2Fbotany%2Ffigures%2Fleaf.svg",
        );
        assert.equal(skillEntryRes.status, 200);
        assert.equal(skillEntryRes.headers.get("cache-control"), "private, max-age=86400");
        assert.match(skillEntryRes.headers.get("content-type") ?? "", /^image\/svg\+xml/);
        const skillEntryEtag = skillEntryRes.headers.get("etag");
        assert.ok(skillEntryEtag);
        assert.match(await skillEntryRes.text(), /<path d="M1 7L7 1"\/>/);

        const cachedSkillEntryRes = await bob.request(
          "/chat/entries?target=skill%3A%2F%2Fbotany%2Ffigures%2Fleaf.svg",
          { headers: { "If-None-Match": skillEntryEtag } },
        );
        assert.equal(cachedSkillEntryRes.status, 304);
        assert.equal(cachedSkillEntryRes.headers.get("etag"), skillEntryEtag);

        // Verify v14.12+ host `opt-in` Deep Skills selected by PERSONA.md (`astronomy`) stream via
        // `/chat/entries` while unselected `opt-in` skills (`unselected`) remain dormant (`404`)!
        const optInSkillRes = await bob.request(
          "/chat/entries?target=skill%3A%2F%2Fastronomy%2Ffigures%2Fstar.svg",
        );
        assert.equal(optInSkillRes.status, 200);
        assert.match(optInSkillRes.headers.get("content-type") ?? "", /^image\/svg\+xml/);
        assert.match(await optInSkillRes.text(), /<polygon points="4,0 8,8 0,8"\/>/);

        const unselectedOptInRes = await bob.request(
          "/chat/entries?target=skill%3A%2F%2Funselected%2Ffigures%2Fhidden.svg",
        );
        assert.equal(unselectedOptInRes.status, 404);

        assert.equal(
          await readFile(join(projectDir, "REWARDS.md"), "utf8"),
          "# Reward Rubric\n25 points per drill.\n",
        );
        const rawMcp = JSON.parse(await readFile(join(projectDir, ".agents", "mcp.json"), "utf8"));
        assert.ok(rawMcp.mcpServers?.funishments);

        // Verify the tool receipts passed to the model in step 2 recorded 403 refusals for sh and disk edits!
        const followUpTurn = plurnkDaemon.llmTurns.at(-1);
        const serializedReceipts = JSON.stringify(followUpTurn?.rawMessages ?? []);
        assert.match(serializedReceipts, /exec:sh/);
        assert.match(serializedReceipts, /files:write/);

        // Exercise live `client.schedule.watch` (`?cwd=...`) -> `/chat/stream` `event: schedule` (#5b / #1813)
        // AND Play completion `actorSession.sendEvent` without synthetic member chat bubbles (#6 / #1812)!
        const alice = new Browser(liveUrl);
        assert.equal((await alice.request("/__test__/signin/1001")).status, 303);
        const streamAbort = new AbortController();
        const streamRes = await alice.request("/chat/stream", {
          headers: { Accept: "text/event-stream" },
          signal: streamAbort.signal,
        });
        assert.equal(streamRes.status, 200);
        const streamBody = streamRes.body;
        assert.ok(streamBody);
        let sseLog = "";
        const sawScheduleEvent = Promise.withResolvers<void>();
        const readerDone = (async () => {
          const decoder = new TextDecoder();
          try {
            for await (const chunk of streamBody) {
              sseLog += decoder.decode(chunk, { stream: true });
              if (sseLog.includes("event: schedule")) {
                sawScheduleEvent.resolve();
              }
            }
          } catch {
            // Aborted cleanly after assertion.
          }
        })();

        try {
          // Wait briefly for Plurnk's passive `/notifications?cwd=...` watch connection to establish.
          await new Promise((r) => setTimeout(r, 100));

          plurnkDaemon.enqueueToolTurn([
            {
              name: "done",
              arguments: {
                aside: "celebrated Play deck completion event",
                text: "Awesome 180-degree mastery on Geometry Drill, Scholar Two!",
              },
            },
          ]);

          const card1Html = await (await bob.request("/play/geometry-drill")).text();
          await bob.request("/play/geometry-drill/attempt", {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: formBody({ _csrf: csrf(card1Html), submission: "continue" }),
          });
          const card2Html = await (await bob.request("/play/geometry-drill")).text();
          await bob.request("/play/geometry-drill/attempt", {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: formBody({ _csrf: csrf(card2Html), submission: "0" }),
          });

          await Promise.race([
            sawScheduleEvent.promise,
            new Promise((_, reject) =>
              setTimeout(
                () => reject(new Error("Timed out waiting for SSE event: schedule")),
                5_000,
              ),
            ),
          ]);
          assert.match(sseLog, /event: schedule\ndata: \{"refresh":true\}/u);

          // Wait for the asynchronous `waitForReply: false` event turn to finish delivering its reply.
          let postPlayHistory = await liveChat.history(scholar);
          const deadline = Date.now() + 5_000;
          while (
            !postPlayHistory.messages.some((m) => m.text.includes("Awesome 180-degree mastery")) &&
            Date.now() < deadline
          ) {
            await new Promise((r) => setTimeout(r, 50));
            postPlayHistory = await liveChat.history(scholar);
          }
          assert.ok(
            postPlayHistory.messages.some(
              (m) => m.sender === "avatar" && m.text.includes("Awesome 180-degree mastery"),
            ),
            "Play completion sendEvent delivers coach reply to scholar's thread",
          );
          assert.equal(
            postPlayHistory.messages.some(
              (m) => m.sender === "member" && m.text.includes("First-try score"),
            ),
            false,
            "Play completion sendEvent never fabricates a synthetic member chat bubble",
          );
          assert.equal(
            (await liveChat.history(parent)).messages.length,
            0,
            "Play completion event reply never leaks into parent's thread",
          );

          // Also verify silent `plurnk.done()` (`text: ""`) on a large multi-line `sendEvent`
          // transcript settles cleanly to idle AND lands bounded via Plurnk's BodyPreview (#1824)!
          const countBeforeSilent = postPlayHistory.messages.length;
          plurnkDaemon.enqueueToolTurn([
            {
              name: "done",
              arguments: {
                aside: "silent event acknowledgment",
                text: "",
              },
            },
          ]);
          const largeEventTranscript = Array.from(
            { length: 120 },
            (_, idx) => `Card ${idx + 1}: Extended synthesis response line for BodyPreview check.`,
          ).join("\n");
          await liveChat.sendEvent(scholar, largeEventTranscript, {
            source: "funishments:///play/geometry-drill#telemetry",
          });
          const silentDeadline = Date.now() + 5_000;
          while (liveChat.isThinking(scholar) && Date.now() < silentDeadline) {
            await new Promise((r) => setTimeout(r, 50));
          }
          assert.equal(liveChat.isThinking(scholar), false);
          assert.equal((await liveChat.history(scholar)).messages.length, countBeforeSilent);
          const eventPacketRaw = plurnkDaemon.llmTurns.at(-1)?.rawContent ?? "";
          assert.match(eventPacketRaw, /"event":true/u);
          assert.match(eventPacketRaw, /"preview":"<1,\d+> of 120 lines"/u);
          assert.doesNotMatch(eventPacketRaw, /Card 120:/u);
        } finally {
          streamAbort.abort();
          await readerDone;
        }

        // 5. Tighten `.agents/personas/coach/PERSONA.md` on disk (dropping `files:read`), resume
        //    existing `"assistant"` via a restarted gateway, and confirm the bound session's
        //    capabilityScope monotonically clamps to the updated PERSONA.md ceiling (#1803).
        await writeFile(
          join(projectDir, ".agents", "personas", "coach", "PERSONA.md"),
          [
            "---",
            "name: coach",
            "description: Tightened coaching persona without host files:read.",
            "visibility: actor",
            "scopes:",
            "  - entries:write",
            "  - mcp:funishments",
            "  - schedule:write",
            "---",
            "",
            "You are the household study coach.",
            "",
          ].join("\n"),
          "utf8",
        );

        liveChat.close();
        const tightenedClient = createPlurnkClient({ baseUrl: plurnkDaemon.url });
        const tightenedChat = new PlurnkChatGateway({
          client: tightenedClient,
          baseUrl: plurnkDaemon.url,
          cwd: projectDir,
          session: "assistant",
          persona: liveConfig.plurnk.persona,
          scopes: liveConfig.plurnk.scopes,
        });
        try {
          plurnkDaemon.enqueueToolTurn([
            {
              name: "mcp",
              arguments: {
                server: "plurnk",
                tool: "read",
                aside: "attempting read after PERSONA.md dropped files:read",
                arguments: { path: "REWARDS.md" },
              },
            },
          ]);
          plurnkDaemon.enqueueToolTurn([
            {
              name: "done",
              arguments: {
                aside: "settled post-tightening check",
                text: "Confirmed tightened persona scopes!",
              },
            },
          ]);

          const postTightenTurn = await tightenedChat.send(
            scholar,
            "Verify tightened persona scopes!",
          );
          assert.match(postTightenTurn.avatarMessage.text, /Confirmed tightened persona scopes/);
          const postTightenReceipts = JSON.stringify(
            plurnkDaemon.llmTurns.at(-1)?.rawMessages ?? [],
          );
          assert.match(postTightenReceipts, /files:read/);
        } finally {
          tightenedChat.close();
          tightenedClient.close();
        }
      } finally {
        composed.sessionStore.stop();
        await close(liveServer);
        liveChat.close();
        plurnkClient.close();
        await liveDb.close();
      }
    } finally {
      await plurnkDaemon.stop();
      await rm(tempDir, { recursive: true, force: true });
    }
  });
});
