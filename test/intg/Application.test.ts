import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { SkillsClient } from "@modelcontextprotocol/client/ext/skills";
import SqlRite from "@possumtech/sqlrite";
import { issueAgentAccessToken } from "../../src/auth/AgentAccessToken.ts";
import type IdentityProvider from "../../src/auth/IdentityProvider.ts";
import type { AuthorizationRequest, OAuthTransaction } from "../../src/auth/IdentityProvider.ts";
import Config from "../../src/Config.ts";
import createApp from "../../src/createApp.ts";
import type { IdentityProfile } from "../../src/planner/Planner.ts";
import Planner from "../../src/planner/Planner.ts";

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

function itemId(html: string): number {
  const value = html.match(/data-item-id="(\d+)"/)?.[1];
  assert.ok(value, "page must render an item id");
  return Number(value);
}

function formBody(properties: Record<string, string | string[]>): URLSearchParams {
  const body = new URLSearchParams();
  for (const [name, rawValue] of Object.entries(properties)) {
    for (const value of Array.isArray(rawValue) ? rawValue : [rawValue]) body.append(name, value);
  }
  return body;
}

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return `http://127.0.0.1:${address.port}`;
}

async function close(server: Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}

describe("composed application", () => {
  let db: SqlRite;
  let planner: Planner;
  let server: Server;
  let stopSessionStore: () => void;
  let baseUrl: string;
  let chatMediaDir: string;
  let extraSkillsDir: string;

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
      chatMediaDir,
      config,
      db,
      identityProvider: provider,
      planner,
      skillsDir: extraSkillsDir,
    });
    stopSessionStore = () => composed.sessionStore.stop();
    server = createServer(composed.app);
    baseUrl = await listen(server);
    return provider;
  }

  beforeEach(async () => {
    chatMediaDir = await mkdtemp(join(tmpdir(), "funishments-media-"));
    extraSkillsDir = await mkdtemp(join(tmpdir(), "funishments-skills-"));
    await mkdir(join(extraSkillsDir, "botany", "figures"), { recursive: true });
    await writeFile(
      join(extraSkillsDir, "botany", "SKILL.md"),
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
    );
    await writeFile(
      join(extraSkillsDir, "botany", "figures", "leaf.svg"),
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><path d="M1 7L7 1"/></svg>',
    );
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
      chatMediaDir,
      config,
      db,
      identityProvider: null,
      planner,
      skillsDir: extraSkillsDir,
    });
    stopSessionStore = () => composed.sessionStore.stop();
    server = createServer(composed.app);
    baseUrl = await listen(server);
  });

  afterEach(async () => {
    stopSessionStore();
    await close(server);
    await db.close();
    await rm(chatMediaDir, { recursive: true, force: true });
    await rm(extraSkillsDir, { recursive: true, force: true });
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
        assignee_id: String(bobMember.id),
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
      body: formBody({ _csrf: csrf(aliceHtml), after: "0", message: "ping" }),
    });
    assert.equal(chatTurnResponse.status, 201);
    assert.deepEqual(await chatTurnResponse.json(), {
      memberMessage: { id: "1", sender: "member", text: "ping", html: "<p>ping</p>" },
      avatarMessage: { id: "2", sender: "avatar", text: "pong", html: "<p>pong</p>" },
      messages: [
        { id: "1", sender: "member", text: "ping", html: "<p>ping</p>" },
        { id: "2", sender: "avatar", text: "pong", html: "<p>pong</p>" },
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
    const agentMember = await planner.memberBySubject("agent:inspector");
    const familyMember = await planner.memberBySubject("1001");
    assert.ok(agentMember && familyMember);
    const newPage = await agent.request("/items/new");
    const newHtml = await newPage.text();
    assert.doesNotMatch(
      newHtml,
      new RegExp(`<option value="${agentMember.id}"[^>]*>Agent Inspector`),
    );
    assert.match(newHtml, new RegExp(`<option value="${familyMember.id}"[^>]*>Member 1001`));
    const rejected = await agent.request("/items", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: formBody({
        _csrf: csrf(newHtml),
        title: "Assign inspection identity",
        emoji: "🔎",
        assignee_id: String(agentMember.id),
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
        assignee_id: String(familyMember.id),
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

  test("OIDC callback consumes its transaction, rotates the session, and maps the roster", async () => {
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

  test("Funishments MCP endpoint (/mcp) serves SEP-2640 skills and provides administrative control over the board", async () => {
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
      assert.deepEqual(listedSkills.skills.map((skill) => skill.frontmatter.name).sort(), [
        "botany",
        "play",
      ]);
      const playSkillEntry = listedSkills.skills.find((skill) => skill.frontmatter.name === "play");
      assert.ok(playSkillEntry);
      const playManifest = await skillsClient.read(playSkillEntry);
      assert.equal(playManifest.verified, true);
      assert.match(playManifest.body ?? "", /Magic Markdown/u);

      const toolsList = await client.listTools();
      assert.deepEqual(toolsList.tools.map(({ name }) => name).sort(), [
        "complete_task",
        "create_task",
        "delete_task",
        "get_reward_ledger",
        "get_task",
        "issue_reward",
        "list_members",
        "list_tasks",
        "reopen_play_card",
        "save_chat_media",
        "uncomplete_task",
        "update_task",
      ]);

      const parseToolJson = (result: Awaited<ReturnType<typeof client.callTool>>) => {
        const block = result.content[0];
        assert.ok(block && block.type === "text");
        return JSON.parse(block.text);
      };

      const membersPayload = parseToolJson(
        await client.callTool({ name: "list_members", arguments: {} }),
      );
      assert.equal(membersPayload.agent.subject, "agent:assistant");
      assert.equal(membersPayload.agent.avatarUrl, "/agent.svg");
      assert.equal(membersPayload.members.length, 2);
      const bobMember = membersPayload.members.find(
        (m: { subject: string }) => m.subject === "1002",
      );
      assert.ok(bobMember);

      const createdPayload = parseToolJson(
        await client.callTool({
          name: "create_task",
          arguments: {
            title: "Brush teeth before bed",
            assigneeId: bobMember.id,
            emoji: "🪥",
            recurrence: { repeat: "daily", interval: 1 },
          },
        }),
      );
      const agentTask = createdPayload.task;
      assert.equal(agentTask.title, "Brush teeth before bed");
      assert.equal(agentTask.assigner.subject, "agent:assistant");
      assert.equal(agentTask.assigner.avatarUrl, "/agent.svg");
      assert.equal(agentTask.assignee.id, bobMember.id);

      const bobHtml = await (await bob.request("/")).text();
      assert.match(bobHtml, /Brush teeth before bed/);
      assert.match(bobHtml, /src="\/agent\.svg"/);
      assert.match(bobHtml, /data-status="assigned-incomplete"/);

      const invalidAssign = await client.callTool({
        name: "create_task",
        arguments: {
          title: "Invalid self-assign to Assistant",
          assigneeId: membersPayload.agent.id,
        },
      });
      assert.equal(invalidAssign.isError, true);
      assert.match(parseToolJson(invalidAssign).message, /list_members\.members, not Assistant/);

      const updatedPayload = parseToolJson(
        await client.callTool({
          name: "update_task",
          arguments: {
            itemId: agentTask.id,
            title: "Brush and floss teeth",
          },
        }),
      );
      assert.equal(updatedPayload.task.title, "Brush and floss teeth");
      assert.equal(updatedPayload.task.recurrence.repeat, "daily");

      const agentSubmit = await bob.request(`/items/${agentTask.id}/submit`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: formBody({ _csrf: csrf(bobHtml) }),
      });
      assert.equal(agentSubmit.status, 303);
      const bobChatAfterAgentSubmit = await (await bob.request("/chat/messages")).json();
      assert.equal(
        bobChatAfterAgentSubmit.messages.length,
        2,
        "submitting an Assistant-assigned task wakes Assistant",
      );
      assert.match(
        bobChatAfterAgentSubmit.messages[0].text,
        /\*\*Member 1002\*\* \(@member_1002\) submitted \*\*🪥 Brush and floss teeth\*\* \(task #\d+\) for approval!/,
      );
      assert.match(bobChatAfterAgentSubmit.messages[1].text, /Pong:/);

      const completedPayload = parseToolJson(
        await client.callTool({
          name: "complete_task",
          arguments: { itemId: agentTask.id },
        }),
      );
      assert.equal(completedPayload.task.verifiedToday, true);
      assert.equal(completedPayload.task.lastCompletedOn, "2026-08-23");
      assert.match(await (await bob.request("/")).text(), /data-status="assigned-verified"/);

      const uncompletedPayload = parseToolJson(
        await client.callTool({
          name: "uncomplete_task",
          arguments: { itemId: agentTask.id },
        }),
      );
      assert.equal(uncompletedPayload.task.verifiedToday, false);
      assert.equal(uncompletedPayload.task.lastCompletedOn, null);

      const resourceResult = await client.readResource({ uri: "mcp:///tasks" });
      const resourceBlock = resourceResult.contents[0];
      assert.ok(resourceBlock && "text" in resourceBlock);
      const snapshot = JSON.parse(resourceBlock.text);
      assert.equal(snapshot.agent.subject, "agent:assistant");
      assert.equal(snapshot.tasks.length, 1);
      assert.equal(snapshot.tasks[0].title, "Brush and floss teeth");

      const deletedPayload = parseToolJson(
        await client.callTool({
          name: "delete_task",
          arguments: { itemId: agentTask.id },
        }),
      );
      assert.equal(deletedPayload.deleted, true);
      assert.doesNotMatch(
        await (await bob.request("/")).text(),
        /<span data-item-name>Brush and floss teeth<\/span>/,
      );

      const aliceMember = membersPayload.members.find(
        (m: { subject: string }) => m.subject === "1001",
      );
      assert.ok(aliceMember);
      const playPayload = parseToolJson(
        await client.callTool({
          name: "create_task",
          arguments: {
            title: "Times Table Sprint",
            assignerId: aliceMember.id,
            assigneeId: bobMember.id,
            emoji: "🕹️",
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
      const playTask = playPayload.task;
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
          assignee_id: String(bobMember.id),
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
        2,
        "finishing a human-assigned Play deck does not wake Assistant",
      );

      const inspectedPlay = parseToolJson(
        await client.callTool({
          name: "get_task",
          arguments: { id: playTask.id },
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

      const replayCard1Html = await (await bob.request(`/play/${playTask.id}`)).text();
      assert.match(replayCard1Html, /Card 1 of 2/);
      await bob.request(`/play/${playTask.id}/attempt`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: formBody({ _csrf: csrf(replayCard1Html), submission: "1" }),
      });
      const replayCard2Html = await (await bob.request(`/play/${playTask.id}`)).text();
      await bob.request(`/play/${playTask.id}/attempt`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: formBody({ _csrf: csrf(replayCard2Html), submission: "Replay practice!" }),
      });

      const agentPlay = parseToolJson(
        await client.callTool({
          name: "create_task",
          arguments: {
            title: "Owl Fact Activity",
            assigneeId: bobMember.id,
            emoji: "🦉",
            content: [
              "Write one fact about owls:",
              '<textarea placeholder="Owl fact..."></textarea>',
            ].join("\n"),
          },
        }),
      ).task;
      assert.equal(agentPlay.assigner.subject, "agent:assistant");
      const agentPlayHtml = await (await bob.request(`/play/${agentPlay.id}`)).text();
      await bob.request(`/play/${agentPlay.id}/attempt`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: formBody({ _csrf: csrf(agentPlayHtml), submission: "Owls fly silently." }),
      });
      const bobChatAfterAgentPlay = await (await bob.request("/chat/messages")).json();
      assert.equal(
        bobChatAfterAgentPlay.messages.length,
        4,
        "finishing an Assistant-assigned Play deck wakes Assistant",
      );
      assert.match(
        bobChatAfterAgentPlay.messages[2].text,
        /\*\*Member 1002\*\* \(@member_1002\) completed \[🦉 Owl Fact Activity\]\(\/play\/\d+\) \(task #\d+\)!/,
      );
      assert.match(bobChatAfterAgentPlay.messages[2].text, /Owls fly silently\./);
      assert.match(bobChatAfterAgentPlay.messages[3].text, /Pong:/);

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
        4,
        "practice replays never re-wake Assistant",
      );
      await client.callTool({ name: "delete_task", arguments: { id: agentPlay.id } });

      const midnightRolloverTask = parseToolJson(
        await client.callTool({
          name: "create_task",
          arguments: {
            title: "Midnight rollover check",
            assigneeId: bobMember.id,
            startsOn: "2026-08-22",
          },
        }),
      );
      assert.equal(midnightRolloverTask.task.startsOn, "2026-08-23");

      await client.callTool({
        name: "delete_task",
        arguments: { id: midnightRolloverTask.task.id },
      });

      const boundedYearlyTask = parseToolJson(
        await client.callTool({
          name: "create_task",
          arguments: {
            title: "Mother's Day brunch",
            assigneeId: bobMember.id,
            startsOn: "2026-08-23",
            recurrence: {
              repeat: "yearly",
              yearlyMonth: 5,
              yearlyOrdinal: 2,
              yearlyWeekday: "SU",
              count: 2,
            },
          },
        }),
      );
      assert.equal(
        boundedYearlyTask.task.rrule,
        "FREQ=YEARLY;BYMONTH=5;BYDAY=SU;BYSETPOS=2;COUNT=2",
      );
      await client.callTool({
        name: "delete_task",
        arguments: { id: boundedYearlyTask.task.id },
      });

      await client.callTool({
        name: "delete_task",
        arguments: { id: playTask.id },
      });

      const mediaPayload = parseToolJson(
        await client.callTool({
          name: "save_chat_media",
          arguments: {
            filename: "fraction-pie.svg",
            alt: "Fraction pie",
            svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><script>alert(1)</script><circle cx="5" cy="5" r="4"/></svg>',
          },
        }),
      );
      assert.equal(mediaPayload.url, "/chat/media/fraction-pie.svg");
      assert.equal(mediaPayload.markdown, "![Fraction pie](/chat/media/fraction-pie.svg)");

      const unauthedMedia = await fetch(new URL("/chat/media/fraction-pie.svg", baseUrl), {
        headers: { Accept: "application/json" },
      });
      assert.equal(unauthedMedia.status, 401);

      const authedMedia = await bob.request("/chat/media/fraction-pie.svg");
      assert.equal(authedMedia.status, 200);
      assert.match(authedMedia.headers.get("content-type") ?? "", /^image\/svg\+xml/);
      const svgBody = await authedMedia.text();
      assert.match(svgBody, /<circle cx="5" cy="5" r="4"\/>/);
      assert.doesNotMatch(svgBody, /<script>/i);

      const unauthedSkillMedia = await fetch(
        new URL("/skills/media/botany/figures/leaf.svg", baseUrl),
        { headers: { Accept: "application/json" } },
      );
      assert.equal(unauthedSkillMedia.status, 401);

      const authedSkillMedia = await bob.request("/skills/media/botany/figures/leaf.svg");
      assert.equal(authedSkillMedia.status, 200);
      assert.match(authedSkillMedia.headers.get("content-type") ?? "", /^image\/svg\+xml/);
      assert.match(await authedSkillMedia.text(), /<path d="M1 7L7 1"\/>/);

      assert.ok(aliceMember);
      const issuedToday = parseToolJson(
        await client.callTool({
          name: "issue_reward",
          arguments: {
            recipientId: bobMember.id,
            payerId: aliceMember.id,
            amount: 300,
            title: "Plant Science Close-Reading Sweep",
          },
        }),
      );
      assert.equal(issuedToday.prebanked, false);
      assert.equal(issuedToday.ledger.today.remaining, 0);

      const issuedPrebank = parseToolJson(
        await client.callTool({
          name: "issue_reward",
          arguments: {
            recipientId: bobMember.id,
            payerId: aliceMember.id,
            amount: 150,
            title: "Evening Momentum Bonus",
          },
        }),
      );
      assert.equal(issuedPrebank.prebanked, true);
      assert.equal(issuedPrebank.ledger.tomorrowPrebank.remaining, 0);

      const overCapAttempt = await client.callTool({
        name: "issue_reward",
        arguments: {
          recipientId: bobMember.id,
          payerId: aliceMember.id,
          amount: 25,
          title: "Overflow pre-bank",
        },
      });
      assert.equal(overCapAttempt.isError, true);

      const ledgerRead = parseToolJson(
        await client.callTool({
          name: "get_reward_ledger",
          arguments: { recipientId: bobMember.id },
        }),
      );
      assert.equal(ledgerRead.recipients[0].unsettledTotal, 450);

      const closeReadingTask = parseToolJson(
        await client.callTool({
          name: "create_task",
          arguments: {
            title: "Botany Close-Reading Lab",
            assigneeId: bobMember.id,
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

      // Card 1: reading view records dwell start, then Continue advances to multi-select Card 2
      const closeCard1Html = await (await bob.request(`/play/${closeReadingTask.id}`)).text();
      await bob.request(`/play/${closeReadingTask.id}/attempt`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: formBody({ _csrf: csrf(closeCard1Html), submission: "continue" }),
      });

      // Card 2 renders collapsible reference passage + multi-select checkboxes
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

      // Card 3: submit low-effort reflection, then Assistant bounces ONLY Card 3 via reopen_play_card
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
            itemId: closeReadingTask.id,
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
        await client.callTool({ name: "get_task", arguments: { itemId: closeReadingTask.id } }),
      );
      assert.equal(finalCheck.task.verifiedToday, true);

      await client.callTool({ name: "delete_task", arguments: { id: closeReadingTask.id } });
      await client.callTool({ name: "delete_task", arguments: { id: issuedToday.task.id } });
      await client.callTool({ name: "delete_task", arguments: { id: issuedPrebank.task.id } });
    } finally {
      await client.close();
    }
  });

  test("Tasks and Play shells stay available when the chat gateway fails while chat endpoints fail loudly", async () => {
    stopSessionStore();
    await close(server);

    const config = Config.from({
      NODE_ENV: "test",
      FUNISHMENTS_PORT: "3004",
      FUNISHMENTS_BASE_URL: "http://127.0.0.1:3004",
      FUNISHMENTS_DB_PATH: ":memory:",
      FUNISHMENTS_SESSION_SECRET: SESSION_SECRET,
      FUNISHMENTS_TEST_AUTH: "1",
      FUNISHMENTS_ROSTER_SUBJECTS: "1001,1002",
    });
    const failingChatGateway = {
      async history() {
        throw new Error("Simulated Plurnk gateway outage");
      },
      async send() {
        throw new Error("Simulated Plurnk send outage");
      },
      subscribe() {
        return () => {};
      },
    };
    const composed = createApp({
      asset: (path) => `/${path}`,
      chatGateway: failingChatGateway,
      chatMediaDir,
      config,
      db,
      identityProvider: null,
      planner,
    });
    stopSessionStore = () => composed.sessionStore.stop();
    server = createServer(composed.app);
    baseUrl = await listen(server);

    const alice = new Browser(baseUrl);
    assert.equal((await alice.request("/__test__/signin/1001")).status, 303);
    const aliceMember = await planner.memberBySubject("1001");
    assert.ok(aliceMember);
    await planner.createTask(
      {
        title: "Read chapter 3",
        assigneeId: aliceMember.id,
        content: "Finished chapter 3?\n- [x] Yes",
      },
      { memberId: aliceMember.id },
    );

    const taskResponse = await alice.request("/");
    assert.equal(taskResponse.status, 200);
    const taskHtml = await taskResponse.text();
    assert.match(taskHtml, /data-page="task"/);
    assert.match(taskHtml, /Read chapter 3/);
    assert.match(taskHtml, /data-chat-unavailable="true"/);

    const playResponse = await alice.request("/play");
    assert.equal(playResponse.status, 200);
    const playHtml = await playResponse.text();
    assert.match(playHtml, /data-page="play"/);
    assert.match(playHtml, /Finished chapter 3\?/);

    const chatResponse = await alice.request("/chat");
    assert.equal(chatResponse.status, 200);
    const chatHtml = await chatResponse.text();
    assert.match(chatHtml, /data-page="chat"/);
    assert.match(chatHtml, /Chat with Assistant is temporarily unavailable/);

    const historyApi = await alice.request("/chat/messages", {
      headers: { Accept: "application/json" },
    });
    assert.equal(historyApi.status, 500);

    const sendApi = await alice.request("/chat", {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: formBody({ _csrf: csrf(chatHtml), message: "hello?" }),
    });
    assert.equal(sendApi.status, 500);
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
        assignee_id: String(bobMember.id),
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
    assert.equal(created.rrule, "FREQ=YEARLY;BYMONTH=11;BYDAY=TH;BYSETPOS=4;COUNT=3");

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
        assignee_id: String(bobMember.id),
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

    await planner.completeTask(singleDayTask.id, { memberId: aliceMember.id });
    const todayAfterSingleDay = await (await alice.request("/")).text();
    assert.match(todayAfterSingleDay, /Spirit Day jersey/);
    assert.doesNotMatch(todayAfterSingleDay, /data-item-streak/);

    const singleDayEditHtml = await (await alice.request(`/items/${singleDayTask.id}/edit`)).text();
    assert.match(singleDayEditHtml, /<option value="single-day" selected>That day only<\/option>/);
    assert.doesNotMatch(singleDayEditHtml, /data-recurrence-preview="/);
  });

  test("persists optional plain-text task notes across forms, Today, and MCP", async () => {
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
        assignee_id: String(bobMember.id),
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
        assignee_id: String(bobMember.id),
        starts_on: "2026-08-23",
        repeat: "once",
      }),
    });
    assert.equal(clearResponse.status, 303);
    assert.equal((await planner.getTask(created.id)).note, null);
    assert.doesNotMatch(await (await bob.request("/")).text(), /data-view-note/);

    const client = new Client({ name: "notes-mcp-test", version: "1.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL("/mcp", baseUrl));
    await client.connect(transport);
    try {
      const parseToolJson = (result: Awaited<ReturnType<typeof client.callTool>>) => {
        const block = result.content[0];
        assert.ok(block && block.type === "text");
        return JSON.parse(block.text);
      };
      const mcpCreated = parseToolJson(
        await client.callTool({
          name: "create_task",
          arguments: {
            title: "Bring blue folder",
            assigneeId: bobMember.id,
            note: "Permission slip is inside front pocket",
          },
        }),
      );
      assert.equal(mcpCreated.task.note, "Permission slip is inside front pocket");

      const mcpPreserved = parseToolJson(
        await client.callTool({
          name: "update_task",
          arguments: {
            id: mcpCreated.task.id,
            title: "Bring blue folder tomorrow",
          },
        }),
      );
      assert.equal(mcpPreserved.task.note, "Permission slip is inside front pocket");

      const mcpCleared = parseToolJson(
        await client.callTool({
          name: "update_task",
          arguments: {
            id: mcpCreated.task.id,
            note: null,
          },
        }),
      );
      assert.equal(mcpCleared.task.note, null);

      const mcpSticky = parseToolJson(
        await client.callTool({
          name: "create_task",
          arguments: {
            title: "Monthly haircut",
            assigneeId: bobMember.id,
            recurrence: { repeat: "monthly", monthlyMode: "monthday", monthday: 1 },
            sticky: true,
          },
        }),
      );
      assert.equal(mcpSticky.task.sticky, true);

      const mcpStickyPreserved = parseToolJson(
        await client.callTool({
          name: "update_task",
          arguments: {
            id: mcpSticky.task.id,
            title: "Monthly haircut + trim",
          },
        }),
      );
      assert.equal(mcpStickyPreserved.task.sticky, true);

      const mcpStickyOff = parseToolJson(
        await client.callTool({
          name: "update_task",
          arguments: {
            id: mcpSticky.task.id,
            sticky: false,
          },
        }),
      );
      assert.equal(mcpStickyOff.task.sticky, false);
    } finally {
      await client.close();
    }

    const stickyCreate = await alice.request("/items", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: formBody({
        _csrf: csrf(newHtml),
        title: "Change air filter",
        emoji: "🌬️",
        assignee_id: String(bobMember.id),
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

  test("serves configured OTM schemes, emoji agent badges, and INIT mutation views on pre-migrated databases", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "funishments-cutover-"));
    const dbFile = join(tempDir, "migrated.db");
    try {
      const migrationsOnlyDb = await SqlRite.open({
        path: dbFile,
        dir: ["migrations"],
        enableForeignKeyConstraints: true,
      });
      await migrationsOnlyDb.close();

      const reopenedDb = await SqlRite.open({
        path: dbFile,
        dir: ["migrations", "src"],
        enableForeignKeyConstraints: true,
        readers: 1,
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
        chatMediaDir,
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
        const first = await reopenedPlanner.createItem(aliceMember.id, {
          emoji: "1️⃣",
          title: "First task",
          note: null,
          assigneeId: aliceMember.id,
          startsOn: "2026-08-23",
          recurrence: once,
          sticky: true,
        });
        const second = await reopenedPlanner.createItem(aliceMember.id, {
          emoji: "2️⃣",
          title: "Second task",
          note: null,
          assigneeId: aliceMember.id,
          startsOn: "2026-08-23",
          recurrence: once,
          sticky: true,
        });
        assert.equal(first.id, 1);
        assert.equal(second.id, 2);
        await reopenedPlanner.deleteItem(aliceMember.id, second.id);

        const third = await reopenedPlanner.createItem(aliceMember.id, {
          emoji: "3️⃣",
          title: "Third task after delete",
          note: null,
          assigneeId: aliceMember.id,
          startsOn: "2026-08-23",
          recurrence: once,
          sticky: true,
        });
        assert.equal(third.id, 3);
      } finally {
        composed.sessionStore.stop();
        await close(customServer);
        await reopenedDb.close();
      }
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });
});
