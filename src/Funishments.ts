import { mkdir } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { dirname, resolve } from "node:path";
import SqlRite from "@possumtech/sqlrite";
import RobloxIdentityProvider from "./auth/RobloxIdentityProvider.ts";
import type SqlriteSessionStore from "./auth/SqlriteSessionStore.ts";
import type Config from "./Config.ts";
import type ChatGateway from "./chat/ChatGateway.ts";
import LoopbackChatGateway from "./chat/LoopbackChatGateway.ts";
import PlurnkChatGateway from "./chat/PlurnkChatGateway.ts";
import createApp from "./createApp.ts";
import Planner from "./planner/Planner.ts";
import { loadAssets } from "./web/assets.ts";

export default class Funishments {
  readonly #config: Config;
  #chatGateway?: ChatGateway;
  #db?: SqlRite;
  #server?: Server;
  #sessionStore?: SqlriteSessionStore;

  constructor(config: Config) {
    this.#config = config;
  }

  async start(): Promise<void> {
    if (this.#server) throw new Error("Funishments is already started.");
    try {
      const inMemory = this.#config.dbPath === ":memory:";
      if (!inMemory) {
        await mkdir(dirname(resolve(this.#config.dbPath)), { recursive: true });
      }
      this.#db = await SqlRite.open({
        path: this.#config.dbPath,
        dir: ["migrations", "src"],
        enableForeignKeyConstraints: true,
        readers: inMemory ? 0 : 1,
      });
      const planner = new Planner({
        db: this.#db,
        agentProfile: this.#config.agent,
        rewards: this.#config.rewards,
        timeZone: this.#config.timeZone,
      });
      await planner.synchronizeRoster(this.#config.rosterSubjects);
      const identityProvider = this.#config.roblox
        ? new RobloxIdentityProvider(this.#config.roblox)
        : null;

      if (this.#config.nodeEnv === "development") {
        const { buildAssets } = await import("../bin/build.ts");
        await buildAssets();
      }
      const asset = await loadAssets();

      this.#chatGateway =
        this.#config.nodeEnv === "test" || this.#config.testAuth
          ? new LoopbackChatGateway({
              storagePath: inMemory ? null : `${resolve(this.#config.dbPath)}.chat.json`,
            })
          : new PlurnkChatGateway({
              agentName: this.#config.agent.displayName,
              baseUrl: this.#config.plurnk.url,
              cwd: this.#config.plurnk.cwd,
              session: this.#config.plurnk.session,
            });
      const composed = createApp({
        asset,
        chatGateway: this.#chatGateway,
        config: this.#config,
        db: this.#db,
        identityProvider,
        planner,
      });
      this.#sessionStore = composed.sessionStore;
      this.#server = createServer(composed.app);
      await new Promise<void>((resolveStart, rejectStart) => {
        this.#server?.once("error", rejectStart);
        this.#server?.listen(this.#config.port, "127.0.0.1", () => {
          this.#server?.off("error", rejectStart);
          resolveStart();
        });
      });
      console.log(`Funishments listening on ${this.#config.baseUrl.href}`);
    } catch (error) {
      try {
        await this.close();
      } catch (cleanupError) {
        throw new AggregateError(
          [error, cleanupError],
          "Funishments failed to start and could not fully clean up.",
        );
      }
      throw error;
    }
  }

  async close(): Promise<void> {
    const errors: unknown[] = [];
    try {
      this.#sessionStore?.stop();
    } catch (error) {
      errors.push(error);
    } finally {
      this.#sessionStore = undefined;
    }

    const server = this.#server;
    this.#server = undefined;
    if (server?.listening) {
      try {
        server.closeAllConnections();
        await new Promise<void>((resolveClose, rejectClose) => {
          server.close((error) => (error ? rejectClose(error) : resolveClose()));
        });
      } catch (error) {
        errors.push(error);
      }
    }

    try {
      await this.#chatGateway?.close?.();
    } catch (error) {
      errors.push(error);
    } finally {
      this.#chatGateway = undefined;
    }

    try {
      await this.#db?.close();
    } catch (error) {
      errors.push(error);
    } finally {
      this.#db = undefined;
    }

    if (errors.length > 0) {
      throw new AggregateError(errors, "Funishments could not fully close.");
    }
  }
}
