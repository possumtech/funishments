import type { Response } from "express";

export default function renderPage(
  response: Response,
  contentPath: string,
  properties: Record<string, unknown> = {},
): void {
  response.set("Cache-Control", "no-store, private");
  if (response.locals.member) response.set("X-Funishments-Offline", "authenticated");
  response.render("page/page", {
    title: null,
    page: null,
    contentPath,
    ...properties,
  });
}
