import { resolve } from "node:path";
import {
  isRecord,
  normalizeSessionCapabilityScope,
  type PersonaProfile,
} from "@plurnk/plurnk-contracts";
import { InputError } from "./errors.ts";
import { validateEmoji } from "./items/Emoji.ts";

export const ROBLOX_REDIRECT_PATH = "/redirect";

export const DEFAULT_PLURNK_SCOPES: readonly string[] = Object.freeze([
  "entries:write",
  "files:read",
  "mcp",
  "net:read",
  "schedule:write",
]);

export const DEFAULT_PLURNK_ROOTS = "project";

const PLURNK_ROOT_ORDER = ["project", "plurnk", "global", "system"] as const;
const PLURNK_ROOT_SET: ReadonlySet<string> = new Set(PLURNK_ROOT_ORDER);
const PLURNK_PERSONA_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/u;

export const OTM_SCHEMES = [
  "amber",
  "azure",
  "catppuccin",
  "cyan",
  "everforest",
  "flexoki",
  "green",
  "gruvbox",
  "kanagawa",
  "nord",
  "pink",
  "purple",
  "red",
  "rose-pine",
  "tokyo-night",
  "zinc",
] as const;

export type OtmScheme = (typeof OTM_SCHEMES)[number];

const OTM_SCHEME_SET: ReadonlySet<string> = new Set(OTM_SCHEMES);

export interface RobloxConfiguration {
  readonly clientId: string;
  readonly clientSecret: string;
  readonly redirectUri: string;
}

export interface AgentConfiguration {
  readonly subject: string;
  readonly username: string;
  readonly displayName: string;
  readonly avatarUrl: string;
  readonly emoji: string | null;
  readonly sendIcon: string;
}

export interface PlurnkConfiguration {
  readonly url: string;
  readonly cwd: string;
  readonly session: string;
  readonly workspace: string | null;
  readonly token: string | null;
  readonly persona: string | null;
  readonly scopes: readonly string[];
  readonly roots: string;
  readonly configured: boolean;
}

export interface MediaConfiguration {
  readonly skillsDir: string | null;
}

export interface RewardConfiguration {
  readonly unit: string;
}

export interface LegalConfiguration {
  readonly operatorName: string;
  readonly contactEmail: string;
}

const AGENT_USERNAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/u;

function required(environment: Record<string, string | undefined>, key: string): string {
  const value = environment[key]?.trim();
  if (!value) throw new InputError(`${key} is required.`);
  return value;
}

function optional(environment: Record<string, string | undefined>, key: string): string | null {
  const value = environment[key]?.trim();
  return value ? value : null;
}

function parsePort(value: string | undefined): number {
  const port = Number(value);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) {
    throw new InputError("FUNISHMENTS_PORT must be an integer between 1 and 65535.");
  }
  return port;
}

function parseBaseUrl(value: string, production: boolean): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch (error) {
    throw new InputError("FUNISHMENTS_BASE_URL must be an absolute URL.", {
      cause: error,
    });
  }
  if (production && url.protocol !== "https:") {
    throw new InputError("FUNISHMENTS_BASE_URL must use HTTPS in production.");
  }
  if (!production && url.protocol !== "http:" && url.protocol !== "https:") {
    throw new InputError("FUNISHMENTS_BASE_URL must use HTTP or HTTPS.");
  }
  if (url.username || url.password || url.search || url.hash || url.pathname !== "/") {
    throw new InputError("FUNISHMENTS_BASE_URL must contain only scheme and authority.");
  }
  return url;
}

function parseTimeZone(raw: string | null): string {
  const timeZone = raw ?? "UTC";
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
  } catch (error) {
    throw new InputError("FUNISHMENTS_TIME_ZONE must be a valid IANA time zone.", {
      cause: error,
    });
  }
  return timeZone;
}

function parseSubjects(value: string): ReadonlySet<string> {
  const subjects = [
    ...new Set(
      value
        .split(",")
        .map((subject) => subject.trim())
        .filter(Boolean),
    ),
  ];
  if (subjects.length === 0 || subjects.some((subject) => !/^\d+$/.test(subject))) {
    throw new InputError(
      "FUNISHMENTS_ROSTER_SUBJECTS must list one or more comma-separated Roblox user IDs.",
    );
  }
  return new Set(subjects);
}

function parseScheme(raw: string | null): OtmScheme {
  if (raw === null) return "azure";
  const normalized = raw.toLowerCase();
  if (!OTM_SCHEME_SET.has(normalized)) {
    throw new InputError(`FUNISHMENTS_SCHEME must be one of: ${OTM_SCHEMES.join(", ")}.`);
  }
  return normalized as OtmScheme;
}

function parsePlurnkPersona(raw: string | null): string | null {
  if (raw === null) return null;
  if (!PLURNK_PERSONA_PATTERN.test(raw)) {
    throw new InputError(
      "FUNISHMENTS_PLURNK_PERSONA must be 1-64 lowercase alphanumeric, '.', '_', or '-' characters.",
    );
  }
  return raw;
}

function parsePlurnkScopes(raw: string | null): readonly string[] {
  if (raw === null) return DEFAULT_PLURNK_SCOPES;
  if (raw.toLowerCase() === "none") return Object.freeze([]);
  const tokens = raw
    .split(/[\s,]+/u)
    .map((token) => token.trim())
    .filter(Boolean);
  if (tokens.length === 0) return DEFAULT_PLURNK_SCOPES;
  const normalized = normalizeSessionCapabilityScope(tokens);
  if (!normalized.ok) {
    throw new InputError(
      `FUNISHMENTS_PLURNK_SCOPES contains invalid capability scope(s): ${normalized.malformedScopes.join(", ")}.`,
    );
  }
  if (normalized.scope === null) {
    throw new InputError(
      "FUNISHMENTS_PLURNK_SCOPES must attenuate the coaching session and cannot grant unattenuated 'acp' authority.",
    );
  }
  return Object.freeze([...normalized.scope]);
}

function parsePlurnkRoots(raw: string | null): string {
  if (raw === null) return DEFAULT_PLURNK_ROOTS;
  if (raw.toLowerCase() === "none") return "none";
  const parts = raw
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.length === 0) return DEFAULT_PLURNK_ROOTS;
  const unknown = parts.filter((part) => !PLURNK_ROOT_SET.has(part));
  if (unknown.length > 0) {
    throw new InputError(
      `FUNISHMENTS_PLURNK_ROOTS must be 'none' or a comma-separated subset of: ${PLURNK_ROOT_ORDER.join(", ")}.`,
    );
  }
  const selected = new Set(parts);
  return PLURNK_ROOT_ORDER.filter((root) => selected.has(root)).join(",");
}

function formatPersonaDisplayName(persona: string): string {
  const words = persona
    .split(/[-_.]+/u)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1));
  return words.join(" ") || "Assistant";
}

interface AgentEnvironmentOverrides {
  readonly displayName: boolean;
  readonly avatarUrl: boolean;
  readonly emoji: boolean;
  readonly sendIcon: boolean;
}

function isSafeAgentAvatarUrl(raw: string): boolean {
  if (raw.startsWith("/") && !raw.startsWith("//")) return true;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function parseAgent(
  environment: Record<string, string | undefined>,
  plurnkPersona: string | null,
): { readonly agent: AgentConfiguration; readonly overrides: AgentEnvironmentOverrides } {
  const username = (
    optional(environment, "FUNISHMENTS_AGENT_USERNAME") ??
    plurnkPersona ??
    "assistant"
  ).toLowerCase();
  if (!AGENT_USERNAME_PATTERN.test(username)) {
    throw new InputError(
      "FUNISHMENTS_AGENT_USERNAME must be 1-64 lowercase alphanumeric, '.', '_', or '-' characters.",
    );
  }
  const explicitName = optional(environment, "FUNISHMENTS_AGENT_NAME");
  const displayName =
    explicitName ??
    (plurnkPersona !== null ? formatPersonaDisplayName(plurnkPersona) : "Assistant");
  if (displayName.length > 128) {
    throw new InputError("FUNISHMENTS_AGENT_NAME must be 128 characters or fewer.");
  }
  const explicitAvatarUrl = optional(environment, "FUNISHMENTS_AGENT_AVATAR_URL");
  const avatarUrl = explicitAvatarUrl ?? "/agent.svg";
  const rawEmoji = optional(environment, "FUNISHMENTS_AGENT_EMOJI");
  const emoji = rawEmoji === null ? null : validateEmoji(rawEmoji);
  const explicitSendIcon = optional(environment, "FUNISHMENTS_AGENT_SEND_ICON");
  const sendIcon = explicitSendIcon ?? "↑";
  if (sendIcon.length > 16) {
    throw new InputError("FUNISHMENTS_AGENT_SEND_ICON must be 16 characters or fewer.");
  }
  return {
    agent: Object.freeze({
      subject: `agent:${username}`,
      username,
      displayName,
      avatarUrl,
      emoji,
      sendIcon,
    }),
    overrides: Object.freeze({
      displayName: explicitName !== null,
      avatarUrl: explicitAvatarUrl !== null,
      emoji: rawEmoji !== null,
      sendIcon: explicitSendIcon !== null,
    }),
  };
}

export default class Config {
  readonly nodeEnv: "development" | "production" | "test";
  readonly port: number;
  readonly baseUrl: URL;
  readonly dbPath: string;
  readonly sessionSecret: string;
  readonly timeZone: string;
  readonly scheme: OtmScheme;
  readonly rosterSubjects: ReadonlySet<string>;
  readonly roblox: RobloxConfiguration | null;
  readonly agent: AgentConfiguration;
  readonly plurnk: PlurnkConfiguration;
  readonly media: MediaConfiguration;
  readonly rewards: RewardConfiguration;
  readonly legal: LegalConfiguration;
  readonly testAuth: boolean;
  readonly #agentOverrides: AgentEnvironmentOverrides;

  private constructor(properties: {
    nodeEnv: "development" | "production" | "test";
    port: number;
    baseUrl: URL;
    dbPath: string;
    sessionSecret: string;
    timeZone: string;
    scheme: OtmScheme;
    rosterSubjects: ReadonlySet<string>;
    roblox: RobloxConfiguration | null;
    agent: AgentConfiguration;
    agentOverrides: AgentEnvironmentOverrides;
    plurnk: PlurnkConfiguration;
    media: MediaConfiguration;
    rewards: RewardConfiguration;
    legal: LegalConfiguration;
    testAuth: boolean;
  }) {
    this.nodeEnv = properties.nodeEnv;
    this.port = properties.port;
    this.baseUrl = properties.baseUrl;
    this.dbPath = properties.dbPath;
    this.sessionSecret = properties.sessionSecret;
    this.timeZone = properties.timeZone;
    this.scheme = properties.scheme;
    this.rosterSubjects = properties.rosterSubjects;
    this.roblox = properties.roblox;
    this.agent = properties.agent;
    this.#agentOverrides = properties.agentOverrides;
    this.plurnk = properties.plurnk;
    this.media = properties.media;
    this.rewards = properties.rewards;
    this.legal = properties.legal;
    this.testAuth = properties.testAuth;
  }

  withPersonaProfile(profile: PersonaProfile): Config {
    const meta = isRecord(profile.metadata) ? profile.metadata : null;
    const ns = meta && isRecord(meta.funishments) ? meta.funishments : null;

    let displayName = this.agent.displayName;
    if (!this.#agentOverrides.displayName && typeof profile.title === "string") {
      const trimmedTitle = profile.title.trim();
      if (trimmedTitle.length > 0 && trimmedTitle.length <= 128) {
        displayName = trimmedTitle;
      }
    }

    let emoji = this.agent.emoji;
    const rawEmoji = ns?.emoji ?? meta?.emoji;
    if (!this.#agentOverrides.emoji && typeof rawEmoji === "string" && rawEmoji.trim().length > 0) {
      emoji = validateEmoji(rawEmoji);
    }

    let avatarUrl = this.agent.avatarUrl;
    const rawAvatar = ns?.avatarUrl ?? ns?.avatar ?? meta?.avatarUrl ?? meta?.avatar;
    if (
      !this.#agentOverrides.avatarUrl &&
      typeof rawAvatar === "string" &&
      isSafeAgentAvatarUrl(rawAvatar.trim())
    ) {
      avatarUrl = rawAvatar.trim();
    }

    let sendIcon = this.agent.sendIcon;
    const rawSendIcon = ns?.sendIcon ?? meta?.sendIcon;
    if (!this.#agentOverrides.sendIcon && typeof rawSendIcon === "string") {
      const trimmedIcon = rawSendIcon.trim();
      if (trimmedIcon.length > 0 && trimmedIcon.length <= 16) {
        sendIcon = trimmedIcon;
      }
    }

    if (
      displayName === this.agent.displayName &&
      emoji === this.agent.emoji &&
      avatarUrl === this.agent.avatarUrl &&
      sendIcon === this.agent.sendIcon
    ) {
      return this;
    }

    return new Config({
      nodeEnv: this.nodeEnv,
      port: this.port,
      baseUrl: this.baseUrl,
      dbPath: this.dbPath,
      sessionSecret: this.sessionSecret,
      timeZone: this.timeZone,
      scheme: this.scheme,
      rosterSubjects: this.rosterSubjects,
      roblox: this.roblox,
      agent: Object.freeze({
        ...this.agent,
        displayName,
        emoji,
        avatarUrl,
        sendIcon,
      }),
      agentOverrides: this.#agentOverrides,
      plurnk: this.plurnk,
      media: this.media,
      rewards: this.rewards,
      legal: this.legal,
      testAuth: this.testAuth,
    });
  }

  static from(environment: Record<string, string | undefined>): Config {
    const rawNodeEnv = environment.NODE_ENV || "development";
    if (rawNodeEnv !== "development" && rawNodeEnv !== "production" && rawNodeEnv !== "test") {
      throw new InputError("NODE_ENV must be development, production, or test.");
    }
    const production = rawNodeEnv === "production";
    const testAuth = environment.FUNISHMENTS_TEST_AUTH === "1";
    if (production && testAuth) {
      throw new InputError("Built-in test authentication is forbidden in production.");
    }

    const baseUrl = parseBaseUrl(required(environment, "FUNISHMENTS_BASE_URL"), production);
    const sessionSecret = required(environment, "FUNISHMENTS_SESSION_SECRET");
    if (sessionSecret.length < 32) {
      throw new InputError("FUNISHMENTS_SESSION_SECRET must contain at least 32 characters.");
    }

    let roblox: RobloxConfiguration | null = null;
    if (!testAuth) {
      roblox = {
        clientId: required(environment, "ROBLOX_OAUTH_CLIENT_ID"),
        clientSecret: required(environment, "ROBLOX_OAUTH_CLIENT_SECRET"),
        redirectUri: new URL(ROBLOX_REDIRECT_PATH, baseUrl).href,
      };
    }

    const plurnkPersona = parsePlurnkPersona(optional(environment, "FUNISHMENTS_PLURNK_PERSONA"));
    const { agent, overrides: agentOverrides } = parseAgent(environment, plurnkPersona);
    const rawPlurnkUrl = optional(environment, "FUNISHMENTS_PLURNK_URL");
    const plurnkUrl = rawPlurnkUrl ?? "http://127.0.0.1:1066";
    try {
      new URL(plurnkUrl);
    } catch (error) {
      throw new InputError("FUNISHMENTS_PLURNK_URL must be an absolute URL.", { cause: error });
    }
    const plurnkCwd = resolve(optional(environment, "FUNISHMENTS_PLURNK_CWD") ?? "agent");
    const plurnkSession = optional(environment, "FUNISHMENTS_PLURNK_SESSION") ?? agent.username;
    const plurnkWorkspace = optional(environment, "FUNISHMENTS_PLURNK_WORKSPACE");
    const plurnkToken = optional(environment, "FUNISHMENTS_PLURNK_TOKEN");
    const plurnkScopes = parsePlurnkScopes(optional(environment, "FUNISHMENTS_PLURNK_SCOPES"));
    const plurnkRoots = parsePlurnkRoots(optional(environment, "FUNISHMENTS_PLURNK_ROOTS"));
    const rawSkillsDir = optional(environment, "FUNISHMENTS_SKILLS_DIR");
    const skillsDir = rawSkillsDir ? resolve(rawSkillsDir) : null;

    const rewardUnit = optional(environment, "FUNISHMENTS_REWARD_UNIT") ?? "points";
    if (rewardUnit.length > 32) {
      throw new InputError("FUNISHMENTS_REWARD_UNIT must be 32 characters or fewer.");
    }

    const operatorName =
      optional(environment, "FUNISHMENTS_OPERATOR_NAME") ?? "PossumTech Laboratories, LLC";
    const contactEmail = optional(environment, "FUNISHMENTS_CONTACT_EMAIL") ?? "possumtech@pm.me";

    return new Config({
      nodeEnv: rawNodeEnv,
      port: parsePort(environment.FUNISHMENTS_PORT),
      baseUrl,
      dbPath: required(environment, "FUNISHMENTS_DB_PATH"),
      sessionSecret,
      timeZone: parseTimeZone(optional(environment, "FUNISHMENTS_TIME_ZONE")),
      scheme: parseScheme(optional(environment, "FUNISHMENTS_SCHEME")),
      rosterSubjects: parseSubjects(required(environment, "FUNISHMENTS_ROSTER_SUBJECTS")),
      roblox,
      agent,
      agentOverrides,
      plurnk: Object.freeze({
        url: plurnkUrl,
        cwd: plurnkCwd,
        session: plurnkSession,
        workspace: plurnkWorkspace,
        token: plurnkToken,
        persona: plurnkPersona,
        scopes: plurnkScopes,
        roots: plurnkRoots,
        configured: rawPlurnkUrl !== null,
      }),
      media: Object.freeze({
        skillsDir,
      }),
      rewards: Object.freeze({
        unit: rewardUnit,
      }),
      legal: Object.freeze({
        operatorName,
        contactEmail,
      }),
      testAuth,
    });
  }
}
