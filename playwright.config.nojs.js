import base from "./playwright.config.js";

export default {
  ...base,
  testDir: "test/nojs",
  reporter: [["list"], ["html", { open: "never", outputFolder: "playwright-report-nojs" }]],
  outputDir: "test-results-nojs",
  use: {
    ...base.use,
    javaScriptEnabled: false,
  },
};
