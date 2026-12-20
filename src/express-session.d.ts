import "express-session";
import type { OAuthTransaction } from "./auth/IdentityProvider.ts";

declare module "express-session" {
  interface SessionData {
    memberId?: number;
    csrfToken?: string;
    oauthTransaction?: OAuthTransaction;
  }
}
