import { mkdir } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { dirname, resolve } from "node:path";
import type { PlurnkAcpClient } from "@plurnk/plurnk-acp/client";
import SqlRite from "@possumtech/sqlrite";
import RobloxIdentityProvider from "./auth/RobloxIdentityProvider.ts";
import type SqlriteSessionStore from "./auth/SqlriteSessionStore.ts";
import type Config from "./Config.ts";
import type ChatGateway from "./chat/ChatGateway.ts";
import LoopbackChatGateway from "./chat/LoopbackChatGateway.ts";
import PlurnkChatGateway, { createPlurnkClient } from "./chat/PlurnkChatGateway.ts";
import createApp from "./createApp.ts";
import Planner from "./planner/Planner.ts";
import { AcpPlurnkWorkspace, parsePlurnkTarget } from "./plurnk/PlurnkWorkspace.ts";
import { loadAssets } from "./web/assets.ts";

export default class Funishments {
  readonly #config: Config;
  #chatGateway?: ChatGateway;
  #db?: SqlRite;
  #plurnkClient?: PlurnkAcpClient;
  #plurnkWorkspace?: AcpPlurnkWorkspace;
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

      const usePlurnkDaemon =
        this.#config.plurnk.configured ||
        (this.#config.nodeEnv !== "test" && !this.#config.testAuth);

      const target = parsePlurnkTarget(
        this.#config.plurnk.session,
        this.#config.plurnk.workspace,
        this.#config.agent.username,
      );

      if (usePlurnkDaemon) {
        this.#plurnkClient = createPlurnkClient({
          baseUrl: this.#config.plurnk.url,
          token: this.#config.plurnk.token,
        });
      }

      const plurnkWorkspace = this.#plurnkClient
        ? new AcpPlurnkWorkspace({
            client: this.#plurnkClient,
            workspace: target.workspace,
            cwd: this.#config.plurnk.cwd,
            roots: this.#config.plurnk.roots,
            persona: this.#config.plurnk.persona,
            timeZone: this.#config.timeZone,
          })
        : undefined;
      this.#plurnkWorkspace = plurnkWorkspace;
      await plurnkWorkspace?.ensureReady();

      const effectiveConfig = plurnkWorkspace?.personaProfile
        ? this.#config.withPersonaProfile(plurnkWorkspace.personaProfile)
        : this.#config;

      const planner = new Planner({
        db: this.#db,
        plurnk: plurnkWorkspace,
        agentProfile: effectiveConfig.agent,
        agentSessionName: target.sessionName,
        rewards: effectiveConfig.rewards,
        timeZone: effectiveConfig.timeZone,
      });
      await planner.synchronizeRoster(effectiveConfig.rosterSubjects);
      const identityProvider = effectiveConfig.roblox
        ? new RobloxIdentityProvider(effectiveConfig.roblox)
        : null;

      if (effectiveConfig.nodeEnv === "development") {
        const { buildAssets } = await import("../bin/build.ts");
        await buildAssets();
      }
      const asset = await loadAssets();

      this.#chatGateway = this.#plurnkClient
        ? new PlurnkChatGateway({
            client: this.#plurnkClient,
            agentName: effectiveConfig.agent.displayName,
            baseUrl: effectiveConfig.plurnk.url,
            cwd: effectiveConfig.plurnk.cwd,
            session: effectiveConfig.plurnk.session,
            workspace: effectiveConfig.plurnk.workspace,
            persona: effectiveConfig.plurnk.persona,
            scopes: effectiveConfig.plurnk.scopes,
          })
        : new LoopbackChatGateway({
            storagePath: inMemory ? null : `${resolve(effectiveConfig.dbPath)}.chat.json`,
          });

      const composed = createApp({
        asset,
        chatGateway: this.#chatGateway,
        config: effectiveConfig,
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
      this.#plurnkWorkspace?.close();
    } catch (error) {
      errors.push(error);
    } finally {
      this.#plurnkWorkspace = undefined;
    }

    try {
      this.#plurnkClient?.close();
    } catch (error) {
      errors.push(error);
    } finally {
      this.#plurnkClient = undefined;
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
