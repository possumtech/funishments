import "express-session";
import type { OAuthTransaction } from "./auth/IdentityProvider.ts";

declare module "express-session" {
  interface SessionData {
    actorSubject?: string;
    csrfToken?: string;
    oauthTransaction?: OAuthTransaction;
  }
}
