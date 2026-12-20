import { randomBytes, timingSafeEqual } from "node:crypto";
import type { NextFunction, Request, Response } from "express";
import { AuthorizationError } from "../errors.ts";

export function issueCsrf(request: Request, response: Response, next: NextFunction): void {
  request.session.csrfToken ??= randomBytes(32).toString("base64url");
  response.locals.csrfToken = request.session.csrfToken;
  next();
}

export function requireCsrf(request: Request, _response: Response, next: NextFunction): void {
  const expected = request.session.csrfToken;
  const supplied = typeof request.body?._csrf === "string" ? request.body._csrf : "";
  if (!expected || expected.length !== supplied.length) {
    next(new AuthorizationError("The form expired. Reload the page and try again."));
    return;
  }
  const valid = timingSafeEqual(Buffer.from(expected), Buffer.from(supplied));
  if (!valid) {
    next(new AuthorizationError("The form expired. Reload the page and try again."));
    return;
  }
  next();
}
