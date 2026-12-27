import { basename } from "node:path";
import type {
  AcpActionTargetParams,
  PlurnkAcpClient,
  PlurnkScheduleWatchOptions,
  PlurnkWatchSubscription,
} from "@plurnk/plurnk-acp/client";
import {
  type FunctionalityFamilyHandle,
  type FunctionalityListResult,
  type FunctionalityOrigin,
  isRecord,
  normalizeScimUserInput,
  type PersonaProfile,
  type ProblemDetails,
  Problems,
  type ScheduleOutcomeDetail,
  type ScheduleStatus,
  type ScheduleStoredDefinition,
  type ScimUser,
} from "@plurnk/plurnk-contracts";
import {
  type DeliveryPort,
  type ScheduleDefinition,
  ScheduleFunctionality,
  ScheduleFunctionalityError,
} from "@plurnk/plurnk-schedule";
import { formatCalendarDate, zoned } from "@plurnk/plurnk-schedule/rules";
import { AuthorizationError, InputError, NotFoundError } from "../errors.ts";
import { DEFAULT_TIME_ZONE } from "../recurrence/Recurrence.ts";

export const SCHEDULE_ALIAS_PATTERN = /^[a-z][a-z0-9-]*$/u;

export interface PlurnkScheduleEntry {
  readonly alias: string;
  readonly state: string;
  readonly definition: Partial<ScheduleStoredDefinition>;
  readonly detail: ScheduleOutcomeDetail | undefined;
}

export interface PlurnkScheduleStatusOutcome {
  readonly alias: string;
  readonly status: ScheduleStatus;
  readonly occurrence: string | null;
  readonly reviewAt: string | null;
  readonly doneAt: string | null;
  readonly lastDoneAt: string | null;
}

export interface PlurnkScheduleReviewWakeEvent {
  readonly alias: string;
  readonly sessionName: string;
  readonly actorId: string;
  readonly prompt: string;
}

export interface PlurnkWorkspace {
  readonly personaProfile?: PersonaProfile | null;
  ensureReady(): Promise<void>;
  listActors(options?: { includeInactive?: boolean }): Promise<ScimUser[]>;
  setActor(actor: Record<string, unknown>): Promise<ScimUser>;
  patchActor(actor: Record<string, unknown>): Promise<ScimUser>;
  removeActor(id: string): Promise<boolean>;
  listSchedules(): Promise<readonly PlurnkScheduleEntry[]>;
  addSchedule(
    alias: string,
    definition: Record<string, unknown>,
    actorSubject?: string,
  ): Promise<void>;
  replaceSchedule(
    alias: string,
    definition: Record<string, unknown>,
    actorSubject?: string,
  ): Promise<void>;
  removeSchedule(alias: string, actorSubject?: string): Promise<void>;
  setScheduleStatus(
    alias: string,
    status: ScheduleStatus,
    actorSubject?: string,
  ): Promise<PlurnkScheduleStatusOutcome>;
  watchSchedules?(listener: () => void): () => void;
  close?(): void;
}

export interface ParsedPlurnkTarget {
  readonly workspace?: number | string;
  readonly workspaceId?: number;
  readonly workspaceName?: string;
  readonly sessionName: string;
  readonly sessionId?: string;
}

export function parsePlurnkTarget(
  rawSession?: string | null,
  rawWorkspace?: string | null,
  fallbackSessionName = "assistant",
): ParsedPlurnkTarget {
  const sessionText = rawSession?.trim() ?? "";
  const workspaceText = rawWorkspace?.trim() ?? "";

  let workspacePart = workspaceText;
  let sessionName = fallbackSessionName;
  let explicitSessionId: string | undefined;

  if (sessionText.length > 0) {
    const hashIndex = sessionText.indexOf("#");
    if (hashIndex > 0 && hashIndex < sessionText.length - 1) {
      const prefix = sessionText.slice(0, hashIndex).trim();
      sessionName = sessionText.slice(hashIndex + 1).trim();
      if (!workspacePart) {
        workspacePart = prefix;
      }
      if (/^[1-9]\d*$/u.test(prefix)) {
        explicitSessionId = sessionText;
      }
    } else {
      sessionName = sessionText;
    }
  }

  if (!workspacePart) {
    return {
      sessionName,
    };
  }

  if (/^[1-9]\d*$/u.test(workspacePart)) {
    const workspaceId = Number(workspacePart);
    return {
      workspace: workspaceId,
      workspaceId,
      sessionName,
      sessionId: explicitSessionId ?? `${workspaceId}#${sessionName}`,
    };
  }

  return {
    workspace: workspacePart,
    workspaceName: workspacePart,
    sessionName,
  };
}

function extractProblem(error: unknown): ProblemDetails | null {
  const direct = Problems.fromError(error);
  if (direct) return direct;
  if (isRecord(error)) {
    if (isRecord(error.problem) && typeof error.problem.status === "number") {
      return error.problem as unknown as ProblemDetails;
    }
    if (isRecord(error.data)) {
      if (isRecord(error.data.problem) && typeof error.data.problem.status === "number") {
        return error.data.problem as unknown as ProblemDetails;
      }
      if (typeof error.data.status === "number" && typeof error.data.detail === "string") {
        return error.data as unknown as ProblemDetails;
      }
    }
  }
  return null;
}

export function mapPlurnkError(error: unknown): never {
  if (
    error instanceof InputError ||
    error instanceof AuthorizationError ||
    error instanceof NotFoundError
  ) {
    throw error;
  }
  const problem = extractProblem(error);
  if (problem) {
    if (problem.status === 404) {
      throw new NotFoundError(problem.detail);
    }
    if (problem.status === 401 || problem.status === 403) {
      throw new AuthorizationError(problem.detail);
    }
    if (problem.status === 400 || problem.status === 409 || problem.status === 422) {
      throw new InputError(problem.detail, { cause: error });
    }
  }
  if (error instanceof Error && "code" in error && (error as { code?: number }).code === -32602) {
    throw new InputError(error.message, { cause: error });
  }
  if (error instanceof Error && "code" in error && (error as { code?: number }).code === -32002) {
    throw new NotFoundError(error.message);
  }
  throw error;
}

export class AcpPlurnkWorkspace implements PlurnkWorkspace {
  readonly #client: PlurnkAcpClient;
  readonly #workspace: number | string | undefined;
  readonly #cwd: string | undefined;
  readonly #roots: string;
  readonly #persona: string | null;
  readonly #scheduleWatchers = new Set<() => void>();
  #personaProfile: PersonaProfile | null = null;
  #readyPromise: Promise<void> | null = null;
  #scheduleSubscription: PlurnkWatchSubscription | null = null;
  #closed = false;

  constructor({
    client,
    workspace,
    cwd,
    roots = "project",
    persona = null,
  }: {
    client: PlurnkAcpClient;
    workspace?: number | string;
    cwd?: string;
    roots?: string;
    persona?: string | null;
    timeZone?: string;
  }) {
    this.#client = client;
    this.#workspace = workspace;
    this.#cwd = cwd?.trim() || undefined;
    this.#roots = roots.trim() || "project";
    this.#persona = persona?.trim() || null;
  }

  get client(): PlurnkAcpClient {
    return this.#client;
  }

  get workspace(): number | string | undefined {
    return this.#workspace;
  }

  get personaProfile(): PersonaProfile | null {
    return this.#personaProfile;
  }

  async ensureReady(): Promise<void> {
    this.#readyPromise ??= this.#initializeWorkspace().catch((error) => {
      this.#readyPromise = null;
      throw error;
    });
    return this.#readyPromise;
  }

  #watchTargetOptions(): Pick<PlurnkScheduleWatchOptions, "workspace" | "workspaceId" | "cwd"> {
    if (typeof this.#workspace === "number") {
      return { workspaceId: this.#workspace };
    }
    if (typeof this.#workspace === "string") {
      return { workspace: this.#workspace };
    }
    if (this.#cwd !== undefined) {
      return { cwd: this.#cwd };
    }
    return { workspace: "default" };
  }

  #emitScheduleChanged(): void {
    for (const listener of this.#scheduleWatchers) {
      try {
        listener();
      } catch {
        // Subscriber callback errors never break schedule watch fan-out.
      }
    }
  }

  watchSchedules(listener: () => void): () => void {
    if (this.#closed) return () => {};
    this.#scheduleWatchers.add(listener);
    if (this.#scheduleSubscription === null) {
      this.#scheduleSubscription = this.#client.schedule.watch(
        () => {
          this.#emitScheduleChanged();
        },
        {
          ...this.#watchTargetOptions(),
          onResync: () => {
            this.#emitScheduleChanged();
          },
        },
      );
    } else if (this.#scheduleSubscription.state === "hibernated") {
      this.#scheduleSubscription.wake();
    }
    return () => {
      this.#scheduleWatchers.delete(listener);
      if (this.#scheduleWatchers.size === 0 && this.#scheduleSubscription !== null) {
        const sub = this.#scheduleSubscription;
        this.#scheduleSubscription = null;
        sub.close();
      }
    };
  }

  close(): void {
    this.#closed = true;
    this.#scheduleWatchers.clear();
    if (this.#scheduleSubscription !== null) {
      const sub = this.#scheduleSubscription;
      this.#scheduleSubscription = null;
      sub.close();
    }
  }
  #targetParams(): AcpActionTargetParams {
    if (typeof this.#workspace === "number") {
      return { workspaceId: this.#workspace };
    }
    if (typeof this.#workspace === "string") {
      return { workspace: this.#workspace };
    }
    if (this.#cwd !== undefined) {
      return { cwd: this.#cwd };
    }
    return { workspace: "default" };
  }

  async #initializeWorkspace(): Promise<void> {
    const target = this.#targetParams();
    const workspaceConfig: Record<string, string> = {
      PLURNK_ACTORS_POLICY: "closed",
      PLURNK_SERVICE_PROPOSALS: "accept",
      PLURNK_SERVICE_ROOTS: this.#roots,
    };
    let created = false;
    try {
      await this.#client.actors.list(target);
    } catch (error) {
      const problem = extractProblem(error);
      const isNotFound =
        problem?.status === 404 ||
        (error instanceof Error && "code" in error && (error as { code?: number }).code === -32002);
      if (!isNotFound || typeof this.#workspace === "number") {
        mapPlurnkError(error);
      }
      const createParams =
        typeof this.#workspace === "string"
          ? { name: this.#workspace, config: workspaceConfig }
          : this.#cwd !== undefined
            ? {
                name: basename(this.#cwd) || "default",
                projectRoot: this.#cwd,
                config: workspaceConfig,
              }
            : { name: "default", config: workspaceConfig };
      try {
        await this.#client.action("workspace.create", createParams);
        created = true;
      } catch (createError) {
        const createProblem = extractProblem(createError);
        if (createProblem?.status !== 409) {
          mapPlurnkError(createError);
        }
      }
    }

    if (!created) {
      try {
        await this.#client.actors.setPolicy("closed", target);
        await this.#client.action("workspace.config.set", {
          ...target,
          key: "PLURNK_SERVICE_PROPOSALS",
          value: "accept",
        });
        await this.#client.action("workspace.config.set", {
          ...target,
          key: "PLURNK_SERVICE_ROOTS",
          value: this.#roots,
        });
      } catch (error) {
        mapPlurnkError(error);
      }
    }

    if (this.#persona) {
      let matchedProfile: PersonaProfile | undefined;
      try {
        const { personas } = await this.#client.personas.profiles(target);
        matchedProfile = personas.find((entry) => entry.name === this.#persona);
      } catch (error) {
        mapPlurnkError(error);
      }
      if (!matchedProfile) {
        let inactiveState: string | undefined;
        let offset: number | undefined = 0;
        while (offset !== undefined && !inactiveState) {
          const listed: FunctionalityListResult | null = await this.#client.personas
            .list({ ...target, offset, limit: 100 })
            .catch(() => null);
          if (!listed) break;
          const found = listed.definitions.find((entry) => entry.alias === this.#persona);
          if (found) {
            inactiveState = found.state;
            break;
          }
          offset = listed.nextOffset;
        }
        if (inactiveState === "disabled" || inactiveState === "unavailable") {
          throw new InputError(
            `Configured FUNISHMENTS_PLURNK_PERSONA '${this.#persona}' is ${inactiveState} in workspace personas.`,
          );
        }
        throw new InputError(
          `Configured FUNISHMENTS_PLURNK_PERSONA '${this.#persona}' was not found in workspace personas.`,
        );
      }
      this.#personaProfile = matchedProfile;
      try {
        await this.#client.action("workspace.config.set", {
          ...target,
          key: "PLURNK_PERSONA",
          value: this.#persona,
        });
      } catch (error) {
        mapPlurnkError(error);
      }
    }
  }

  async listActors(options?: { includeInactive?: boolean }): Promise<ScimUser[]> {
    await this.ensureReady();
    try {
      const result = await this.#client.actors.list({
        ...this.#targetParams(),
        ...(options?.includeInactive ? { includeInactive: true } : {}),
      });
      return [...result.actors];
    } catch (error) {
      mapPlurnkError(error);
    }
  }

  async setActor(actor: Record<string, unknown>): Promise<ScimUser> {
    await this.ensureReady();
    try {
      const result = await this.#client.actors.set({
        ...this.#targetParams(),
        actor,
      });
      return result.actor;
    } catch (error) {
      mapPlurnkError(error);
    }
  }

  async patchActor(actor: Record<string, unknown>): Promise<ScimUser> {
    await this.ensureReady();
    try {
      const result = await this.#client.actors.patch({
        ...this.#targetParams(),
        actor,
      });
      return result.actor;
    } catch (error) {
      mapPlurnkError(error);
    }
  }

  async removeActor(id: string): Promise<boolean> {
    await this.ensureReady();
    try {
      const result = await this.#client.actors.remove({
        ...this.#targetParams(),
        id,
      });
      return result.removed;
    } catch (error) {
      mapPlurnkError(error);
    }
  }

  async listSchedules(): Promise<readonly PlurnkScheduleEntry[]> {
    await this.ensureReady();
    try {
      const entries: PlurnkScheduleEntry[] = [];
      let offset: number | undefined = 0;
      while (offset !== undefined) {
        const result = await this.#client.schedule.list({
          ...this.#targetParams(),
          offset,
          limit: 100,
        });
        for (const item of result.definitions) {
          entries.push({
            alias: item.alias,
            state: item.state,
            definition: item.definition ?? {},
            detail: item.detail,
          });
        }
        offset = result.nextOffset;
      }
      return entries;
    } catch (error) {
      mapPlurnkError(error);
    }
  }

  async addSchedule(
    alias: string,
    definition: Record<string, unknown>,
    actorSubject?: string,
  ): Promise<void> {
    await this.ensureReady();
    try {
      await this.#client.schedule.add(
        {
          ...this.#targetParams(),
          alias,
          ...definition,
        } as Parameters<PlurnkAcpClient["schedule"]["add"]>[0],
        actorSubject !== undefined ? { actor: actorSubject } : undefined,
      );
    } catch (error) {
      mapPlurnkError(error);
    }
  }

  async replaceSchedule(
    alias: string,
    definition: Record<string, unknown>,
    actorSubject?: string,
  ): Promise<void> {
    await this.ensureReady();
    try {
      await this.#client.schedule.replace(
        {
          ...this.#targetParams(),
          alias,
          ...definition,
        } as Parameters<PlurnkAcpClient["schedule"]["replace"]>[0],
        actorSubject !== undefined ? { actor: actorSubject } : undefined,
      );
    } catch (error) {
      mapPlurnkError(error);
    }
  }

  async removeSchedule(alias: string, actorSubject?: string): Promise<void> {
    await this.ensureReady();
    try {
      await this.#client.schedule.remove(
        {
          ...this.#targetParams(),
          alias,
        },
        actorSubject !== undefined ? { actor: actorSubject } : undefined,
      );
    } catch (error) {
      mapPlurnkError(error);
    }
  }

  async setScheduleStatus(
    alias: string,
    status: ScheduleStatus,
    actorSubject?: string,
  ): Promise<PlurnkScheduleStatusOutcome> {
    await this.ensureReady();
    try {
      const result = await this.#client.schedule.status(
        {
          ...this.#targetParams(),
          alias,
          status,
        },
        actorSubject !== undefined ? { actor: actorSubject } : undefined,
      );
      return {
        alias: result.alias,
        status: result.status,
        occurrence: result.occurrence ?? null,
        reviewAt: result.reviewAt ?? null,
        doneAt: result.doneAt ?? null,
        lastDoneAt: result.lastDoneAt ?? null,
      };
    } catch (error) {
      mapPlurnkError(error);
    }
  }
}

export class InMemoryPlurnkWorkspace implements PlurnkWorkspace {
  readonly #actors = new Map<string, ScimUser>();
  readonly #definitions = new Map<
    string,
    { origin: FunctionalityOrigin; definition: ScheduleDefinition; enabled: boolean }
  >();
  readonly #clock: () => Date;
  readonly #timeZone: string;
  readonly #functionality: ScheduleFunctionality;
  readonly #reviewEvents: PlurnkScheduleReviewWakeEvent[] = [];
  readonly #scheduleWatchers = new Set<() => void>();
  readonly #sessionNames = new Set<string>(["assistant"]);
  readonly #timers = new Map<number, { id: number; callback: () => void; at: number }>();
  #nextTimerId = 1;
  #started = false;

  constructor({
    clock = () => new Date(),
    timeZone = DEFAULT_TIME_ZONE,
    sessionNames = ["assistant"],
  }: {
    clock?: () => Date;
    timeZone?: string;
    sessionNames?: readonly string[];
  } = {}) {
    this.#clock = clock;
    this.#timeZone = timeZone;
    for (const name of sessionNames) {
      this.#sessionNames.add(name);
    }
    const stateStore = new Map<number, unknown>();
    const entryStore = new Map<
      number,
      Map<string, { readonly key: string; readonly value: unknown; readonly updatedAt: string }>
    >();
    this.#functionality = ScheduleFunctionality.withDefaults(
      { TZ: timeZone },
      {
        clock: () => this.#clock().getTime(),
        timers: {
          set: (callback, delayMs) => {
            const id = this.#nextTimerId++;
            this.#timers.set(id, {
              id,
              callback,
              at: this.#clock().getTime() + delayMs,
            });
            return id;
          },
          clear: (timerHandle) => {
            this.#timers.delete(timerHandle as number);
          },
        },
      },
    );
    const familyHandle: FunctionalityFamilyHandle = {
      invoke: async (verb, params) => {
        if (verb === "remove" && isRecord(params) && typeof params.alias === "string") {
          this.#definitions.delete(params.alias);
          await this.#resync();
          this.#emitScheduleChanged();
        }
        return { status: 200, body: {} };
      },
      refresh: async () => {},
    };
    this.#functionality.attach(familyHandle, {
      readWorkspaceEnvironment: async () => (ambient) => ({ ...ambient, TZ: timeZone }),
      readSessionEnvironment: async () => (ambient) => ({ ...ambient, TZ: timeZone }),
      readWorkspaceModuleState: async (ws) => stateStore.get(ws),
      writeWorkspaceModuleState: async (ws, _owner, value) => {
        stateStore.set(ws, value);
      },
      listWorkspaceModuleEntries: async (ws) => [...(entryStore.get(ws)?.values() ?? [])],
      readWorkspaceModuleEntry: async (ws, _owner, _kind, key) =>
        entryStore.get(ws)?.get(key) ?? null,
      writeWorkspaceModuleEntry: async (ws, _owner, _kind, key, value) => {
        let map = entryStore.get(ws);
        if (!map) {
          map = new Map();
          entryStore.set(ws, map);
        }
        const record = {
          key,
          value,
          updatedAt: this.#clock().toISOString(),
        };
        map.set(key, record);
        return record;
      },
      deleteWorkspaceModuleEntry: async (ws, _owner, _kind, key) =>
        entryStore.get(ws)?.delete(key) ?? false,
    });
  }

  async #advanceTimers(): Promise<void> {
    const now = this.#clock().getTime();
    while (true) {
      const due = [...this.#timers.values()]
        .filter((timer) => timer.at <= now)
        .sort((left, right) => left.at - right.at);
      if (due.length === 0) break;
      for (const timer of due) {
        if (!this.#timers.has(timer.id)) continue;
        this.#timers.delete(timer.id);
        timer.callback();
        for (let tick = 0; tick < 6; tick += 1) {
          await Promise.resolve();
        }
      }
    }
  }

  get reviewEvents(): readonly PlurnkScheduleReviewWakeEvent[] {
    return this.#reviewEvents;
  }

  get personaProfile(): PersonaProfile | null {
    return null;
  }

  #emitScheduleChanged(): void {
    for (const listener of this.#scheduleWatchers) {
      try {
        listener();
      } catch {
        // Subscriber callback errors never break schedule watch fan-out.
      }
    }
  }

  watchSchedules(listener: () => void): () => void {
    this.#scheduleWatchers.add(listener);
    return () => {
      this.#scheduleWatchers.delete(listener);
    };
  }

  close(): void {
    this.#scheduleWatchers.clear();
  }

  async ensureReady(): Promise<void> {
    if (this.#started) return;
    this.#started = true;
    const deliveryPort: DeliveryPort = {
      listSessions: async () =>
        [...this.#sessionNames].map((name, idx) => ({
          id: idx + 1,
          name,
          archivedAt: null,
        })),
      createSession: async ({ name }) => {
        this.#sessionNames.add(name);
        const idx = [...this.#sessionNames].indexOf(name);
        return { sessionId: idx + 1, sessionName: name };
      },
      runLoop: async (args) => {
        const sessionName = [...this.#sessionNames][args.sessionId - 1] ?? "assistant";
        const alias = args.source.replace(/^schedule:\/\/\/rules\//u, "").replace(/#.*$/u, "");
        if (args.actor?.id) {
          this.#reviewEvents.push({
            alias,
            sessionName,
            actorId: args.actor.id,
            prompt: args.prompt,
          });
        }
        return { status: 200 };
      },
    };
    this.#functionality.scheduler.start(deliveryPort);
  }

  async listActors(options?: { includeInactive?: boolean }): Promise<ScimUser[]> {
    await this.ensureReady();
    const list: ScimUser[] = [];
    for (const user of this.#actors.values()) {
      if (!options?.includeInactive && user.active === false) continue;
      list.push(structuredClone(user));
    }
    return list.sort((a, b) => a.id.localeCompare(b.id));
  }

  async setActor(rawActor: Record<string, unknown>): Promise<ScimUser> {
    return this.#writeActor(rawActor, "replace");
  }

  async patchActor(rawActor: Record<string, unknown>): Promise<ScimUser> {
    return this.#writeActor(rawActor, "merge");
  }

  async #writeActor(
    rawActor: Record<string, unknown>,
    mode: "replace" | "merge",
  ): Promise<ScimUser> {
    await this.ensureReady();
    const id = typeof rawActor.id === "string" ? rawActor.id.trim() : "";
    const existing = id ? this.#actors.get(id) : undefined;
    const nowIso = this.#clock().toISOString();
    const normalized = normalizeScimUserInput(rawActor, {
      ...(existing !== undefined ? { existing } : {}),
      mode,
      now: nowIso,
    });
    if (!normalized.ok) {
      throw new InputError(normalized.detail);
    }
    this.#actors.set(normalized.user.id, normalized.user);
    return structuredClone(normalized.user);
  }

  async removeActor(id: string): Promise<boolean> {
    await this.ensureReady();
    return this.#actors.delete(id.trim());
  }

  async listSchedules(): Promise<readonly PlurnkScheduleEntry[]> {
    await this.ensureReady();
    await this.#advanceTimers();
    const enabled = new Map<
      string,
      { readonly definition: unknown; readonly origin?: FunctionalityOrigin }
    >();
    for (const [alias, record] of this.#definitions.entries()) {
      if (record.enabled) {
        enabled.set(alias, { definition: record.definition, origin: record.origin });
      }
    }
    const outcomes = await this.#functionality.coldOutcomes(enabled, {
      scope: "workspace",
      workspaceId: 1,
      isAdmin: true,
    });
    const entries: PlurnkScheduleEntry[] = [];
    for (const [alias, record] of this.#definitions.entries()) {
      const outcome = outcomes.get(alias);
      const detail =
        outcome && outcome.state === "active" && isRecord(outcome.detail)
          ? (outcome.detail as unknown as ScheduleOutcomeDetail)
          : undefined;
      entries.push({
        alias,
        state: record.enabled ? (outcome?.state ?? "active") : "disabled",
        definition: record.definition as unknown as Partial<ScheduleStoredDefinition>,
        detail,
      });
    }
    return entries;
  }

  #resolveIdentity(actorSubject?: string) {
    if (actorSubject === undefined) {
      return {
        scope: "workspace" as const,
        workspaceId: 1,
        workspaceName: "default",
        isAdmin: true,
      };
    }
    const user = this.#actors.get(actorSubject);
    if (!user || user.active === false) {
      throw new AuthorizationError(`Actor '${actorSubject}' is not admitted to the workspace.`);
    }
    return {
      scope: "workspace" as const,
      workspaceId: 1,
      workspaceName: "default",
      isAdmin: false,
      subject: user.id,
      actor: {
        id: user.id,
        handle: user.userName ?? user.id,
        ...(user.displayName ? { name: user.displayName } : {}),
      },
    };
  }

  async #resync(admissionAlias?: string): Promise<void> {
    const candidates = [...this.#definitions.entries()]
      .filter(([, entry]) => entry.enabled)
      .map(([alias, entry]) => ({
        alias,
        definition: entry.definition,
        origin: entry.origin,
      }));
    const rules = await this.#functionality.filterSyncableRules(1, candidates);
    await this.#functionality.scheduler.sync(
      1,
      rules,
      admissionAlias !== undefined
        ? { admission: { alias: admissionAlias, at: this.#clock().getTime() } }
        : undefined,
    );
  }

  async addSchedule(
    alias: string,
    definition: Record<string, unknown>,
    actorSubject?: string,
  ): Promise<void> {
    await this.ensureReady();
    await this.#advanceTimers();
    if (!SCHEDULE_ALIAS_PATTERN.test(alias)) {
      throw new InputError(`Invalid schedule alias '${alias}'.`);
    }
    if (this.#definitions.has(alias)) {
      throw new InputError(`Schedule '${alias}' already exists.`);
    }
    const identity = this.#resolveIdentity(actorSubject);
    try {
      const admitted = await this.#functionality.admit({ alias, ...definition }, identity);
      this.#functionality.assertActionAllowed(
        "add",
        alias,
        undefined,
        identity,
        admitted.definition,
      );
      this.#definitions.set(alias, {
        origin: identity.isAdmin ? "workspace" : "session",
        definition: admitted.definition,
        enabled: true,
      });
      await this.#resync(alias);
      this.#emitScheduleChanged();
    } catch (error) {
      if (error instanceof ScheduleFunctionalityError) {
        mapPlurnkError(error);
      }
      mapPlurnkError(error);
    }
  }

  async replaceSchedule(
    alias: string,
    definition: Record<string, unknown>,
    actorSubject?: string,
  ): Promise<void> {
    await this.ensureReady();
    await this.#advanceTimers();
    const current = this.#definitions.get(alias);
    if (!current) {
      throw new NotFoundError(`Schedule '${alias}' was not found.`);
    }
    const identity = this.#resolveIdentity(actorSubject);
    try {
      const admitted = await this.#functionality.admit({ alias, ...definition }, identity);
      this.#functionality.assertActionAllowed(
        "replace",
        alias,
        current,
        identity,
        admitted.definition,
      );
      this.#definitions.set(alias, {
        ...current,
        definition: admitted.definition,
      });
      await this.#resync(alias);
      this.#emitScheduleChanged();
    } catch (error) {
      mapPlurnkError(error);
    }
  }

  async removeSchedule(alias: string, actorSubject?: string): Promise<void> {
    await this.ensureReady();
    await this.#advanceTimers();
    const current = this.#definitions.get(alias);
    if (!current) {
      throw new NotFoundError(`Schedule '${alias}' was not found.`);
    }
    const identity = this.#resolveIdentity(actorSubject);
    try {
      this.#functionality.assertActionAllowed("remove", alias, current, identity);
      this.#definitions.delete(alias);
      await this.#resync();
      this.#emitScheduleChanged();
    } catch (error) {
      mapPlurnkError(error);
    }
  }

  async setScheduleStatus(
    alias: string,
    status: ScheduleStatus,
    actorSubject?: string,
  ): Promise<PlurnkScheduleStatusOutcome> {
    await this.ensureReady();
    await this.#advanceTimers();
    const current = this.#definitions.get(alias);
    if (!current) {
      throw new NotFoundError(`Schedule '${alias}' was not found.`);
    }
    const identity = this.#resolveIdentity(actorSubject);
    try {
      const entry = await this.#functionality.scheduler.setStatus(1, alias, status, {
        isAdmin: identity.isAdmin,
        ...(identity.actor ? { actor: identity.actor } : {}),
      });
      this.#emitScheduleChanged();
      const formatEpoch = (ms: number | null): string | null =>
        ms === null
          ? null
          : `${formatCalendarDate(zoned(ms, this.#timeZone), this.#timeZone)}T00:00:00Z`;
      return {
        alias,
        status: entry.status,
        occurrence: entry.occurrence,
        reviewAt: formatEpoch(entry.reviewAt),
        doneAt: formatEpoch(entry.doneAt),
        lastDoneAt: formatEpoch(entry.lastDoneAt),
      };
    } catch (error) {
      mapPlurnkError(error);
    }
  }
}
