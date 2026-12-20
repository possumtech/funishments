import type { IdentityProfile } from "../planner/Planner.ts";

export interface OAuthTransaction {
  state: string;
  nonce: string;
  codeVerifier: string;
}

export interface AuthorizationRequest {
  url: URL;
  transaction: OAuthTransaction;
}

export default interface IdentityProvider {
  begin(): Promise<AuthorizationRequest>;
  finish(callbackUrl: URL, transaction: OAuthTransaction): Promise<IdentityProfile>;
}
