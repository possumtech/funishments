import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { AuthorizationError } from "../errors.ts";
import type { IdentityProfile } from "../planner/Planner.ts";

const TOKEN_TTL_MS = 120_000;
const INVALID_CAPABILITY = "The agent access capability is invalid or expired.";

export const AGENT_ACCESS_PROFILE: Readonly<IdentityProfile> = Object.freeze({
  subject: "agent:inspector",
  username: "agent_inspector",
  displayName: "Agent Inspector",
  avatarUrl: null,
});

interface Claims {
  expiresAt: number;
  nonce: string;
}

function signature(secret: string, payload: string): Buffer {
  return createHmac("sha256", secret).update(payload).digest();
}

function invalidCapability(): AuthorizationError {
  return new AuthorizationError(INVALID_CAPABILITY);
}

export function issueAgentAccessToken({
  secret,
  now = Date.now(),
  nonce = randomBytes(18).toString("base64url"),
}: {
  secret: string;
  now?: number;
  nonce?: string;
}): string {
  const claims: Claims = { expiresAt: now + TOKEN_TTL_MS, nonce };
  const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
  return `${payload}.${signature(secret, payload).toString("base64url")}`;
}

export function verifyAgentAccessToken({
  secret,
  token,
  now = Date.now(),
}: {
  secret: string;
  token: string;
  now?: number;
}): { expiresAt: number } {
  const [payload, suppliedSignature, extra] = token.split(".");
  if (!payload || !suppliedSignature || extra || token.length > 1_024) throw invalidCapability();

  const expectedSignature = signature(secret, payload);
  const actualSignature = Buffer.from(suppliedSignature, "base64url");
  if (
    actualSignature.length !== expectedSignature.length ||
    !timingSafeEqual(actualSignature, expectedSignature)
  ) {
    throw invalidCapability();
  }

  let claims: unknown;
  try {
    claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch {
    throw invalidCapability();
  }
  const { expiresAt, nonce } = (claims ?? {}) as Record<string, unknown>;
  if (
    !claims ||
    typeof claims !== "object" ||
    typeof expiresAt !== "number" ||
    !Number.isSafeInteger(expiresAt) ||
    typeof nonce !== "string" ||
    nonce.length < 16 ||
    expiresAt <= now ||
    expiresAt > now + TOKEN_TTL_MS
  ) {
    throw invalidCapability();
  }

  return { expiresAt };
}
