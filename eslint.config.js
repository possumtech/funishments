import nounsanitized from "eslint-plugin-no-unsanitized";
import otm from "on_the_money/eslint-config";

export default [
  {
    ignores: [
      "dist/**",
      "data/**",
      "node_modules/**",
      "playwright-report*/**",
      "test-results*/**",
      "**/*.d.ts",
      "**/*.ts",
    ],
  },
  ...otm,
  nounsanitized.configs.recommended,
];
