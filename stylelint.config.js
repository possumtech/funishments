import otm from "on_the_money/stylelint-config";

export default {
  extends: ["stylelint-config-standard"],
  ignoreFiles: ["node_modules/**", "dist/**"],
  ...otm,
};
