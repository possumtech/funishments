import * as oidc from "openid-client";
import { AuthenticationError } from "../errors.ts";
import type { IdentityProfile } from "../planner/Planner.ts";
import type IdentityProvider from "./IdentityProvider.ts";
import type { AuthorizationRequest, OAuthTransaction } from "./IdentityProvider.ts";

const ROBLOX_ISSUER = new URL("https://apis.roblox.com/oauth/");

function requiredClaim(userInfo: Record<string, unknown>, claim: string): string {
  const value = userInfo[claim];
  if (typeof value !== "string" || !value.trim()) {
    const label = claim === "sub" ? "subject (sub)" : claim.replaceAll("_", " ");
    throw new AuthenticationError(`Roblox userinfo is missing the ${label} claim.`);
  }
  return value.trim();
}

export function profileFromUserInfo(userInfo: Record<string, unknown>): IdentityProfile {
  const subject = requiredClaim(userInfo, "sub");
  const username = requiredClaim(userInfo, "preferred_username");
  const displayClaim = userInfo.nickname ?? userInfo.name ?? username;
  if (typeof displayClaim !== "string" || !displayClaim.trim()) {
    throw new AuthenticationError("Roblox userinfo is missing a display name.");
  }

  let avatarUrl: string | null = null;
  if (userInfo.picture !== null && userInfo.picture !== undefined) {
    if (typeof userInfo.picture !== "string") {
      throw new AuthenticationError("Roblox userinfo returned an invalid avatar URL.");
    }
    try {
      const picture = new URL(userInfo.picture);
      if (picture.protocol !== "https:") throw new Error("avatar URL is not HTTPS");
      avatarUrl = picture.href;
    } catch (error) {
      throw new AuthenticationError("Roblox userinfo returned an invalid avatar URL.", {
        cause: error,
      });
    }
  }

  return {
    subject,
    username,
    displayName: displayClaim.trim(),
    avatarUrl,
  };
}

export default class RobloxIdentityProvider implements IdentityProvider {
  readonly #clientId: string;
  readonly #clientSecret: string;
  readonly #redirectUri: string;
  readonly #providedConfiguration?: oidc.Configuration;
  #configurationPromise?: Promise<oidc.Configuration>;

  constructor({
    clientId,
    clientSecret,
    redirectUri,
    configuration,
  }: {
    clientId: string;
    clientSecret: string;
    redirectUri: string;
    configuration?: oidc.Configuration;
  }) {
    this.#clientId = clientId;
    this.#clientSecret = clientSecret;
    this.#redirectUri = redirectUri;
    this.#providedConfiguration = configuration;
  }

  async begin(): Promise<AuthorizationRequest> {
    const configuration = await this.#configuration();
    const transaction = {
      state: oidc.randomState(),
      nonce: oidc.randomNonce(),
      codeVerifier: oidc.randomPKCECodeVerifier(),
    };
    const codeChallenge = await oidc.calculatePKCECodeChallenge(transaction.codeVerifier);
    const url = oidc.buildAuthorizationUrl(configuration, {
      redirect_uri: this.#redirectUri,
      scope: "openid profile",
      response_type: "code",
      code_challenge: codeChallenge,
      code_challenge_method: "S256",
      state: transaction.state,
      nonce: transaction.nonce,
    });
    return { url, transaction };
  }

  async finish(callbackUrl: URL, transaction: OAuthTransaction): Promise<IdentityProfile> {
    try {
      const configuration = await this.#configuration();
      const tokens = await oidc.authorizationCodeGrant(configuration, callbackUrl, {
        pkceCodeVerifier: transaction.codeVerifier,
        expectedState: transaction.state,
        expectedNonce: transaction.nonce,
      });
      const subject = tokens.claims()?.sub;
      if (!subject) throw new Error("ID token has no subject");
      const userInfo = await oidc.fetchUserInfo(configuration, tokens.access_token, subject);
      return profileFromUserInfo(userInfo);
    } catch (error) {
      if (error instanceof AuthenticationError) throw error;
      throw new AuthenticationError("Roblox authentication could not be completed.", {
        cause: error,
      });
    }
  }

  #configuration(): Promise<oidc.Configuration> {
    if (this.#providedConfiguration) return Promise.resolve(this.#providedConfiguration);
    this.#configurationPromise ??= oidc.discovery(
      ROBLOX_ISSUER,
      this.#clientId,
      { client_secret: this.#clientSecret },
      oidc.ClientSecretPost(this.#clientSecret),
    );
    return this.#configurationPromise;
  }
}
