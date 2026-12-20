import assert from "node:assert/strict";
import { describe, test } from "node:test";
import * as oidc from "openid-client";
import RobloxIdentityProvider, { profileFromUserInfo } from "./RobloxIdentityProvider.ts";

describe("RobloxIdentityProvider", () => {
  test("builds authorization with OIDC profile, PKCE, state, and nonce", async () => {
    const configuration = new oidc.Configuration(
      {
        issuer: "https://apis.roblox.com/oauth/",
        authorization_endpoint: "https://apis.roblox.com/oauth/v1/authorize",
        token_endpoint: "https://apis.roblox.com/oauth/v1/token",
        userinfo_endpoint: "https://apis.roblox.com/oauth/v1/userinfo",
        jwks_uri: "https://apis.roblox.com/oauth/v1/certs",
      },
      "client-id",
      { client_secret: "client-secret" },
      oidc.ClientSecretPost("client-secret"),
    );
    const provider = new RobloxIdentityProvider({
      clientId: "client-id",
      clientSecret: "client-secret",
      redirectUri: "https://funishments.example.com/redirect",
      configuration,
    });

    const authorization = await provider.begin();

    assert.equal(authorization.url.origin, "https://apis.roblox.com");
    assert.equal(authorization.url.searchParams.get("scope"), "openid profile");
    assert.equal(authorization.url.searchParams.get("response_type"), "code");
    assert.equal(
      authorization.url.searchParams.get("redirect_uri"),
      "https://funishments.example.com/redirect",
    );
    assert.equal(authorization.url.searchParams.get("code_challenge_method"), "S256");
    assert.equal(authorization.url.searchParams.get("state"), authorization.transaction.state);
    assert.equal(authorization.url.searchParams.get("nonce"), authorization.transaction.nonce);
    assert.ok(authorization.transaction.codeVerifier.length >= 43);
    assert.ok(authorization.url.searchParams.get("code_challenge"));
  });

  test("maps immutable subject and mutable presentation claims", () => {
    assert.deepEqual(
      profileFromUserInfo({
        sub: "100001",
        preferred_username: "exampleuser",
        nickname: "Example User",
        picture: "https://tr.rbxcdn.com/avatar.png",
      }),
      {
        subject: "100001",
        username: "exampleuser",
        displayName: "Example User",
        avatarUrl: "https://tr.rbxcdn.com/avatar.png",
      },
    );
  });

  test("rejects incomplete userinfo rather than inventing identity", () => {
    assert.throws(() => profileFromUserInfo({ preferred_username: "someone" }), /subject/);
    assert.throws(() => profileFromUserInfo({ sub: "1" }), /username/);
  });
});
