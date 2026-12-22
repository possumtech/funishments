import type SqlRite from "@possumtech/sqlrite";
import session, { type SessionData } from "express-session";

interface SessionRow {
  data: string;
}

export default class SqlriteSessionStore extends session.Store {
  readonly #db: SqlRite;
  readonly #cleanupHandle: NodeJS.Timeout;

  constructor({
    db,
    cleanupIntervalMs = 60_000,
  }: {
    db: SqlRite;
    cleanupIntervalMs?: number;
  }) {
    super();
    this.#db = db;
    this.#cleanupHandle = setInterval(() => {
      void this.#cleanup().catch((error) => this.emit("disconnect", error));
    }, cleanupIntervalMs);
    this.#cleanupHandle.unref();
  }

  override get(
    sid: string,
    callback: (error: unknown, session?: SessionData | null) => void,
  ): void {
    this.#db.getSession
      .get<SessionRow>({ sid, now: Date.now() })
      .then((row) => callback(null, row ? (JSON.parse(row.data) as SessionData) : null))
      .catch(callback);
  }

  override set(
    sid: string,
    value: SessionData,
    callback: (error?: unknown) => void = () => {},
  ): void {
    const expiresAt = value.cookie.expires
      ? new Date(value.cookie.expires).getTime()
      : Date.now() + 1000 * 60 * 60 * 24 * 30;
    this.#db.setSession
      .run({
        sid,
        actorSubject: value.actorSubject ?? null,
        data: JSON.stringify(value),
        expiresAt,
      })
      .then(() => callback())
      .catch(callback);
  }

  override destroy(sid: string, callback: (error?: unknown) => void = () => {}): void {
    this.#db.destroySession
      .run({ sid })
      .then(() => callback())
      .catch(callback);
  }

  override touch(
    sid: string,
    value: SessionData,
    callback: (error?: unknown) => void = () => {},
  ): void {
    this.set(sid, value, callback);
  }

  stop(): void {
    clearInterval(this.#cleanupHandle);
  }

  async #cleanup(): Promise<void> {
    await this.#db.clearExpiredSessions.run({ now: Date.now() });
  }
}
