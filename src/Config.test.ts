import assert from "node:assert/strict";
import { describe, test } from "node:test";
import Config, { DEFAULT_PLURNK_ROOTS, DEFAULT_PLURNK_SCOPES } from "./Config.ts";
import { InputError } from "./errors.ts";

const VALID = {
  NODE_ENV: "production",
  FUNISHMENTS_PORT: "3000",
  FUNISHMENTS_BASE_URL: "https://funishments.example.com",
  FUNISHMENTS_DB_PATH: "data/funishments.db",
  FUNISHMENTS_SESSION_SECRET: "0123456789abcdef0123456789abcdef",
  ROBLOX_OAUTH_CLIENT_ID: "client-id",
  ROBLOX_OAUTH_CLIENT_SECRET: "client-secret",
  FUNISHMENTS_ROSTER_SUBJECTS: "101, 202,101",
};

describe("Config", () => {
  test("parses production configuration with dry generic defaults", () => {
    const config = Config.from(VALID);

    assert.equal(config.nodeEnv, "production");
    assert.equal(config.port, 3000);
    assert.equal(config.baseUrl.href, "https://funishments.example.com/");
    assert.equal(config.timeZone, "UTC");
    assert.equal(config.scheme, "azure");
    assert.equal(config.roblox?.redirectUri, "https://funishments.example.com/redirect");
    assert.deepEqual([...config.rosterSubjects], ["101", "202"]);
    assert.equal(config.agent.subject, "agent:assistant");
    assert.equal(config.agent.username, "assistant");
    assert.equal(config.agent.displayName, "Assistant");
    assert.equal(config.agent.avatarUrl, "/agent.svg");
    assert.equal(config.agent.emoji, null);
    assert.equal(config.agent.sendIcon, "↑");
    assert.equal(config.plurnk.persona, null);
    assert.deepEqual(config.plurnk.scopes, DEFAULT_PLURNK_SCOPES);
    assert.equal(config.plurnk.roots, DEFAULT_PLURNK_ROOTS);
    assert.equal(config.rewards.unit, "points");
  });

  test("accepts custom agent, scheme, timeZone, Plurnk, and reward configuration", () => {
    const config = Config.from({
      ...VALID,
      FUNISHMENTS_TIME_ZONE: "America/New_York",
      FUNISHMENTS_SCHEME: "Amber",
      FUNISHMENTS_AGENT_USERNAME: "coach",
      FUNISHMENTS_AGENT_NAME: "Coach",
      FUNISHMENTS_AGENT_AVATAR_URL: "/custom-coach.svg",
      FUNISHMENTS_AGENT_EMOJI: "🤖",
      FUNISHMENTS_AGENT_SEND_ICON: ">",
      FUNISHMENTS_PLURNK_PERSONA: "coach",
      FUNISHMENTS_PLURNK_SCOPES: "entries:write, files:read, mcp:funishments, schedule:write",
      FUNISHMENTS_PLURNK_ROOTS: "plurnk, project",
      FUNISHMENTS_REWARD_UNIT: "credits",
    });

    assert.equal(config.timeZone, "America/New_York");
    assert.equal(config.scheme, "amber");
    assert.equal(config.agent.subject, "agent:coach");
    assert.equal(config.agent.displayName, "Coach");
    assert.equal(config.agent.avatarUrl, "/custom-coach.svg");
    assert.equal(config.agent.emoji, "🤖");
    assert.equal(config.agent.sendIcon, ">");
    assert.equal(config.plurnk.session, "coach");
    assert.equal(config.plurnk.persona, "coach");
    assert.deepEqual(config.plurnk.scopes, [
      "entries:write",
      "files:read",
      "mcp:funishments",
      "schedule:write",
    ]);
    assert.equal(config.plurnk.roots, "project,plurnk");
    assert.equal(config.rewards.unit, "credits");
  });

  test("derives agent username, display name, and session defaults from FUNISHMENTS_PLURNK_PERSONA when omitted", () => {
    const derived = Config.from({
      ...VALID,
      FUNISHMENTS_PLURNK_PERSONA: "study-coach",
    });

    assert.equal(derived.plurnk.persona, "study-coach");
    assert.equal(derived.agent.username, "study-coach");
    assert.equal(derived.agent.subject, "agent:study-coach");
    assert.equal(derived.agent.displayName, "Study Coach");
    assert.equal(derived.plurnk.session, "study-coach");

    const overridden = Config.from({
      ...VALID,
      FUNISHMENTS_PLURNK_PERSONA: "study-coach",
      FUNISHMENTS_AGENT_NAME: "Custom Tutor",
      FUNISHMENTS_PLURNK_SESSION: "2#tutor",
    });
    assert.equal(overridden.agent.username, "study-coach");
    assert.equal(overridden.agent.displayName, "Custom Tutor");
    assert.equal(overridden.plurnk.session, "2#tutor");
  });

  test("hydrates agent presentation from PersonaProfile while honoring explicit env overrides", () => {
    const base = Config.from({
      ...VALID,
      FUNISHMENTS_PLURNK_PERSONA: "study-coach",
    });
    const hydrated = base.withPersonaProfile({
      name: "study-coach",
      title: "Study Owl",
      description: "Family coach",
      metadata: {
        funishments: {
          emoji: "🦉",
          avatarUrl: "/personas/study-owl.svg",
          sendIcon: "➤",
        },
      },
    });
    assert.equal(hydrated.agent.displayName, "Study Owl");
    assert.equal(hydrated.agent.emoji, "🦉");
    assert.equal(hydrated.agent.avatarUrl, "/personas/study-owl.svg");
    assert.equal(hydrated.agent.sendIcon, "➤");

    const unsafeAvatar = base.withPersonaProfile({
      name: "study-coach",
      description: "Family coach",
      metadata: {
        funishments: {
          avatarUrl: "//evil.example.com/spoof.png",
        },
      },
    });
    assert.equal(unsafeAvatar.agent.avatarUrl, "/agent.svg");

    const envLocked = Config.from({
      ...VALID,
      FUNISHMENTS_PLURNK_PERSONA: "study-coach",
      FUNISHMENTS_AGENT_NAME: "Pinned Name",
      FUNISHMENTS_AGENT_EMOJI: "🧭",
      FUNISHMENTS_AGENT_AVATAR_URL: "/pinned.svg",
      FUNISHMENTS_AGENT_SEND_ICON: "→",
    }).withPersonaProfile({
      name: "study-coach",
      title: "Study Owl",
      description: "Family coach",
      metadata: {
        funishments: {
          emoji: "🦉",
          avatarUrl: "/personas/study-owl.svg",
          sendIcon: "➤",
        },
      },
    });
    assert.equal(envLocked.agent.displayName, "Pinned Name");
    assert.equal(envLocked.agent.emoji, "🧭");
    assert.equal(envLocked.agent.avatarUrl, "/pinned.svg");
    assert.equal(envLocked.agent.sendIcon, "→");
  });

  test("forbids test authentication in production", () => {
    assert.throws(() => Config.from({ ...VALID, FUNISHMENTS_TEST_AUTH: "1" }), InputError);
  });

  test("requires HTTPS and a bare origin in production", () => {
    assert.throws(
      () => Config.from({ ...VALID, FUNISHMENTS_BASE_URL: "http://funishments.example.com" }),
      InputError,
    );
    assert.throws(
      () => Config.from({ ...VALID, FUNISHMENTS_BASE_URL: "https://funishments.example.com/app" }),
      InputError,
    );
  });

  test("validates numeric roster subjects, IANA timezones, and session secret length", () => {
    assert.throws(
      () => Config.from({ ...VALID, FUNISHMENTS_ROSTER_SUBJECTS: "alice" }),
      InputError,
    );
    assert.throws(
      () => Config.from({ ...VALID, FUNISHMENTS_TIME_ZONE: "Mars/Olympus_Mons" }),
      InputError,
    );
    assert.throws(
      () => Config.from({ ...VALID, FUNISHMENTS_SESSION_SECRET: "too-short" }),
      InputError,
    );
    assert.throws(() => Config.from({ ...VALID, FUNISHMENTS_SCHEME: "chartreuse" }), InputError);
    assert.throws(
      () => Config.from({ ...VALID, FUNISHMENTS_AGENT_EMOJI: "x".repeat(33) }),
      InputError,
    );
    assert.throws(() => Config.from({ ...VALID, FUNISHMENTS_PLURNK_SCOPES: "acp" }), InputError);
    assert.throws(
      () => Config.from({ ...VALID, FUNISHMENTS_PLURNK_SCOPES: "exec:bogus" }),
      InputError,
    );
    assert.throws(
      () => Config.from({ ...VALID, FUNISHMENTS_PLURNK_ROOTS: "project,personal" }),
      InputError,
    );
    assert.throws(
      () => Config.from({ ...VALID, FUNISHMENTS_PLURNK_PERSONA: "../BadPersona" }),
      InputError,
    );
  });
});
