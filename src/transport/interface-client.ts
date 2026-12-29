/**
 * Composes the transport primitives for a SINGLE CCU interface (e.g. HmIP-RF):
 * an XML-RPC client, a circuit breaker, retry, request coalescing and the
 * connection state machine. It exposes the raw CCU methods with typed
 * signatures (positional argument order matters and mirrors the protocol).
 *
 * The transport layer carries NO domain logic — it speaks raw CCU methods and
 * returns the parsed values, casting them to the declared transport shapes at
 * the documented trust boundary.
 */

import {
  BaseHomematicError,
  CcuManagementError,
  CircuitBreakerOpenError,
  NoConnectionError,
  TimeoutError,
} from '../support/errors.js';
import {
  Interface,
  INTERFACE_PORTS,
  interfaceId as buildInterfaceId,
  TIMEOUTS,
} from '../support/constants.js';
import { CircuitBreaker } from './resilience/circuit-breaker.js';
import { withRetry, defaultGetFaultCode, type RetryOptions } from './resilience/retry.js';
import { RequestCoalescer, makeKey } from './resilience/coalescer.js';
import {
  ConnectionStateMachine,
  ClientState,
  type StateChangeEvent,
} from './resilience/state-machine.js';
import { XmlRpcClient, type BasicAuth } from './xmlrpc/client.js';
import type { DeviceDescription, ParameterData, ParamsetKey, XmlRpcValue } from './xmlrpc/types.js';

/**
 * A paramset key (`MASTER`, `VALUES`, …) or, for a link paramset, the peer
 * channel address (`getParamset(receiver, sender)`).
 */
type ParamsetTarget = ParamsetKey | (string & {});

/**
 * Minimal contract the {@link InterfaceClient} needs from an XML-RPC client.
 * {@link XmlRpcClient} implements it; tests can inject a fake.
 */
export interface XmlRpcClientLike {
  call(method: string, params: readonly XmlRpcValue[], timeoutMs?: number): Promise<XmlRpcValue>;
}

/** Factory used to build the underlying XML-RPC client (overridable in tests). */
export type XmlRpcClientFactory = (
  url: string,
  auth: BasicAuth | undefined,
  tls: boolean,
) => XmlRpcClientLike;

/** One radio gateway as `listBidcosInterfaces` reports it; unknowns are `null`. */
export interface RadioGatewayInfo {
  readonly address: string;
  readonly description: string | null;
  /** Duty cycle in percent, or `null` when the CCU did not report one. */
  readonly dutyCycle: number | null;
  readonly connected: boolean | null;
  readonly isDefault: boolean;
  readonly firmware: string | null;
  readonly type: string | null;
}

/** Arguments of {@link InterfaceClient.setInstallMode}. */
export interface InstallModeCall {
  readonly on: boolean;
  /** Length of the pairing window; omitted when switching off. */
  readonly seconds?: number;
  /** BidCos only: 1 normal, 2 with the HomeMatic Secure key. */
  readonly mode?: 1 | 2;
}

/** Construction options for {@link InterfaceClient}. */
export interface InterfaceClientOptions {
  /** Logical name of the central (used to build the interface id). */
  readonly centralName: string;
  /** Which CCU interface this client talks to. */
  readonly interface: Interface;
  /** CCU host name or IP. */
  readonly host: string;
  /** Override the port; defaults to the interface's plain/TLS port. */
  readonly port?: number;
  /**
   * Optional XML-RPC remote URL path (e.g. `'/groups'` for VirtualDevices).
   * Appended to `{scheme}://{host}:{port}`. Defaults to the server root (`/`)
   * when omitted. The callback URL is unaffected by this.
   */
  readonly path?: string;
  /** Use HTTPS for the XML-RPC endpoint. */
  readonly tls?: boolean;
  /** Optional HTTP Basic auth credentials. */
  readonly auth?: BasicAuth;
  /** Returns the `http://host:port` callback URL to (de)register. */
  readonly callbackUrlProvider: () => string;
  /** Shared/injected breaker; defaults to a fresh {@link CircuitBreaker}. */
  readonly circuitBreaker?: CircuitBreaker;
  /** Overrides for the write-command retry policy. */
  readonly retryOptions?: Partial<RetryOptions>;
  /** Per-request timeout in ms; defaults to {@link TIMEOUTS.rpc}. */
  readonly timeoutMs?: number;
  /** Injectable XML-RPC client factory (for tests). */
  readonly makeClient?: XmlRpcClientFactory;
}

/**
 * Methods that bypass the circuit breaker entirely (mirrors aiohomematic): they
 * are lifecycle/probe calls and must work even when the breaker is OPEN. No
 * success/failure is recorded for them.
 */
const BYPASS_METHODS = new Set<string>([
  'init',
  'ping',
  'system.listMethods',
  'getVersion',
  'clientServerInitialized',
]);

/** How {@link InterfaceClient.getParamset} and {@link InterfaceClient.getValue} ask. */
export interface ReadOptions {
  /**
   * Wait this long at most and leave the circuit breaker out of it: the caller
   * finds out by a ping whether the interface is gone or only this read is silent.
   */
  readonly probeMs?: number;
}

interface CallGuardOptions {
  readonly bypassBreaker?: boolean;
  readonly timeoutMs?: number;
}

export class InterfaceClient {
  private readonly centralName: string;
  private readonly iface: Interface;
  private readonly callbackUrlProvider: () => string;
  private readonly breaker: CircuitBreaker;
  private readonly retryOptions: Partial<RetryOptions>;
  private readonly timeoutMs: number;
  private readonly coalescer = new RequestCoalescer();
  private readonly machine = new ConnectionStateMachine(ClientState.CREATED);
  // Phase 1 simplification: aiohomematic uses two proxies (one for reads, one
  // for writes) to avoid head-of-line blocking. A single client instance is
  // acceptable here; the split can be introduced later behind this same API.
  private readonly client: XmlRpcClientLike;
  /** The URL last registered: what a de-registration names, whatever the provider says by then. */
  private registeredUrl: string | undefined;

  public constructor(options: InterfaceClientOptions) {
    this.centralName = options.centralName;
    this.iface = options.interface;
    this.callbackUrlProvider = options.callbackUrlProvider;
    this.breaker = options.circuitBreaker ?? new CircuitBreaker();
    this.retryOptions = options.retryOptions ?? {};
    this.timeoutMs = options.timeoutMs ?? TIMEOUTS.rpc;

    const tls = options.tls ?? false;
    const ports = INTERFACE_PORTS[options.interface];
    const port = options.port ?? (tls ? ports.tls : ports.nonTls);
    const scheme = tls ? 'https' : 'http';
    // Most interfaces serve XML-RPC at the root; VirtualDevices uses `/groups`.
    const path = options.path ?? '/';
    const url = `${scheme}://${options.host}:${port}${path}`;
    const { auth } = options;
    this.client =
      options.makeClient?.(url, auth, tls) ??
      new XmlRpcClient({ url, timeoutMs: this.timeoutMs, ...(auth !== undefined ? { auth } : {}) });
  }

  /** Interface id used to register the callback proxy: `{centralName}-{interface}`. */
  public get interfaceId(): string {
    return buildInterfaceId(this.centralName, this.iface);
  }

  /** Current connection lifecycle state. */
  public get state(): ClientState {
    return this.machine.state;
  }

  /** Subscribe to state changes; returns an unsubscribe function. */
  public onStateChange(cb: (event: StateChangeEvent) => void): () => void {
    return this.machine.onChange(cb);
  }

  /**
   * Register the callback proxy with the CCU: `init(callbackUrl, interfaceId)`.
   * Drives the state machine through the valid path to CONNECTED, or to FAILED
   * on error. An interface that accepted it answers again, so the breaker's
   * memory of its outage is dropped.
   */
  public async initProxy(): Promise<void> {
    this.markInitializing();
    this.machine.transitionTo(ClientState.CONNECTING, 'initProxy');
    const url = this.callbackUrlProvider();
    this.registeredUrl = url;
    try {
      await this.callGuarded('init', [url, this.interfaceId], {
        bypassBreaker: true,
      });
      this.machine.transitionTo(ClientState.CONNECTED, 'initProxy ok');
      this.breaker.reset();
    } catch (err) {
      this.machine.transitionTo(ClientState.FAILED, 'initProxy failed');
      throw err;
    }
  }

  /**
   * De-register the callback proxy: `init(callbackUrl)` (SINGLE argument).
   * Drives the state machine toward DISCONNECTED.
   */
  public async deinitProxy(timeoutMs: number = this.timeoutMs): Promise<void> {
    try {
      const url = this.registeredUrl ?? this.callbackUrlProvider();
      await this.callGuarded('init', [url], {
        bypassBreaker: true,
        timeoutMs: Math.min(timeoutMs, this.timeoutMs),
      });
    } finally {
      this.markDisconnected('deinitProxy');
    }
  }

  /** Liveness probe: `ping(callerId)` → bool. Waits {@link TIMEOUTS.ping} unless told otherwise. */
  public async ping(callerId?: string, timeoutMs: number = TIMEOUTS.ping): Promise<boolean> {
    const result = await this.callGuarded('ping', [callerId ?? this.interfaceId], {
      bypassBreaker: true,
      timeoutMs: Math.min(timeoutMs, this.timeoutMs),
    });
    return result === true;
  }

  /** `listDevices()` → device descriptions. */
  public async listDevices(): Promise<DeviceDescription[]> {
    const result = await this.callGuarded('listDevices', []);
    return asDeviceDescriptionArray(result);
  }

  /** `getDeviceDescription(address)` (coalesced). */
  public async getDeviceDescription(address: string): Promise<DeviceDescription> {
    const key = makeKey('getDeviceDescription', [address]);
    return this.coalescer.coalesce(key, async () => {
      const result = await this.callGuarded('getDeviceDescription', [address]);
      return asDeviceDescription(result);
    });
  }

  /** `getParamsetDescription(channelAddress, paramsetKey)` (coalesced). */
  public async getParamsetDescription(
    channelAddress: string,
    paramsetKey: ParamsetKey,
  ): Promise<Record<string, ParameterData>> {
    const key = makeKey('getParamsetDescription', [channelAddress, paramsetKey]);
    return this.coalescer.coalesce(key, async () => {
      const result = await this.callGuarded('getParamsetDescription', [
        channelAddress,
        paramsetKey,
      ]);
      return asParamsetDescription(result);
    });
  }

  /**
   * `getParamset(channelAddress, paramsetKey)` → struct. For a link paramset
   * the key is the peer address: `getParamset(receiver, sender)`.
   */
  public async getParamset(
    channelAddress: string,
    paramsetKey: ParamsetTarget,
    options: ReadOptions = {},
  ): Promise<Record<string, unknown>> {
    const result = await this.callGuarded(
      'getParamset',
      [channelAddress, paramsetKey],
      this.readGuard(options),
    );
    return asStruct(result);
  }

  /** `getValue(channelAddress, parameter)` → any. */
  public async getValue(
    channelAddress: string,
    parameter: string,
    options: ReadOptions = {},
  ): Promise<unknown> {
    return this.callGuarded('getValue', [channelAddress, parameter], this.readGuard(options));
  }

  private readGuard({ probeMs }: ReadOptions): CallGuardOptions {
    if (probeMs === undefined) return {};
    return { bypassBreaker: true, timeoutMs: Math.min(probeMs, this.timeoutMs) };
  }

  /**
   * `getLinks(channelAddress, flags)` → array of `{SENDER, RECEIVER, NAME, ...}`.
   *
   * aiohomematic `CcuBackend.get_links` (`client/backends/ccu.py`) →
   * `LinkCoordinator.get_device_links` passes `flags = 0`.
   */
  public async getLinks(channelAddress: string, flags: number): Promise<XmlRpcValue> {
    return this.callGuarded('getLinks', [channelAddress, flags]);
  }

  /**
   * `getMetadata(address, dataId)` → struct.
   *
   * aiohomematic `CcuBackend.get_metadata`. Central-link state uses
   * `dataId = "reportValueUsageData"`.
   */
  public async getMetadata(address: string, dataId: string): Promise<XmlRpcValue> {
    return this.callGuarded('getMetadata', [address, dataId]);
  }

  /**
   * `reportValueUsage(channelAddress, valueId, refCounter)` → bool.
   *
   * aiohomematic `CcuBackend.report_value_usage`:
   * `bool(proxy.reportValueUsage(channel_address, value_id, ref_counter))`.
   * Central links pass `valueId = "PRESS_SHORT"`, `refCounter` `1` (create) or
   * `0` (remove). A non-boolean truthy integer `1` is accepted the same way
   * Python `bool(1)` would.
   */
  public async reportValueUsage(
    channelAddress: string,
    valueId: string,
    refCounter: number,
  ): Promise<boolean> {
    const result = await this.callGuarded('reportValueUsage', [
      channelAddress,
      valueId,
      refCounter,
    ]);
    return result === true || result === 1;
  }

  /**
   * `addLink(sender, receiver, name, description)` — create a direct link.
   * eq-3/occu `WebUI/www/api/methods/interface/addlink.tcl` forwards exactly
   * these four strings. Not retried: a second attempt after a lost answer
   * could race the first.
   */
  public async addLink(
    sender: string,
    receiver: string,
    name: string,
    description: string,
  ): Promise<void> {
    await this.callGuarded('addLink', [sender, receiver, name, description]);
  }

  /**
   * `removeLink(sender, receiver)` — delete a direct link
   * (eq-3/occu `WebUI/www/api/methods/interface/removelink.tcl`).
   */
  public async removeLink(sender: string, receiver: string): Promise<void> {
    await this.callGuarded('removeLink', [sender, receiver]);
  }

  /** `setValue(channelAddress, parameter, value[, rxMode])` — wrapped in retry. */
  public async setValue(
    channelAddress: string,
    parameter: string,
    value: XmlRpcValue,
    rxMode?: string,
  ): Promise<void> {
    const params: XmlRpcValue[] =
      rxMode === undefined
        ? [channelAddress, parameter, value]
        : [channelAddress, parameter, value, rxMode];
    await withRetry(() => this.callGuarded('setValue', params), {
      getFaultCode: defaultGetFaultCode,
      ...this.retryOptions,
    });
  }

  /**
   * `putParamset(channelAddress, paramsetKey, values[, rxMode])` — wrapped in
   * retry. For a link paramset the key is the peer address.
   */
  public async putParamset(
    channelAddress: string,
    paramsetKey: ParamsetTarget,
    values: Record<string, XmlRpcValue>,
    rxMode?: string,
  ): Promise<void> {
    const params: XmlRpcValue[] =
      rxMode === undefined
        ? [channelAddress, paramsetKey, values]
        : [channelAddress, paramsetKey, values, rxMode];
    await withRetry(() => this.callGuarded('putParamset', params), {
      getFaultCode: defaultGetFaultCode,
      ...this.retryOptions,
    });
  }

  /**
   * `installFirmware(address)` — trigger a firmware update for a device.
   *
   * TRANSPORT CHOICE: this is dispatched as a standard XML-RPC interface method
   * on the interface that owns the device (the same channel used by
   * `listDevices`/`setValue`). The CCU's BidCos-RF and HmIP-RF XML-RPC servers
   * expose `installFirmware` directly; aiohomematic drives device firmware
   * updates through the very same per-interface XML-RPC proxy. We wrap it in the
   * write-retry policy (it is an idempotent "begin update" command). If a given
   * interface does not implement it, the CCU answers with a `<fault>` which the
   * client surfaces as a typed {@link ClientError} so callers can present a
   * "not supported" message.
   */
  public async installFirmware(address: string): Promise<void> {
    await withRetry(() => this.callGuarded('installFirmware', [address]), {
      getFaultCode: defaultGetFaultCode,
      ...this.retryOptions,
    });
  }

  /** `getInstallMode()` → seconds remaining. */
  public async getInstallMode(): Promise<number> {
    const result = await this.callGuarded('getInstallMode', []);
    return typeof result === 'number' ? result : 0;
  }

  /**
   * `listBidcosInterfaces()` → the radio gateways of a BidCos interface.
   *
   * Source: HomeMatic XML-RPC interface spec (rfd), as consumed by the WebUI in
   * eq-3/occu `WebUI/www/api/methods/interface/listbidcosinterfaces.tcl`
   * (fields ADDRESS, DESCRIPTION, DUTY_CYCLE, CONNECTED, DEFAULT,
   * FIRMWARE_VERSION, TYPE). A field the CCU did not send is `null`, never 0.
   */
  public async listBidcosInterfaces(): Promise<RadioGatewayInfo[]> {
    const result = await this.managementCall('listBidcosInterfaces', []);
    if (!Array.isArray(result)) return [];
    const gateways: RadioGatewayInfo[] = [];
    for (const entry of result) {
      if (isStruct(entry)) gateways.push(toRadioGateway(entry));
    }
    return gateways;
  }

  /**
   * `setInstallMode(on[, seconds[, mode]])` — open or close the pairing window.
   *
   * Source: HomeMatic XML-RPC interface spec; the WebUI forwards the same call
   * in eq-3/occu `WebUI/www/api/methods/interface/setinstallmode.tcl` and
   * `setinstallmodehmip.tcl` (`setInstallMode(bool on, int time)`). `mode`
   * (1 normal, 2 with the HomeMatic Secure key) is BidCos-only and is sent only
   * when given.
   */
  public async setInstallMode(request: InstallModeCall): Promise<void> {
    const params: XmlRpcValue[] = [request.on];
    if (request.seconds !== undefined) params.push(request.seconds);
    if (request.mode !== undefined) params.push(request.mode);
    await this.managementCall('setInstallMode', params);
  }

  /**
   * `getInstallMode()` → seconds left of the pairing window, or `null` when the
   * CCU answered something that is not an integer (never a fake 0).
   */
  public async getInstallModeRemaining(): Promise<number | null> {
    const result = await this.managementCall('getInstallMode', []);
    return typeof result === 'number' && Number.isInteger(result) ? result : null;
  }

  /**
   * `deleteDevice(address, flags)` — remove a device from the interface.
   *
   * Source: eq-3/occu `WebUI/www/api/methods/interface/deletedevice.tcl`:
   * flags 0x01 reset to factory, 0x02 force (also when unreachable), 0x04 defer
   * until the device is next reachable.
   */
  public async deleteDevice(address: string, flags: number): Promise<void> {
    await this.managementCall('deleteDevice', [address, flags]);
  }

  /** `getVersion()` (bypass) → backend version string. */
  public async getVersion(): Promise<string> {
    const result = await this.callGuarded('getVersion', [], { bypassBreaker: true });
    return scalarToString(result);
  }

  /** `system.listMethods()` (bypass) → supported method names. */
  public async listMethods(): Promise<string[]> {
    const result = await this.callGuarded('system.listMethods', [], { bypassBreaker: true });
    return Array.isArray(result) ? result.map(scalarToString) : [];
  }

  /**
   * A management call: guarded like any other, but a failure is rethrown as a
   * {@link CcuManagementError} naming the method and keeping the CCU fault text.
   */
  private async managementCall(
    method: string,
    params: readonly XmlRpcValue[],
  ): Promise<XmlRpcValue> {
    try {
      return await this.callGuarded(method, params);
    } catch (err) {
      if (err instanceof BaseHomematicError) throw new CcuManagementError(method, err);
      throw err;
    }
  }

  /**
   * Invoke `method`, gating non-bypass calls behind the circuit breaker.
   * Bypass methods skip the breaker entirely (no success/failure recorded).
   */
  private async callGuarded(
    method: string,
    params: readonly XmlRpcValue[],
    options: CallGuardOptions = {},
  ): Promise<XmlRpcValue> {
    const bypass = options.bypassBreaker || BYPASS_METHODS.has(method);
    if (bypass) {
      return this.client.call(method, params, options.timeoutMs);
    }

    if (!this.breaker.isAvailable()) {
      this.breaker.recordRejection();
      throw new CircuitBreakerOpenError(`circuit breaker open for ${this.interfaceId}`);
    }

    try {
      const result = await this.client.call(method, params);
      this.breaker.recordSuccess();
      return result;
    } catch (err) {
      // Only connection-type failures count against the breaker; logical faults
      // (unknown device/parameter, etc.) should not trip it open.
      if (err instanceof NoConnectionError || err instanceof TimeoutError) {
        this.breaker.recordFailure();
      }
      throw err;
    }
  }

  /** Drive the machine to INITIALIZING from any valid predecessor. */
  private markInitializing(): void {
    const state = this.machine.state;
    if (state === ClientState.CREATED || state === ClientState.FAILED) {
      this.machine.transitionTo(ClientState.INITIALIZING, 'initProxy');
      this.machine.transitionTo(ClientState.INITIALIZED, 'initProxy');
    } else if (state === ClientState.INITIALIZING) {
      this.machine.transitionTo(ClientState.INITIALIZED, 'initProxy');
    }
    // DISCONNECTED / INITIALIZED can go straight to CONNECTING.
  }

  /** Drive the machine toward DISCONNECTED from any valid predecessor. */
  private markDisconnected(reason: string): void {
    const state = this.machine.state;
    const canDisconnect =
      state === ClientState.CONNECTED ||
      state === ClientState.INITIALIZED ||
      state === ClientState.DISCONNECTED ||
      state === ClientState.RECONNECTING;
    if (canDisconnect) {
      this.machine.transitionTo(ClientState.DISCONNECTED, reason);
    }
  }
}

/**
 * The functions below cross the transport trust boundary: the XML-RPC parser
 * returns structurally-typed `XmlRpcValue`s, which we narrow to the declared
 * Homematic shapes. We do a minimal runtime shape check and then trust the CCU
 * for the remaining permissive fields (the model layer refines them later).
 */

/** Coerce a scalar XML-RPC value to a string, rejecting struct/array shapes. */
function scalarToString(value: XmlRpcValue): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return value.toString();
  throw new NoConnectionError('expected a scalar XML-RPC string value');
}

function isStruct(value: XmlRpcValue): value is { [key: string]: XmlRpcValue } {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    !(value instanceof Date) &&
    !(value instanceof Uint8Array)
  );
}

function asStruct(value: XmlRpcValue): Record<string, XmlRpcValue> {
  if (!isStruct(value)) {
    throw new NoConnectionError('expected an XML-RPC struct response');
  }
  return value;
}

function asDeviceDescription(value: XmlRpcValue): DeviceDescription {
  const struct = asStruct(value);
  return struct as DeviceDescription;
}

function asDeviceDescriptionArray(value: XmlRpcValue): DeviceDescription[] {
  if (!Array.isArray(value)) {
    throw new NoConnectionError('expected an XML-RPC array of device descriptions');
  }
  return value.map(asDeviceDescription);
}

function asParamsetDescription(value: XmlRpcValue): Record<string, ParameterData> {
  const struct = asStruct(value);
  return struct as Record<string, ParameterData>;
}

function stringOrNull(value: XmlRpcValue | undefined): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}

function numberOrNull(value: XmlRpcValue | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** The CCU sends flags as booleans or as 0/1 integers. */
function flagOrNull(value: XmlRpcValue | undefined): boolean | null {
  if (typeof value === 'boolean') return value;
  if (value === 1) return true;
  if (value === 0) return false;
  return null;
}

function toRadioGateway(entry: Record<string, XmlRpcValue>): RadioGatewayInfo {
  const connected = flagOrNull(entry['CONNECTED']);
  return {
    address: stringOrNull(entry['ADDRESS']) ?? '',
    description: stringOrNull(entry['DESCRIPTION']),
    dutyCycle: numberOrNull(entry['DUTY_CYCLE']),
    connected,
    isDefault: flagOrNull(entry['DEFAULT']) === true,
    firmware: stringOrNull(entry['FIRMWARE_VERSION']),
    type: stringOrNull(entry['TYPE']),
  };
}
