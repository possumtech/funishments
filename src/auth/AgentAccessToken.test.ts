import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { AuthorizationError } from "../errors.ts";
import { issueAgentAccessToken, verifyAgentAccessToken } from "./AgentAccessToken.ts";

const SECRET = "an-agent-access-signing-secret-that-is-long-enough";
const NOW = 1_787_530_000_000;

describe("AgentAccessToken", () => {
  test("round-trips a short-lived capability", () => {
    const token = issueAgentAccessToken({
      secret: SECRET,
      now: NOW,
      nonce: "deterministic-test-nonce",
    });

    assert.deepEqual(verifyAgentAccessToken({ secret: SECRET, token, now: NOW + 1_000 }), {
      expiresAt: NOW + 120_000,
    });
  });

  test("rejects tampered and expired capabilities without distinguishing them", () => {
    const token = issueAgentAccessToken({
      secret: SECRET,
      now: NOW,
      nonce: "deterministic-test-nonce",
    });
    const expected = {
      name: AuthorizationError.name,
      message: "The agent access capability is invalid or expired.",
    };

    assert.throws(
      () => verifyAgentAccessToken({ secret: SECRET, token: `${token}x`, now: NOW + 1_000 }),
      expected,
    );
    assert.throws(
      () => verifyAgentAccessToken({ secret: SECRET, token, now: NOW + 120_000 }),
      expected,
    );
  });
});
