import { defineConfig, devices } from "@playwright/test";

const applicationEnvironment = {
  FUNISHMENTS_PORT: "3004",
  FUNISHMENTS_BASE_URL: "http://127.0.0.1:3004",
  FUNISHMENTS_DB_PATH: ":memory:",
  FUNISHMENTS_SESSION_SECRET: "browser-test-session-secret-that-is-long-enough",
  FUNISHMENTS_TEST_AUTH: "1",
  FUNISHMENTS_ROSTER_SUBJECTS: "1001,1002,1003",
};

export default defineConfig({
  testDir: "test/browser",
  testMatch: /.*\.spec\.js$/,
  fullyParallel: false,
  forbidOnly: Boolean(process.env.CI),
  retries: 0,
  workers: 1,
  reporter: [["list"], ["html", { open: "never", outputFolder: "playwright-report" }]],
  outputDir: "test-results",
  use: {
    baseURL: "http://127.0.0.1:3004",
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    video: "off",
  },
  webServer: {
    command: "npm run start:test",
    env: applicationEnvironment,
    url: "http://127.0.0.1:3004/healthz",
    reuseExistingServer: false,
    timeout: 120_000,
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
});
