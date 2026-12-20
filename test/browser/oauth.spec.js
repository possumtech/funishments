import { createServer } from "node:http";
import { expect, test } from "@playwright/test";
import SqlRite from "@possumtech/sqlrite";
import Config from "../../src/Config.ts";
import createApp from "../../src/createApp.ts";
import Planner from "../../src/planner/Planner.ts";
import { loadAssets } from "../../src/web/assets.ts";

const SESSION_SECRET = "oauth-browser-test-session-secret-that-is-long-enough";

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") return reject(new Error("Missing server port."));
      resolve(`http://127.0.0.1:${address.port}`);
    });
  });
}

function close(server) {
  return new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}

let applicationServer;
let applicationUrl;
let database;
let oauthServer;
let oauthUrl;
let sessionStore;

test.beforeAll(async () => {
  oauthServer = createServer((_request, response) => {
    response.setHeader("Content-Type", "text/plain; charset=utf-8");
    response.end("Roblox authorization boundary reached.");
  });
  oauthUrl = await listen(oauthServer);

  database = await SqlRite.open({
    path: ":memory:",
    dir: ["migrations", "src"],
    enableForeignKeyConstraints: true,
  });
  const planner = new Planner({ db: database });
  const config = Config.from({
    NODE_ENV: "test",
    FUNISHMENTS_PORT: "3004",
    FUNISHMENTS_BASE_URL: "http://127.0.0.1:3004",
    FUNISHMENTS_DB_PATH: ":memory:",
    FUNISHMENTS_SESSION_SECRET: SESSION_SECRET,
    ROBLOX_OAUTH_CLIENT_ID: "client-id",
    ROBLOX_OAUTH_CLIENT_SECRET: "client-secret",
    FUNISHMENTS_ROSTER_SUBJECTS: "1001",
  });
  const identityProvider = {
    async begin() {
      return {
        url: new URL("/authorize", oauthUrl),
        transaction: {
          state: "state-value",
          nonce: "nonce-value",
          codeVerifier: "verifier-value",
        },
      };
    },
    async finish() {
      throw new Error("The callback is outside this navigation test.");
    },
  };
  const composed = createApp({
    asset: await loadAssets(),
    config,
    db: database,
    identityProvider,
    planner,
  });
  sessionStore = composed.sessionStore;
  applicationServer = createServer(composed.app);
  applicationUrl = await listen(applicationServer);
});

test.afterAll(async () => {
  sessionStore.stop();
  await close(applicationServer);
  await close(oauthServer);
  await database.close();
});

test("OAuth begins as cross-origin navigation under strict CSP with and without JavaScript", async ({
  browser,
}) => {
  for (const javaScriptEnabled of [true, false]) {
    const context = await browser.newContext({ javaScriptEnabled });
    const page = await context.newPage();
    const cspViolations = [];
    page.on("console", (message) => {
      if (/content security policy|form-action/i.test(message.text())) {
        cspViolations.push(message.text());
      }
    });

    const signIn = await page.goto(`${applicationUrl}/signin`);
    expect(signIn?.headers()["content-security-policy"]).toContain("form-action 'self'");
    const control = page.locator("[data-roblox-signin]");
    await expect(control).toHaveText("Continue with Roblox");
    expect(await control.evaluate((element) => element.tagName)).toBe("A");
    await expect(page.getByRole("link", { name: "Terms of Service" })).toHaveAttribute(
      "href",
      "/legal/index.html#terms",
    );
    await expect(page.getByRole("link", { name: "Privacy Policy" })).toHaveAttribute(
      "href",
      "/legal/index.html#privacy",
    );

    await control.click();

    await expect(page).toHaveURL(`${oauthUrl}/authorize`);
    expect(cspViolations).toEqual([]);
    await context.close();
  }
});
