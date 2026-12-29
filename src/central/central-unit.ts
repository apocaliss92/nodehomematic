/**
 * {@link CentralUnit} — the internal facade that orchestrates the Phase 1
 * transport (one {@link InterfaceClient} per interface + a shared
 * {@link CallbackServer} + JSON-RPC session) into a typed device graph and a
 * rock-solid reconnection loop.
 *
 * Responsibilities:
 *  - lifecycle: {@link CentralUnit.start} / {@link CentralUnit.stop};
 *  - cache loading + warm start (rebuild the graph from disk without RPC);
 *  - discovery (paramset descriptions + JSON-RPC name/room merge);
 *  - wiring CCU callbacks → value cache + typed {@link EventBus};
 *  - connection health, each interface on its own: ping/pong, callback liveness,
 *    periodic connection-check, and staged {@link ConnectionRecovery} on loss;
 *  - the Phase 3 read surface: {@link CentralUnit.registry},
 *    {@link CentralUnit.eventBus}, {@link CentralUnit.getValue},
 *    {@link CentralUnit.setValue}, {@link CentralUnit.devices}.
 *
 * NO domain model lives here (that is Phase 3): the graph is raw typed data.
 */

import { connect, type Socket } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import {
  Interface,
  INTERFACE_PORTS,
  INTERFACE_REMOTE_PATH,
  ParamsetKey,
} from '../support/constants.js';
import { NoConnectionError } from '../support/errors.js';
import type { ParameterData } from '../transport/xmlrpc/types.js';
import type { DataPointKey } from '../support/dpk.js';
import { ClientState } from '../transport/resilience/state-machine.js';
import { InterfaceClient } from '../transport/interface-client.js';
import { JsonRpcClient } from '../transport/jsonrpc/client.js';
import { SessionManager } from '../transport/jsonrpc/session.js';
import { WebUiHttpClient, type WebUiHttp } from '../transport/webui/webui-http.js';
import { CcuManagement } from './management/ccu-management.js';
import { CallbackServer } from '../transport/callback-server/server.js';
import type { RawCallbackEvent } from '../transport/callback-server/events.js';
import type { XmlRpcValue } from '../transport/xmlrpc/types.js';
import { EventBus } from './event-bus.js';
import { DeviceRegistry } from './device-registry.js';
import {
  DeviceDescriptionCache,
  ParamsetDescriptionCache,
  type LoadResult,
} from './store/description-cache.js';
import { ValueCache } from './store/value-cache.js';
import {
  FileStorageBackend,
  InMemoryStorageBackend,
  type StorageBackend,
} from './store/storage-backend.js';
import { discoverInterface, mergeDetails, warmStart, type DeviceDetails } from './discovery.js';
import { InterfaceValues } from './interface-values.js';
import { HubFetcher } from './hub/hub-fetcher.js';
import type { DeviceNode } from './graph.js';
import { ConnectionStateTracker } from './connection/connection-state.js';
import { PingPongTracker } from './connection/ping-pong.js';
import {
  ConnectionRecovery,
  type RecoveryHooks,
  type RecoverySleep,
} from './connection/recovery.js';
import { Scheduler } from './connection/scheduler.js';
import { CallbackRouter } from './callback-router.js';

/** Minimal JSON-RPC client surface the central depends on (injectable for tests). */
export interface JsonRpcClientLike {
  post(
    method: string,
    params?: Record<string, unknown>,
    opts?: { readonly sessionId?: string },
  ): Promise<unknown>;
  close(): Promise<void>;
}

/** WebUI credentials for JSON-RPC name/room metadata. */
export interface CentralCredentials {
  readonly username: string;
  readonly password: string;
}

/** Local callback server binding. */
export interface CallbackConfig {
  readonly host: string;
  readonly port: number;
}

/** Cache directory / toggle. */
export interface CacheConfig {
  readonly dir?: string;
  readonly enabled?: boolean;
}

/** Minimal logger used for the (best-effort) initial-seed debug summary. */
export interface CentralLogger {
  debug(message: string): void;
}

/** Tunable scheduler/recovery intervals (defaults match the prod plan). */
export interface CentralTimings {
  /** Connection-check cadence in ms (prod: 15000). */
  readonly connectionCheckMs?: number;
  /** Cadence of the slow tries to read what could not be read, in ms (prod: 60000). */
  readonly valueRefreshMs?: number;
  /** How long a stop waits for a registration that is under way, in ms (prod: 5000). */
  readonly stopWaitMs?: number;
}

/** Construction options for {@link CentralUnit}. */
export interface CentralUnitOptions {
  readonly centralName: string;
  readonly host: string;
  readonly interfaces: Interface[];
  readonly credentials?: CentralCredentials;
  readonly callback: CallbackConfig;
  readonly cache?: CacheConfig;
  readonly storageBackend?: StorageBackend;
  readonly tls?: boolean;
  readonly timings?: CentralTimings;
  /**
   * Seed each data point's value at start by reading the VALUES paramset of
   * every discovered channel (best-effort). Mirrors aiohomematic: devices show
   * values immediately, before the first CCU push. Defaults to `true`.
   */
  readonly fetchInitialValues?: boolean;
  /** Optional logger for the initial-seed debug summary (defaults to no-op). */
  readonly logger?: CentralLogger;
  /**
   * Override the TCP port per interface (some deployments expose the XML-RPC
   * endpoint on a non-standard port). Falls back to {@link INTERFACE_PORTS}.
   */
  readonly interfacePorts?: Partial<Record<Interface, number>>;

  // --- injectables (tests) ---
  /** Build an {@link InterfaceClient} for an interface (defaults to a real one). */
  readonly makeInterfaceClient?: (iface: Interface) => InterfaceClient;
  /** Inject a JSON-RPC client (defaults to a real {@link JsonRpcClient}). */
  readonly jsonClient?: JsonRpcClientLike;
  /**
   * Base URL of the JSON-RPC endpoint (defaults to `http(s)://<host>`). Tests
   * point it at a fake CCU; the session is managed exactly as in production.
   */
  readonly jsonRpcUrl?: string;
  /** Inject the WebUI HMServer-page transport used for group writes (tests). */
  readonly webUiClient?: WebUiHttp;
  /** Injectable clock. */
  readonly now?: () => number;
  /** Injectable recovery sleep (tests pass a near-immediate stub). */
  readonly recoverySleep?: RecoverySleep;
  /**
   * Injectable TCP reachability probe for an interface id (defaults to opening a
   * real socket to host:interfacePort). Tests inject one targeting the fake
   * CCU's ephemeral port.
   */
  readonly tcpProbe?: (interfaceId: string) => Promise<boolean>;
}

const DEFAULT_CONNECTION_CHECK_MS = 15_000;
const DEFAULT_VALUE_REFRESH_MS = 60_000;
const CONNECTION_CHECK_JOB = 'connection-check';
const VALUE_REFRESH_JOB = 'value-refresh';
const TCP_CHECK_TIMEOUT_MS = 2_000;
/**
 * How long each ping of a check waits. Only when none is answered is the
 * interface lost: a busy CCU may take long for one, and a kept-alive socket may
 * be closed under one. Together as long as a single call may take.
 */
const PING_TIMEOUTS_MS = [10_000, 20_000, 30_000] as const;
/** These always send PONGs: when none comes, the callback does not arrive. */
const PONG_INTERFACES: ReadonlySet<Interface> = new Set([Interface.HMIP_RF, Interface.BIDCOS_RF]);
/**
 * How long after its registration a silent interface that never sent a PONG is
 * registered and read again: it may be quiet, or have forgotten the callback.
 */
const SILENT_RENEWAL_MS = 15 * 60_000;
/** How long a stop waits for a registration that is under way. */
const DEFAULT_STOP_WAIT_MS = 5_000;
/** How long a stop waits for an interface to take the callback back. */
const DEINIT_TIMEOUT_MS = 10_000;
/** The same for a lost one, which most likely does not answer. */
const LOST_DEINIT_TIMEOUT_MS = 2_000;
/** Max concurrent getParamset(VALUES) calls during initial-value seeding. */
const SEED_CONCURRENCY = 8;
const NOOP_LOGGER: CentralLogger = {
  debug: () => {
    /* no-op */
  },
};

const DEVICE_CACHE_FILE = 'device_descriptions';
const PARAMSET_CACHE_FILE = 'paramset_descriptions';

/** What a check found out; `unsure`: it answers, but whether its events arrive is not known. */
type InterfaceHealth = 'up' | 'lost' | 'unsure';

/** Per-interface runtime bundle the central wires together. */
interface InterfaceRuntime {
  readonly iface: Interface;
  readonly interfaceId: string;
  readonly client: InterfaceClient;
  readonly pingPong: PingPongTracker;
  /** Monotonic counter producing unique ping tokens. */
  pingSeq: number;
  /** Reads the values, and knows which could not be read. */
  readonly values: InterfaceValues;
  /** Device and channel addresses the CCU announced that were not looked at yet. */
  readonly announced: Set<string>;
  /** The latest discovery; the next one waits for it, so no device is found twice. */
  discovering: Promise<unknown>;
  /** The central let go of it: whatever is still under way must not register it. */
  released: boolean;
  /** Our callback on the CCU; `lost`: it had it, but the interface went away since. */
  registration: 'none' | 'held' | 'lost';
  /** The latest registration under way; settles, never rejects. */
  registering: Promise<void>;
  /** When the CCU last took the callback (epoch ms). */
  registeredAt: number;
  /** Its devices are in the registry (discovered, or from the cache). */
  discovered: boolean;
  /** A connection-check probe is under way. */
  probing: boolean;
  /** The refresh under way, shared by its callers. */
  refreshing: Promise<boolean> | undefined;
}

/** The default recovery wait: ends early, leaving no timer, when it is aborted. */
const abortableSleep: RecoverySleep = async (ms, signal) => {
  try {
    await delay(ms, undefined, { signal });
  } catch {
    // aborted: the wait is no longer needed
  }
};

/** Snapshot of one interface's connection health. */
export interface ConnectionInfo {
  readonly state: ClientState;
  /** Epoch ms of the latest inbound event on the interface, or `null` when none yet. */
  readonly lastEventAt: number | null;
  readonly callbackAlive: boolean;
}

export class CentralUnit {
  private readonly centralName: string;
  private readonly host: string;
  private readonly interfaces: Interface[];
  private readonly credentials: CentralCredentials | undefined;
  private readonly callbackConfig: CallbackConfig;
  private readonly cacheEnabled: boolean;
  private readonly tls: boolean;
  private readonly now: () => number;
  private readonly connectionCheckMs: number;
  private readonly valueRefreshMs: number;
  private readonly stopWaitMs: number;
  private readonly recoverySleep: RecoverySleep;
  private readonly tcpProbe: (interfaceId: string) => Promise<boolean>;
  private readonly fetchInitialValues: boolean;
  private readonly logger: CentralLogger;

  private readonly makeInterfaceClientFn: (iface: Interface) => InterfaceClient;

  private readonly storageBackend: StorageBackend;
  private readonly deviceCache: DeviceDescriptionCache;
  private readonly paramsetCache: ParamsetDescriptionCache;
  private readonly valueCache = new ValueCache();
  private readonly registryStore = new DeviceRegistry();
  private readonly bus = new EventBus();
  private readonly connectionState: ConnectionStateTracker;
  private readonly scheduler = new Scheduler();

  private readonly runtimes = new Map<string, InterfaceRuntime>();
  private readonly ifaceById = new Map<string, Interface>();
  private jsonClient: JsonRpcClientLike | undefined;
  private session: SessionManager | undefined;
  private webUi: WebUiHttp | undefined;
  private callbackServer: CallbackServer | undefined;
  private router: CallbackRouter | undefined;
  private recovery: ConnectionRecovery | undefined;
  private details: DeviceDetails | undefined;
  private started = false;
  /** Counts starts and stops, so an unfinished start knows it was overtaken. */
  private run = 0;
  /** The latest start; a following one waits until it is unwound. */
  private starting: Promise<void> = Promise.resolve();
  /** The latest stop; a following start waits for it. */
  private stopping: Promise<void> = Promise.resolve();
  private releasing: Promise<void> | undefined;

  public constructor(private readonly options: CentralUnitOptions) {
    this.centralName = options.centralName;
    this.host = options.host;
    this.interfaces = [...options.interfaces];
    this.credentials = options.credentials;
    this.callbackConfig = options.callback;
    this.cacheEnabled = options.cache?.enabled ?? true;
    this.tls = options.tls ?? false;
    this.now = options.now ?? Date.now;
    this.connectionCheckMs = options.timings?.connectionCheckMs ?? DEFAULT_CONNECTION_CHECK_MS;
    this.valueRefreshMs = options.timings?.valueRefreshMs ?? DEFAULT_VALUE_REFRESH_MS;
    this.stopWaitMs = options.timings?.stopWaitMs ?? DEFAULT_STOP_WAIT_MS;
    this.recoverySleep = options.recoverySleep ?? abortableSleep;
    this.tcpProbe = options.tcpProbe ?? ((id) => this.defaultTcpCheck(id));
    this.fetchInitialValues = options.fetchInitialValues ?? true;
    this.logger = options.logger ?? NOOP_LOGGER;
    this.makeInterfaceClientFn =
      options.makeInterfaceClient ?? ((iface) => this.buildRealInterfaceClient(iface));

    this.storageBackend = options.storageBackend ?? this.buildDefaultStorageBackend();
    this.deviceCache = new DeviceDescriptionCache(this.storageBackend, DEVICE_CACHE_FILE);
    this.paramsetCache = new ParamsetDescriptionCache(this.storageBackend, PARAMSET_CACHE_FILE);
    this.connectionState = new ConnectionStateTracker({ eventBus: this.bus, now: this.now });
  }

  // --- public read surface (Phase 3) ---------------------------------------

  /** The immutable device registry. */
  public get registry(): DeviceRegistry {
    return this.registryStore;
  }

  /** The typed event bus. */
  public get eventBus(): EventBus {
    return this.bus;
  }

  /** A snapshot of all known devices. */
  public devices(): DeviceNode[] {
    return this.registryStore.getAll();
  }

  /** The bound callback-server port (0 until {@link start} binds it). */
  public get callbackPort(): number {
    return this.callbackServer?.port ?? this.callbackConfig.port;
  }

  /** Latest cached value for a data point, or `undefined`. */
  public getValue(dpk: DataPointKey): unknown {
    return this.valueCache.get(dpk)?.value;
  }

  /**
   * Latest cached value + the time it was recorded, or `undefined` if the data
   * point has no value yet. Lets the facade backfill data points it builds after
   * start (e.g. seeded initial values published before the facade subscribed).
   */
  public getValueEntry(
    dpk: DataPointKey,
  ): { readonly value: unknown; readonly at: number } | undefined {
    return this.valueCache.get(dpk);
  }

  /**
   * Write a value back to the CCU. VALUES paramset routes to `setValue`; MASTER
   * routes to a single-parameter `putParamset`. Throws if the dpk's interface is
   * unknown.
   */
  public async setValue(dpk: DataPointKey, value: XmlRpcValue): Promise<void> {
    const runtime = this.runtimes.get(dpk.interfaceId);
    if (runtime === undefined) {
      throw new Error(`setValue: unknown interface "${dpk.interfaceId}"`);
    }
    if (dpk.paramsetKey === (ParamsetKey.MASTER as string)) {
      await runtime.client.putParamset(dpk.channelAddress, ParamsetKey.MASTER, {
        [dpk.parameter]: value,
      });
      return;
    }
    await runtime.client.setValue(dpk.channelAddress, dpk.parameter, value);
  }

  // --- hub surface (Phase 5) ------------------------------------------------

  /**
   * Build a {@link HubFetcher} bound to the central's JSON-RPC client and a lazy
   * session-id getter, or `undefined` when no JSON-RPC client is available (no
   * credentials → no WebUI access). INTERNAL: the facade uses it to expose the
   * hub (system variables, programs, rooms/functions); it is not part of the
   * published surface. The session id is read lazily through the
   * {@link SessionManager} so it tracks renews; with an injected `jsonClient`
   * (tests) there is no SessionManager and the getter yields `undefined`, which
   * is fine for clients that do not require a session.
   */
  public getHubFetcher(): HubFetcher | undefined {
    if (this.jsonClient === undefined) return undefined;
    const session = this.session;
    if (session === undefined) {
      return new HubFetcher({ client: this.jsonClient, getSessionId: () => undefined });
    }
    return new HubFetcher({
      client: session.boundClient(),
      getSessionId: () => session.ensureSession(),
    });
  }

  // --- management surface -------------------------------------------------

  /**
   * Build the {@link CcuManagement} bound to this central's interface clients and
   * (when credentialed) its JSON-RPC client. The session id is ensured per call
   * through the {@link SessionManager}, so renews apply. INTERNAL: the facade
   * exposes it; it is not part of the published surface.
   */
  public getManagement(): CcuManagement {
    return new CcuManagement({
      json: this.session !== undefined ? this.session.boundClient() : this.jsonClient,
      webUi: this.webUi,
      getSessionId: () =>
        this.session !== undefined ? this.session.ensureSession() : Promise.resolve(undefined),
      interfaceClient: (iface) => {
        for (const runtime of this.runtimes.values()) {
          if (runtime.iface === iface) return runtime.client;
        }
        return undefined;
      },
      configuredInterfaces: () => this.interfaces,
    });
  }

  /**
   * Remove a device from the interface owning it, routing by `interfaceId`.
   * Throws if the interface is unknown.
   */
  public async deleteDevice(interfaceId: string, address: string, flags: number): Promise<void> {
    await this.clientFor(interfaceId).deleteDevice(address, flags);
  }

  // --- config surface (Phase 3, Task 7) -------------------------------------

  /**
   * Read the discovered paramset DESCRIPTION (the spec — types, ranges, flags)
   * for a channel + paramset key from the in-memory {@link ParamsetDescriptionCache}.
   * Returns `undefined` if the paramset has not been discovered. This is the
   * metadata used to render a device-configuration UI; it never touches the wire.
   */
  public getParamsetSpec(
    interfaceId: string,
    channelAddress: string,
    paramsetKey: ParamsetKey | string,
  ): Record<string, ParameterData> | undefined {
    return this.paramsetCache.getParamset(interfaceId, channelAddress, String(paramsetKey));
  }

  /**
   * Read the live VALUES of a paramset from the CCU, routing to the right
   * {@link InterfaceClient} by `interfaceId`. Throws if the interface is unknown.
   */
  public async readParamset(
    interfaceId: string,
    channelAddress: string,
    paramsetKey: ParamsetKey | string,
  ): Promise<Record<string, unknown>> {
    const client = this.clientFor(interfaceId);
    return client.getParamset(channelAddress, paramsetKey);
  }

  /**
   * Write a whole paramset to the CCU in one call, routing to the right
   * {@link InterfaceClient} by `interfaceId`. Throws if the interface is unknown.
   */
  public async writeParamset(
    interfaceId: string,
    channelAddress: string,
    paramsetKey: ParamsetKey | string,
    values: Record<string, XmlRpcValue>,
  ): Promise<void> {
    const client = this.clientFor(interfaceId);
    await client.putParamset(channelAddress, paramsetKey, values);
  }

  /**
   * Trigger a firmware update for a device, routing to the right
   * {@link InterfaceClient} by `interfaceId`. Throws if the interface is unknown.
   */
  public async installFirmware(interfaceId: string, deviceAddress: string): Promise<void> {
    const client = this.clientFor(interfaceId);
    await client.installFirmware(deviceAddress);
  }

  /**
   * What the connection tracker knows about one interface: its state, the time
   * of the latest inbound event of ANY kind (`ConnectionStateTracker.recordEvent`,
   * called by the callback router for every event), and whether the callback
   * channel is considered alive (`isCallbackAlive`: true until the silence
   * exceeds the warn interval, or before the first event). Read only.
   */
  public getConnectionInfo(interfaceId: string): ConnectionInfo {
    return {
      state: this.connectionState.getState(interfaceId),
      lastEventAt: this.connectionState.getLastEventAt(interfaceId) ?? null,
      callbackAlive: this.connectionState.isCallbackAlive(interfaceId),
    };
  }

  /** XML-RPC `getLinks(channelAddress, flags)`, routed by interface id. */
  public async getLinks(
    interfaceId: string,
    channelAddress: string,
    flags: number,
  ): Promise<XmlRpcValue> {
    return this.clientFor(interfaceId).getLinks(channelAddress, flags);
  }

  /** XML-RPC `getMetadata(address, dataId)`, routed by interface id. */
  public async getMetadata(
    interfaceId: string,
    address: string,
    dataId: string,
  ): Promise<XmlRpcValue> {
    return this.clientFor(interfaceId).getMetadata(address, dataId);
  }

  /**
   * XML-RPC `reportValueUsage(channelAddress, valueId, refCounter)`, routed by
   * interface id. `true` when the interface accepted the counter.
   */
  public async reportValueUsage(
    interfaceId: string,
    channelAddress: string,
    valueId: string,
    refCounter: number,
  ): Promise<boolean> {
    return this.clientFor(interfaceId).reportValueUsage(channelAddress, valueId, refCounter);
  }

  /** XML-RPC `addLink(sender, receiver, name, description)`, routed by interface id. */
  public async addLink(
    interfaceId: string,
    sender: string,
    receiver: string,
    name: string,
    description: string,
  ): Promise<void> {
    await this.clientFor(interfaceId).addLink(sender, receiver, name, description);
  }

  /** XML-RPC `removeLink(sender, receiver)`, routed by interface id. */
  public async removeLink(interfaceId: string, sender: string, receiver: string): Promise<void> {
    await this.clientFor(interfaceId).removeLink(sender, receiver);
  }

  /** Resolve the {@link InterfaceClient} bound to `interfaceId`, or throw. */
  private clientFor(interfaceId: string): InterfaceClient {
    const runtime = this.runtimes.get(interfaceId);
    if (runtime === undefined) {
      throw new Error(`unknown interface "${interfaceId}"`);
    }
    return runtime.client;
  }

  // --- lifecycle ------------------------------------------------------------

  /**
   * Start the central: load caches, connect the interfaces, discover, read the
   * values, schedule, ready. Goes on with the interfaces that answer; the others
   * are handed to the recovery. Rejects, with everything it opened released, when
   * none answers.
   */
  public async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    this.run += 1;
    this.starting = this.startRun(this.run, this.starting);
    await this.starting;
  }

  private async startRun(run: number, previous: Promise<void>): Promise<void> {
    // An earlier start that was stopped half-way still holds the callback port.
    await previous.catch(() => undefined);
    await this.stopping;
    try {
      const silent = await this.open(run);
      await this.bus.publish({ type: 'ready' });
      for (const runtime of silent) void this.recover(runtime, 'no answer at start');
      for (const runtime of this.runtimes.values()) void runtime.values.retryUnread();
    } catch (error: unknown) {
      if (this.run === run) this.started = false;
      await this.release();
      throw error;
    }
  }

  /** Bring everything up; resolves the interfaces that did not answer. */
  private async open(run: number): Promise<InterfaceRuntime[]> {
    const cacheLoaded = await this.loadCaches();
    this.assertCurrent(run);

    this.buildRuntimes();
    this.buildJsonRpc();
    await this.startCallbackServer();
    this.assertCurrent(run);
    this.buildRecovery();
    this.buildRouter();

    const runtimes = [...this.runtimes.values()];
    const failures = new Map<InterfaceRuntime, Error>();
    let tell = (): void => undefined;
    const up = new Promise<'another is up'>((resolve) => {
      tell = () => resolve('another is up');
    });
    await Promise.all(
      runtimes.map(async (runtime) => {
        try {
          await this.connectInterface(runtime, { up, tell });
        } catch (error: unknown) {
          failures.set(runtime, toError(error));
        }
      }),
    );
    this.assertCurrent(run);

    if (cacheLoaded) await this.rebuildFromCache();
    await this.runFullDiscovery(runtimes, failures);
    this.assertCurrent(run);

    const connected = runtimes.filter((runtime) => !failures.has(runtime));
    const [firstFailure] = failures.values();
    if (connected.length === 0 && firstFailure !== undefined) throw firstFailure;

    await Promise.all(connected.map((runtime) => this.tryAddAnnounced(runtime)));
    if (this.fetchInitialValues) await this.seedInitialValues(connected);
    this.assertCurrent(run);

    for (const runtime of connected) {
      // A device added before this point is not read by its announcement.
      if (this.fetchInitialValues) runtime.values.queueAllMissing();
      this.connectionState.setState(runtime.interfaceId, ClientState.CONNECTED);
    }
    this.registerSchedulerJobs();
    this.scheduler.start();
    return [...failures.keys()];
  }

  private assertCurrent(run: number): void {
    if (this.run !== run) throw new NoConnectionError('stopped while starting');
  }

  /** Stop the central: persist caches, tear down transport + server + session. */
  public async stop(): Promise<void> {
    if (!this.started) return;
    this.started = false;
    this.run += 1;

    this.scheduler.stop();
    this.recovery?.stop();
    const stopping = this.saveAndRelease();
    this.stopping = stopping.catch(() => undefined);
    await stopping;
  }

  private async saveAndRelease(): Promise<void> {
    try {
      await this.saveCaches();
    } finally {
      await this.release();
      this.bus.clear();
    }
  }

  /** Close everything a start opened; a stop and the start it overtook share the run. */
  private release(): Promise<void> {
    this.releasing ??= this.releaseAll().finally(() => {
      this.releasing = undefined;
    });
    return this.releasing;
  }

  /**
   * Take the callback back, first waiting (not for ever) for a registration that
   * is under way: nobody could take that one back later without risking the
   * registration of a newer start.
   */
  private async deregister(runtime: InterfaceRuntime): Promise<void> {
    runtime.released = true;
    runtime.values.stop();
    this.connectionState.setState(runtime.interfaceId, ClientState.DISCONNECTED);
    await within(runtime.registering, this.stopWaitMs);
    if (runtime.registration === 'none') return;
    try {
      await runtime.client.deinitProxy(
        runtime.registration === 'held' ? DEINIT_TIMEOUT_MS : LOST_DEINIT_TIMEOUT_MS,
      );
    } catch {
      // best-effort teardown
    }
  }

  /**
   * Close everything a start opened, however far it got. Values and devices go
   * too: a later start must not serve what was read before it.
   */
  private async releaseAll(): Promise<void> {
    this.scheduler.stop();
    this.recovery?.stop();

    await Promise.all([...this.runtimes.values()].map((runtime) => this.deregister(runtime)));

    try {
      await this.session?.logout();
    } catch {
      // best-effort logout
    }
    await this.jsonClient?.close();
    await this.callbackServer?.stop();

    this.runtimes.clear();
    this.ifaceById.clear();
    this.registryStore.clear();
    this.valueCache.clear();
    this.session = undefined;
    this.jsonClient = undefined;
    this.webUi = undefined;
    this.callbackServer = undefined;
    this.router = undefined;
    this.recovery = undefined;
    this.details = undefined;
  }

  // --- construction helpers -------------------------------------------------

  private buildDefaultStorageBackend(): StorageBackend {
    const dir = this.options.cache?.dir;
    if (!this.cacheEnabled || dir === undefined) {
      return new InMemoryStorageBackend();
    }
    return new FileStorageBackend({ dir, centralName: this.centralName });
  }

  /** Resolve the XML-RPC port for an interface (override → TLS/plain default). */
  private portFor(iface: Interface): number {
    const override = this.options.interfacePorts?.[iface];
    if (override !== undefined) return override;
    return this.tls ? INTERFACE_PORTS[iface].tls : INTERFACE_PORTS[iface].nonTls;
  }

  private buildRealInterfaceClient(iface: Interface): InterfaceClient {
    const auth =
      this.credentials === undefined
        ? undefined
        : { username: this.credentials.username, password: this.credentials.password };
    const tls = this.tls;
    const port = this.portFor(iface);
    // VirtualDevices serves XML-RPC at the `/groups` path; others at root.
    const path = INTERFACE_REMOTE_PATH[iface];
    return new InterfaceClient({
      centralName: this.centralName,
      interface: iface,
      host: this.host,
      port,
      tls,
      ...(path !== undefined ? { path } : {}),
      ...(auth !== undefined ? { auth } : {}),
      callbackUrlProvider: () => this.callbackUrl(),
    });
  }

  private callbackUrl(): string {
    const port = this.callbackServer?.port ?? this.callbackConfig.port;
    return `http://${this.callbackConfig.host}:${port}`;
  }

  private buildRuntimes(): void {
    for (const iface of this.interfaces) {
      const client = this.makeInterfaceClientFn(iface);
      const interfaceId = client.interfaceId;
      const pingPong = new PingPongTracker({ now: this.now });
      const values = new InterfaceValues({
        interfaceId,
        client,
        registry: this.registryStore,
        valueCache: this.valueCache,
        eventBus: this.bus,
        now: this.now,
        sleep: this.recoverySleep,
        answers: async () => this.pingInterface(this.requireRuntime(interfaceId)),
      });
      this.runtimes.set(interfaceId, {
        iface,
        interfaceId,
        client,
        pingPong,
        pingSeq: 0,
        values,
        announced: new Set(),
        discovering: Promise.resolve(),
        released: false,
        registration: 'none',
        registering: Promise.resolve(),
        registeredAt: this.now(),
        discovered: false,
        probing: false,
        refreshing: undefined,
      });
      this.ifaceById.set(interfaceId, iface);
    }
  }

  private buildJsonRpc(): void {
    if (this.credentials === undefined) return;
    if (this.options.jsonClient !== undefined) {
      this.jsonClient = this.options.jsonClient;
      this.webUi = this.options.webUiClient;
    } else {
      const scheme = this.tls ? 'https' : 'http';
      const client = new JsonRpcClient({
        url: this.options.jsonRpcUrl ?? `${scheme}://${this.host}`,
      });
      this.jsonClient = client;
      this.webUi =
        this.options.webUiClient ?? new WebUiHttpClient({ url: `${scheme}://${this.host}` });
      this.session = new SessionManager({
        client,
        username: this.credentials.username,
        password: this.credentials.password,
        now: this.now,
      });
    }
  }

  private async startCallbackServer(): Promise<void> {
    this.callbackServer = new CallbackServer({
      host: this.callbackConfig.host,
      port: this.callbackConfig.port,
      onEvent: (event: RawCallbackEvent): void => {
        // The HTTP handler is sync; routing is fire-and-forget with the bus's
        // own error isolation handling any rejection downstream.
        void this.routeEvent(event);
      },
    });
    await this.callbackServer.start();
  }

  private buildRouter(): void {
    this.router = new CallbackRouter({
      eventBus: this.bus,
      valueCache: this.valueCache,
      registry: this.registryStore,
      connectionState: this.connectionState,
      pingPongFor: (id) => this.runtimes.get(id)?.pingPong,
      now: this.now,
      hooks: {
        onNewDevices: (id, addresses) => this.onNewDevices(id, addresses),
        onUpdateDevice: (id, address) =>
          this.discoverInTurn(id, () => this.reDiscoverDevice(id, address)),
        onDeviceRemoved: (id, address) => this.runtimes.get(id)?.values.forgetDevice(address),
        onReaddDevices: async (id, addresses) => {
          await this.discoverInTurn(id, async () => {
            await this.discoverAddresses(id, addresses, true);
          });
          await this.readNew(id, addresses);
        },
      },
    });
  }

  private buildRecovery(): void {
    const hooks: RecoveryHooks = {
      tcpCheck: (id) => this.tcpCheck(id),
      rpcCheck: (id) => this.rpcCheck(id),
      doReconnect: (id) => this.doReconnect(id),
      reloadData: (id) => this.reloadData(id),
      hasExistingClient: (id) => this.runtimes.has(id),
      restored: (id) => this.onRestored(id),
      gaveUp: (id) =>
        this.connectionState.setState(id, ClientState.FAILED, 'recovery failed, still trying'),
      attemptFailed: (id, error) =>
        this.logger.debug(`recovery of ${id} failed, trying again: ${String(error)}`),
    };
    this.recovery = new ConnectionRecovery({
      eventBus: this.bus,
      sleep: this.recoverySleep,
      now: this.now,
      hooks,
    });
  }

  private async routeEvent(event: RawCallbackEvent): Promise<void> {
    if (this.router === undefined) return;
    try {
      await this.router.route(event);
    } catch {
      // Router/discovery errors are isolated; a bad push must not crash the
      // server. The connection-check loop will surface persistent problems.
    }
  }

  // --- caches ---------------------------------------------------------------

  /** Load both caches; returns true if a non-empty warm start is possible. */
  private async loadCaches(): Promise<boolean> {
    if (!this.cacheEnabled) return false;
    const deviceResult = await this.deviceCache.load();
    const paramsetResult = await this.paramsetCache.load();
    return this.canWarmStart(deviceResult, paramsetResult);
  }

  private canWarmStart(deviceResult: LoadResult, paramsetResult: LoadResult): boolean {
    if (deviceResult !== 'loaded' || paramsetResult !== 'loaded') return false;
    // Non-empty: at least one interface has cached descriptions.
    return this.deviceCache.getAllInterfaces().length > 0;
  }

  private async saveCaches(): Promise<void> {
    if (!this.cacheEnabled) return;
    await this.deviceCache.saveIfChanged();
    await this.paramsetCache.saveIfChanged();
  }

  // --- discovery ------------------------------------------------------------

  /** Warm path: rebuild the devices of every cached interface without any RPC. */
  private async rebuildFromCache(): Promise<void> {
    for (const runtime of this.runtimes.values()) {
      const nodes = warmStart({
        interfaceId: runtime.interfaceId,
        deviceCache: this.deviceCache,
        paramsetCache: this.paramsetCache,
      });
      // Not in the cache: it never answered while the cache was written.
      if (nodes.length === 0) continue;
      runtime.discovered = true;
      this.upsertNodes(nodes);
      await this.publishCreated(nodes);
    }
  }

  /**
   * Cold path: run full discovery (paramsets + JSON-RPC details) for each
   * interface that answers and is not known yet. One that goes away meanwhile
   * joins `failures`.
   */
  private async runFullDiscovery(
    runtimes: readonly InterfaceRuntime[],
    failures: Map<InterfaceRuntime, Error>,
  ): Promise<void> {
    const unknown = runtimes.filter((runtime) => !runtime.discovered && !failures.has(runtime));
    if (unknown.length === 0) return;
    this.details = await this.fetchDetails();
    for (const runtime of unknown) {
      try {
        await this.discoverInTurn(runtime.interfaceId, async () => {
          await this.publishCreated(await this.discoverAll(runtime));
        });
      } catch (error: unknown) {
        failures.set(runtime, toError(error));
      }
    }
  }

  /** Discover every device of one interface; a half-done discovery is not kept. */
  private async discoverAll(runtime: InterfaceRuntime): Promise<readonly DeviceNode[]> {
    try {
      const nodes = await discoverInterface({
        source: runtime.client,
        deviceCache: this.deviceCache,
        paramsetCache: this.paramsetCache,
        ...(this.details !== undefined ? { details: this.details } : {}),
      });
      this.assertNotReleased(runtime);
      runtime.discovered = true;
      this.upsertNodes(nodes);
      return nodes;
    } catch (error: unknown) {
      this.deviceCache.removeInterface(runtime.interfaceId);
      this.paramsetCache.removeInterface(runtime.interfaceId);
      throw error;
    }
  }

  /**
   * Best-effort: seed each data point's value at start by reading the VALUES
   * paramset of every discovered channel that has at least one VALUES parameter.
   * Updates the {@link ValueCache} and publishes a `valueReceived` central event
   * per (parameter, value) so the value flows through the normal routing path
   * (facade/data points update automatically). Per-channel failures are caught
   * and skipped (a channel may not support getParamset VALUES); start() never
   * throws because of seeding. Runs with bounded concurrency to avoid flooding
   * the CCU with hundreds of simultaneous calls.
   */
  private async seedInitialValues(runtimes: readonly InterfaceRuntime[]): Promise<void> {
    const tasks = runtimes.flatMap(({ values }) => values.seedTasks());
    const seeded = await runBounded(tasks, SEED_CONCURRENCY);
    if (seeded > 0) {
      this.logger.debug(`seeded ${seeded} initial value(s) from VALUES paramsets`);
    }
  }

  /** Fetch (and cache) the JSON-RPC name/room/function details, if credentialed. */
  private async fetchDetails(): Promise<DeviceDetails | undefined> {
    if (this.jsonClient === undefined) return undefined;
    try {
      if (this.session === undefined) return await mergeDetails(this.jsonClient);
      const sessionId = await this.session.ensureSession();
      return await mergeDetails(this.session.boundClient(), sessionId);
    } catch {
      // Details are best-effort metadata; discovery proceeds without them.
      return undefined;
    }
  }

  /**
   * Re-read the WebUI names, rooms and functions and keep them for later
   * discoveries. Resolves `undefined` (and keeps the previous snapshot) when
   * there is no WebUI login or the read failed.
   */
  public async refreshDetails(): Promise<DeviceDetails | undefined> {
    const fresh = await this.fetchDetails();
    if (fresh !== undefined) this.details = fresh;
    return fresh;
  }

  /** Run one discovery of an interface at a time, in the order they were asked for. */
  private async discoverInTurn(interfaceId: string, discover: () => Promise<void>): Promise<void> {
    const runtime = this.runtimes.get(interfaceId);
    if (runtime === undefined) return;
    const turn = runtime.discovering.then(discover);
    runtime.discovering = turn.catch(() => undefined);
    await turn;
  }

  /**
   * The CCU announces devices: a new one, but also every device after each
   * registration, because we answer its `listDevices` with an empty list.
   */
  private async onNewDevices(interfaceId: string, addresses: readonly string[]): Promise<void> {
    const runtime = this.runtimes.get(interfaceId);
    if (runtime === undefined) return;
    for (const address of addresses) runtime.announced.add(address);
    // Until its devices are known, new and known cannot be told apart.
    if (!runtime.discovered) return;
    await this.readNew(interfaceId, await this.addAnnounced(runtime));
  }

  /** Read devices that came while the interface is up; one that is not reads all when it is back. */
  private async readNew(interfaceId: string, addresses: readonly string[]): Promise<void> {
    const runtime = this.runtimes.get(interfaceId);
    if (runtime === undefined || addresses.length === 0 || !this.fetchInitialValues) return;
    if (this.connectionState.getState(interfaceId) !== ClientState.CONNECTED) return;
    await runtime.values.readNew(new Set(addresses.map(deviceAddressOf)));
  }

  /** Discover the announced devices that are not known, and resolve them; the known cost nothing. */
  private async addAnnounced(runtime: InterfaceRuntime): Promise<readonly string[]> {
    let added: readonly string[] = [];
    await this.discoverInTurn(runtime.interfaceId, async () => {
      const announced = [...runtime.announced];
      runtime.announced.clear();
      const fresh = announced.filter(
        (address) =>
          this.registryStore.get(address) === undefined &&
          this.registryStore.getChannel(address) === undefined,
      );
      if (fresh.length === 0) return;
      const devices = [...new Set(fresh.map(deviceAddressOf))];
      const isKnown = (address: string): boolean => this.registryStore.get(address) !== undefined;
      try {
        const unknown = devices.filter((address) => !isKnown(address));
        // A known device with a channel it did not have is updated, not added.
        for (const address of devices.filter(isKnown)) {
          await this.reDiscoverDevice(runtime.interfaceId, address);
        }
        if (unknown.length === 0) return;
        const nodes = await this.discoverAddresses(runtime.interfaceId, unknown, true);
        added = nodes.map(({ address }) => address);
      } catch (error: unknown) {
        // Looked at again with the next announcement or registration.
        for (const address of fresh) runtime.announced.add(address);
        throw error;
      }
    });
    return added;
  }

  /** A new device that cannot be read does not hold up the known ones. */
  private async tryAddAnnounced(runtime: InterfaceRuntime): Promise<void> {
    try {
      await this.addAnnounced(runtime);
    } catch (error: unknown) {
      this.logger.debug(`new devices of ${runtime.interfaceId} not read: ${String(error)}`);
    }
  }

  /**
   * Incrementally (re-)discover a set of device addresses on an interface. Used
   * by `newDevices` / `replaceDevice` / `readdedDevice` / `updateDevice`. Fetches
   * the paramset descriptions of these devices only, and re-emits their nodes.
   */
  private async discoverAddresses(
    interfaceId: string,
    addresses: readonly string[],
    publish: boolean,
  ): Promise<readonly DeviceNode[]> {
    const runtime = this.runtimes.get(interfaceId);
    if (runtime === undefined) return [];
    // The start-time snapshot predates a device that was just paired: re-read it.
    if (publish) await this.refreshDetails();
    const wanted = new Set(addresses.map((a) => deviceAddressOf(a)));
    const nodes = await discoverInterface({
      source: runtime.client,
      deviceCache: this.deviceCache,
      paramsetCache: this.paramsetCache,
      only: wanted,
      ...(this.details !== undefined ? { details: this.details } : {}),
    });
    this.assertNotReleased(runtime);
    const touched = nodes.filter((node) => wanted.has(node.address));
    this.upsertNodes(touched);
    if (publish) {
      for (const node of touched) {
        await this.bus.publish({ type: 'deviceAdded', address: node.address });
      }
      await this.publishCreated(touched);
    }
    return touched;
  }

  /** Re-discover a single device after an `updateDevice` hint. */
  private async reDiscoverDevice(interfaceId: string, address: string): Promise<void> {
    const deviceAddress = deviceAddressOf(address);
    this.deviceCache.removeDevice(interfaceId, deviceAddress);
    this.paramsetCache.removeDevice(interfaceId, deviceAddress);
    const wasKnown = this.registryStore.get(deviceAddress) !== undefined;
    const touched = await this.discoverAddresses(interfaceId, [deviceAddress], false);
    // Announce only a KNOWN device the CCU still lists (the registry never drops
    // nodes, so it cannot tell). A new device arrives through `newDevices` /
    // `deviceAdded`; a device the CCU dropped refreshed nothing.
    if (touched.length === 0) {
      this.logger.debug(`updateDevice ${deviceAddress}: not listed by the CCU, no deviceUpdated`);
      return;
    }
    if (!wasKnown) {
      this.logger.debug(`updateDevice ${deviceAddress}: not known before, left to newDevices`);
      return;
    }
    await this.bus.publish({ type: 'deviceUpdated', address: deviceAddress });
  }

  private upsertNodes(nodes: readonly DeviceNode[]): void {
    for (const node of nodes) {
      this.registryStore.upsert(node);
    }
  }

  private async publishCreated(nodes: readonly DeviceNode[]): Promise<void> {
    if (nodes.length === 0) return;
    await this.bus.publish({ type: 'devicesCreated', addresses: nodes.map((n) => n.address) });
  }

  // --- scheduler / health ---------------------------------------------------

  private registerSchedulerJobs(): void {
    this.scheduler.add({
      name: CONNECTION_CHECK_JOB,
      intervalMs: this.connectionCheckMs,
      run: () => this.connectionCheck(),
    });
    this.scheduler.add({
      name: VALUE_REFRESH_JOB,
      intervalMs: this.valueRefreshMs,
      run: () => this.refreshUnread(),
    });
  }

  /** One slow try, on every connected interface, to read what could not be read. */
  public async refreshUnread(): Promise<void> {
    await Promise.all(
      [...this.runtimes.values()]
        .filter(({ interfaceId }) => this.recovery?.isRecovering(interfaceId) !== true)
        .map(({ values }) => values.tryUnread()),
    );
  }

  /**
   * One connection-check pass over all interfaces at once, each on its own: ping
   * it (recording the token), verify callback liveness and, on a detected loss,
   * recover it. An interface that is still being probed or recovered is left to
   * that. Resolves when every interface is through, recovery included.
   */
  public async connectionCheck(): Promise<void> {
    await Promise.all([...this.runtimes.values()].map((runtime) => this.checkInterface(runtime)));
  }

  private async checkInterface(runtime: InterfaceRuntime): Promise<void> {
    if (runtime.probing || this.recovery?.isRecovering(runtime.interfaceId) === true) return;
    runtime.probing = true;
    let health: InterfaceHealth;
    try {
      health = await this.probeInterface(runtime);
    } finally {
      runtime.probing = false;
    }
    if (health === 'lost') await this.recover(runtime, 'loss detected');
    // Told as lost only when this fails.
    if (health === 'unsure') await this.refreshRuntime(runtime);
  }

  /** Ping + liveness probe for one interface. */
  private async probeInterface(runtime: InterfaceRuntime): Promise<InterfaceHealth> {
    // It answers pings but sends nothing: it restarted and forgot the callback.
    if (runtime.pingPong.isUnheard()) return 'lost';
    runtime.pingPong.beginCheck();
    const answers = await this.pingInterface(runtime);
    if (answers) runtime.pingPong.handleCheckAnswered();
    if (!answers) return 'lost';
    const silent = runtime.pingPong.isSilent();
    if (!runtime.pingPong.sendsPongs && !PONG_INTERFACES.has(runtime.iface)) {
      // Without PONGs a quiet interface and a forgotten callback look the same.
      const due = this.now() - runtime.registeredAt >= SILENT_RENEWAL_MS;
      return silent && due ? 'unsure' : 'up';
    }
    const callbackAlive = this.connectionState.isCallbackAlive(runtime.interfaceId);
    return !callbackAlive || silent || runtime.pingPong.isMismatch() ? 'lost' : 'up';
  }

  /** Whether the interface answers one of a few pings, each given more time. */
  private async pingInterface(runtime: InterfaceRuntime): Promise<boolean> {
    for (const timeoutMs of PING_TIMEOUTS_MS) {
      if (runtime.released) return false;
      if (await this.pingOnce(runtime, timeoutMs)) return true;
    }
    return false;
  }

  private async pingOnce(runtime: InterfaceRuntime, timeoutMs: number): Promise<boolean> {
    // The token MUST be the exact callerId sent to the CCU: the CCU echoes it
    // back verbatim as the PONG event's value, which the router reconciles
    // against the recorded token. Recording the bare seq while sending
    // `${interfaceId}#${seq}` would make every pong "unknown" → a false loss.
    const token = `${runtime.interfaceId}#${runtime.pingSeq++}`;
    runtime.pingPong.handleSendPing(token);
    try {
      return await runtime.client.ping(token, timeoutMs);
    } catch {
      return false;
    }
  }

  /** Tell an interface as lost and recover it; {@link onRestored} tells it back. */
  private async recover(runtime: InterfaceRuntime, reason: string): Promise<void> {
    const { interfaceId } = runtime;
    // Stopped (or started anew) while the loss was being found out.
    if (this.recovery === undefined || this.runtimes.get(interfaceId) !== runtime) return;
    if (runtime.registration === 'held') runtime.registration = 'lost';
    runtime.values.endRetries();
    this.connectionState.setState(interfaceId, ClientState.RECONNECTING, reason);
    await this.recovery.recover(interfaceId);
  }

  /** The interface is registered and its values were read: tell it, unless it never was away. */
  private onRestored(interfaceId: string): void {
    if (this.connectionState.getState(interfaceId) !== ClientState.CONNECTED) {
      this.connectionState.setState(interfaceId, ClientState.CONNECTED, 'recovered');
    }
    void this.runtimes.get(interfaceId)?.values.retryUnread();
  }

  /** Whether the interface is one of the configured ones. */
  public hasInterface(iface: Interface): boolean {
    return this.interfaces.includes(iface);
  }

  /**
   * Ping an interface, register the callback again and re-read its values, now.
   * Resolves `false` when any of it failed; an interface that is not up after it
   * is told as lost and recovered. Calls made meanwhile share the run.
   */
  public async refreshInterface(iface: Interface): Promise<boolean> {
    const runtime = [...this.runtimes.values()].find((candidate) => candidate.iface === iface);
    if (runtime === undefined) throw new Error(`refreshInterface: "${iface}" is not running`);
    return this.refreshRuntime(runtime);
  }

  /** {@link refreshInterface}: one run at a time, shared by its callers. */
  private refreshRuntime(runtime: InterfaceRuntime): Promise<boolean> {
    runtime.refreshing ??= this.refresh(runtime).finally(() => {
      runtime.refreshing = undefined;
    });
    return runtime.refreshing;
  }

  private async refresh(runtime: InterfaceRuntime): Promise<boolean> {
    const { recovery } = this;
    if (recovery === undefined) return false;
    try {
      if (await this.pingInterface(runtime)) return await recovery.bringUp(runtime.interfaceId);
    } catch (error: unknown) {
      this.logger.debug(`refresh of ${runtime.interfaceId} failed: ${String(error)}`);
    }
    if (!recovery.isRecovering(runtime.interfaceId)) void this.recover(runtime, 'refresh failed');
    return false;
  }

  /** The values of the connected interfaces that could not be read (yet). */
  public unreadValues(): DataPointKey[] {
    return [...this.runtimes.values()].flatMap(({ values }) => values.unreadValues());
  }

  /** The state of every configured interface, in the configured order. */
  public connections(): Array<{ readonly interfaceId: string; readonly state: ClientState }> {
    return [...this.runtimes.keys()].map((interfaceId) => ({
      interfaceId,
      state: this.connectionState.getState(interfaceId),
    }));
  }

  // --- recovery hooks -------------------------------------------------------

  private tcpCheck(interfaceId: string): Promise<boolean> {
    return this.tcpProbe(interfaceId);
  }

  private defaultTcpCheck(interfaceId: string): Promise<boolean> {
    const iface = this.ifaceById.get(interfaceId);
    if (iface === undefined) return Promise.resolve(false);
    return this.openTcp(this.host, this.portFor(iface), TCP_CHECK_TIMEOUT_MS);
  }

  /** Open a TCP socket to host:port; resolves true on connect, false otherwise. */
  private openTcp(host: string, port: number, timeoutMs: number): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const finish = (ok: boolean, socket?: Socket): void => {
        if (settled) return;
        settled = true;
        socket?.destroy();
        resolve(ok);
      };
      const socket = connect({ host, port }, () => finish(true, socket));
      socket.setTimeout(timeoutMs, () => finish(false, socket));
      socket.once('error', () => finish(false, socket));
    });
  }

  private async rpcCheck(interfaceId: string): Promise<boolean> {
    const runtime = this.runtimes.get(interfaceId);
    if (runtime === undefined) return false;
    try {
      const methods = await runtime.client.listMethods();
      return methods.length > 0;
    } catch {
      try {
        await runtime.client.getVersion();
        return true;
      } catch {
        return false;
      }
    }
  }

  /** First contact with an interface at start: does it answer, and does it take our callback? */
  private async connectInterface(
    runtime: InterfaceRuntime,
    another: { readonly up: Promise<'another is up'>; readonly tell: () => void },
  ): Promise<void> {
    // `init` may take long on a busy CCU, a ping may not: it finds a silent one early.
    let failure: unknown;
    let answered = false;
    for (const [index, timeoutMs] of PING_TIMEOUTS_MS.entries()) {
      if (runtime.released) break;
      const ping = runtime.client.ping(runtime.interfaceId, timeoutMs).then(
        () => 'answered' as const,
        (error: unknown) => {
          failure = error;
          return 'failed' as const;
        },
      );
      // A slow one is waited for only while there is no other to start with.
      const result = await (index === 0 ? ping : Promise.race([another.up, ping]));
      answered = result === 'answered';
      if (result !== 'failed') break;
    }
    if (!answered) {
      throw failure === undefined
        ? new NoConnectionError(`${runtime.interfaceId} does not answer`)
        : toError(failure);
    }
    await this.register(runtime, () => this.registerCallback(runtime));
    another.tell();
  }

  /** Run what registers the callback, so that {@link release} can wait for it. */
  private async register(runtime: InterfaceRuntime, run: () => Promise<void>): Promise<void> {
    const registering = run();
    runtime.registering = registering.catch(() => undefined);
    await registering;
  }

  private async registerCallback(runtime: InterfaceRuntime): Promise<void> {
    // Stopped while the interface was being asked: nothing would take it back.
    this.assertNotReleased(runtime);
    runtime.values.registering();
    await runtime.client.initProxy();
    runtime.registration = 'held';
    runtime.registeredAt = this.now();
    // Stopped meanwhile. The stop waits for this and takes it back; one that gave
    // up waiting does not, because a newer start may use the same address by now.
    this.assertNotReleased(runtime);
    runtime.pingPong.reset();
    this.connectionState.recordRegistration(runtime.interfaceId);
  }

  private async doReconnect(interfaceId: string): Promise<void> {
    const runtime = this.requireRuntime(interfaceId);
    await this.register(runtime, () => this.reRegister(runtime));
    // The CCU answers again (it may have rebooted and wiped every session): the
    // next JSON-RPC call logs in at once instead of waiting out the backoff, and
    // re-validates the session it holds before reusing it.
    this.session?.resetBackoff();
    this.session?.markStale();
  }

  private async reRegister(runtime: InterfaceRuntime): Promise<void> {
    try {
      await runtime.client.deinitProxy();
      runtime.registration = 'none';
    } catch {
      // ignore: deinit may fail if the CCU forgot us; init below re-establishes.
      if (runtime.registration === 'held') runtime.registration = 'lost';
    }
    // Stopped meanwhile: do not leave a registration behind.
    this.requireRuntime(runtime.interfaceId);
    await this.registerCallback(runtime);
  }

  /** What was found out for an earlier start must not reach a later one. */
  private assertNotReleased(runtime: InterfaceRuntime): void {
    if (runtime.released) throw new NoConnectionError(`${runtime.interfaceId} is stopped`);
  }

  /** The runtime of an interface, or a rejection once the central was stopped. */
  private requireRuntime(interfaceId: string): InterfaceRuntime {
    const runtime = this.runtimes.get(interfaceId);
    if (runtime === undefined || !this.started) {
      throw new NoConnectionError(`${interfaceId} is stopped`);
    }
    return runtime;
  }

  /**
   * Make what is known of an interface true again after its callback was
   * registered: discover it if it never answered before, then re-read its values.
   * Resolves whether every value was read; rejects when the interface went away.
   */
  private async reloadData(interfaceId: string): Promise<boolean> {
    const runtime = this.requireRuntime(interfaceId);
    if (!runtime.discovered) {
      await this.refreshDetails();
      await this.discoverInTurn(interfaceId, async () => {
        const nodes = await this.discoverAll(runtime);
        for (const { address } of nodes) await this.bus.publish({ type: 'deviceAdded', address });
        await this.publishCreated(nodes);
      });
    }

    await this.tryAddAnnounced(runtime);
    return runtime.values.reread(() => void this.requireRuntime(interfaceId));
  }
}

/** Wait for `work`, but no longer than `ms`. */
async function within(work: Promise<void>, ms: number): Promise<void> {
  const limit = new AbortController();
  await Promise.race([work, abortableSleep(ms, limit.signal)]);
  limit.abort();
}

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

/** Address of the device owning a channel address (`DEV:idx` → `DEV`). */
function deviceAddressOf(channelAddress: string): string {
  const colon = channelAddress.lastIndexOf(':');
  return colon === -1 ? channelAddress : channelAddress.slice(0, colon);
}

/**
 * Run `tasks` with at most `limit` in flight at once, summing their numeric
 * results. A tiny bounded-parallel map: `limit` workers pull from a shared
 * index until the queue drains. Individual tasks are assumed to handle their
 * own errors (return a count); this never rejects.
 */
async function runBounded(
  tasks: ReadonlyArray<() => Promise<number>>,
  limit: number,
): Promise<number> {
  let next = 0;
  let total = 0;
  const worker = async (): Promise<void> => {
    while (next < tasks.length) {
      const index = next++;
      total += await tasks[index]!();
    }
  };
  const workers = Array.from({ length: Math.min(limit, tasks.length) }, () => worker());
  await Promise.all(workers);
  return total;
}
