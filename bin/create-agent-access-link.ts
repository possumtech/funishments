import { parseArgs } from "node:util";
import { issueAgentAccessToken } from "../src/auth/AgentAccessToken.ts";
import { InputError } from "../src/errors.ts";

const { values } = parseArgs({
  allowPositionals: false,
  strict: true,
  options: {
    "base-url": { type: "string" },
  },
});

const sessionSecret = process.env.FUNISHMENTS_SESSION_SECRET?.trim();
if (!sessionSecret || sessionSecret.length < 32) {
  throw new InputError("FUNISHMENTS_SESSION_SECRET must contain at least 32 characters.");
}

let baseUrl: URL;
try {
  baseUrl = new URL(values["base-url"] ?? "");
} catch (error) {
  throw new InputError("--base-url must be an absolute HTTPS origin.", { cause: error });
}
if (
  baseUrl.protocol !== "https:" ||
  baseUrl.username ||
  baseUrl.password ||
  baseUrl.pathname !== "/" ||
  baseUrl.search ||
  baseUrl.hash
) {
  throw new InputError("--base-url must be an absolute HTTPS origin.");
}

const url = new URL("/__agent_access", baseUrl);
url.searchParams.set("token", issueAgentAccessToken({ secret: sessionSecret }));
process.stdout.write(`${url.href}\n`);
