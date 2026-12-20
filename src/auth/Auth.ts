import { createHash } from "node:crypto";
import { type Response, Router } from "express";
import { ROBLOX_REDIRECT_PATH } from "../Config.ts";
import { AuthorizationError } from "../errors.ts";
import type Planner from "../planner/Planner.ts";
import { AGENT_ACCESS_PROFILE, verifyAgentAccessToken } from "./AgentAccessToken.ts";
import type IdentityProvider from "./IdentityProvider.ts";
import { destroySession, regenerateSession, saveSession } from "./sessionLifecycle.ts";

export type RenderPage = (
  response: Response,
  contentPath: string,
  properties?: Record<string, unknown>,
) => void;

export default class Auth {
  readonly router = Router();
  readonly #baseUrl: URL;
  readonly #cookieName: string;
  readonly #identityProvider: IdentityProvider | null;
  readonly #planner: Planner;
  readonly #renderPage: RenderPage;
  readonly #rosterSubjects: ReadonlySet<string>;
  readonly #sessionSecret: string;
  readonly #testAuth: boolean;
  readonly #usedAgentCapabilities = new Map<string, number>();

  constructor({
    baseUrl,
    cookieName,
    identityProvider,
    planner,
    renderPage,
    rosterSubjects,
    sessionSecret,
    testAuth,
  }: {
    baseUrl: URL;
    cookieName: string;
    identityProvider: IdentityProvider | null;
    planner: Planner;
    renderPage: RenderPage;
    rosterSubjects: ReadonlySet<string>;
    sessionSecret: string;
    testAuth: boolean;
  }) {
    this.#baseUrl = baseUrl;
    this.#cookieName = cookieName;
    this.#identityProvider = identityProvider;
    this.#planner = planner;
    this.#renderPage = renderPage;
    this.#rosterSubjects = rosterSubjects;
    this.#sessionSecret = sessionSecret;
    this.#testAuth = testAuth;
    this.#mount();
  }

  #mount(): void {
    this.router.get("/__agent_access", async (request, response) => {
      const token = typeof request.query.token === "string" ? request.query.token : "";
      const { expiresAt } = verifyAgentAccessToken({ secret: this.#sessionSecret, token });
      const capabilityId = createHash("sha256").update(token).digest("base64url");
      const now = Date.now();
      for (const [usedId, usedUntil] of this.#usedAgentCapabilities) {
        if (usedUntil <= now) this.#usedAgentCapabilities.delete(usedId);
      }
      if (this.#usedAgentCapabilities.has(capabilityId)) {
        throw new AuthorizationError("The agent access capability is invalid or expired.");
      }
      this.#usedAgentCapabilities.set(capabilityId, expiresAt);

      const member = await this.#planner.enrollMember(AGENT_ACCESS_PROFILE);
      await regenerateSession(request);
      request.session.memberId = member.id;
      await saveSession(request);
      response.set("Cache-Control", "no-store");
      response.redirect(303, "/");
    });

    this.router.get("/signin", (request, response) => {
      if (request.session.memberId) return response.redirect(303, "/");
      this.#renderPage(response, "auth/signin", { title: "Sign in" });
    });

    this.router.get("/auth/roblox", async (request, response) => {
      if (!this.#identityProvider) throw new Error("Roblox identity provider is unavailable.");
      const authorization = await this.#identityProvider.begin();
      request.session.oauthTransaction = authorization.transaction;
      await saveSession(request);
      response.redirect(302, authorization.url.href);
    });

    this.router.get(ROBLOX_REDIRECT_PATH, async (request, response) => {
      if (!this.#identityProvider) throw new Error("Roblox identity provider is unavailable.");
      const transaction = request.session.oauthTransaction;
      if (!transaction) throw new AuthorizationError("The Roblox sign-in transaction expired.");

      const callbackUrl = new URL(request.originalUrl, this.#baseUrl);
      const profile = await this.#identityProvider.finish(callbackUrl, transaction);
      if (!this.#rosterSubjects.has(profile.subject)) {
        await destroySession(request);
        throw new AuthorizationError("This Roblox account is not on the authorized roster.");
      }

      const member = await this.#planner.enrollMember(profile);
      await regenerateSession(request);
      request.session.memberId = member.id;
      await saveSession(request);
      response.redirect(303, "/");
    });

    this.router.post("/signout", async (request, response) => {
      await destroySession(request);
      response.clearCookie(this.#cookieName, {
        path: "/",
        httpOnly: true,
        sameSite: "lax",
        secure: this.#baseUrl.protocol === "https:",
      });
      response.redirect(303, "/signin");
    });

    if (this.#testAuth) {
      this.router.get("/__test__/signin/:subject", async (request, response) => {
        const { subject } = request.params;
        if (!this.#rosterSubjects.has(subject)) throw new AuthorizationError();
        const member = await this.#planner.enrollMember({
          subject,
          username: `member_${subject}`,
          displayName: `Member ${subject}`,
          avatarUrl: null,
        });
        await regenerateSession(request);
        request.session.memberId = member.id;
        await saveSession(request);
        response.redirect(303, "/");
      });
    }
  }
}
