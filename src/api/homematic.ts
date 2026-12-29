/**
 * {@link Homematic} — the public, transport-agnostic facade of the library.
 *
 * It wraps the internal {@link CentralUnit} (Phase 1 transport + Phase 2 device
 * graph + reconnection) and exposes a clean, event-driven surface: a global
 * `valueChanged` stream, lifecycle events, immutable device snapshots, a
 * validated `setValue`, and device-configuration (MASTER paramset) building
 * blocks. No transport/central/model types leak through its signatures.
 *
 * On {@link Homematic.start} it builds the domain model from the central's
 * registry, indexes every {@link GenericDataPoint} by id, and subscribes to the
 * central's {@link EventBus}, re-emitting each internal event as a typed public
 * event through the {@link TypedEventEmitter}.
 */

import { CentralUnit, type JsonRpcClientLike } from '../central/central-unit.js';
import type { HubFetcher } from '../central/hub/hub-fetcher.js';
import type { CcuManagement } from '../central/management/ccu-management.js';
import type { SystemVariable } from '../central/hub/sysvar.js';
import type { HmProgramRecord } from '../central/hub/program.js';
import type { InterfaceClient } from '../transport/interface-client.js';
import { ClientState } from '../transport/resilience/state-machine.js';
import type { StorageBackend } from '../central/store/storage-backend.js';
import type { DeviceNode } from '../central/graph.js';
import type { ParameterData } from '../transport/xmlrpc/types.js';
import { Interface, ParameterType, ParamsetKey, isWritable } from '../support/constants.js';
import {
  BaseHomematicError,
  ClientError,
  ValidationError,
  DescriptionNotFoundError,
} from '../support/errors.js';
import { makeDpk, dpkToUniqueId, type DataPointKey } from '../support/dpk.js';
import { buildModel, buildDevice, interfaceFamilyOf } from '../model/model-builder.js';
import { GenericDataPoint } from '../model/data-point.js';
import { convertFromCcu, convertToCcu } from '../model/converter.js';
import { parameterSpecFromData } from '../central/graph.js';
import type { ModelDevice } from '../model/device.js';
import { diagnoseKeyEvents } from './key-event-diagnosis.js';
import {
  GET_LINKS_FLAGS,
  REPORT_VALUE_USAGE_DATA,
  REPORT_VALUE_USAGE_REF_CREATE,
  REPORT_VALUE_USAGE_REF_REMOVE,
  REPORT_VALUE_USAGE_VALUE_ID,
  metadataHasCentralLink,
  parseChannelLinks,
} from './central-link.js';
import {
  classifyLinkParamset,
  isSwitchLinkPair,
  parseLinks,
  switchLinkValues,
  type ParsedLink,
} from './link-profile.js';
import type { CcuTopology } from '../central/management/ccu-topology.js';
import { interfaceNameOf } from '../central/management/ccu-key-programs.js';
import {
  buildCustomEntities,
  CustomEntity,
  ClimateEntity,
  SwitchEntity,
  DimmerEntity,
  CoverEntity,
  BlindEntity,
  IpLockEntity,
  RfLockEntity,
  type CustomEntityWriter,
  type ClimateMode,
} from '../model/custom/index.js';
import { TypedEventEmitter } from './emitter.js';
import type { HomematicEventMap } from './events.js';
import type {
  DataPointRef,
  HmCcuInfo,
  HmChannel,
  HmChannelLinkState,
  HmDeviceRename,
  HmInboxConfirm,
  HmAlarmAcknowledge,
  HmLink,
  HmLinkPressAction,
  HmLinkProfile,
  HmNamedObject,
  HmRenameDeviceOptions,
  HmRoom,
  HmSwitchLinkActions,
  HmConfigParam,
  HmCustomEntity,
  HmDataPoint,
  HmDevice,
  HmGroup,
  HmGroupCreate,
  HmGroupUpdate,
  HmInstallModeRequest,
  HmKeyEventDiagnosis,
  HmKeyProgramReference,
  HmKeyEventProgram,
  HmKeyEventProgramInput,
  HmKeyEventProgramResult,
  HmInterfaceInfo,
  HmProgram,
  HmServiceMessage,
  HmSysVar,
  HmValue,
} from './types.js';

/** Local callback-server binding for the facade. */
export interface HomematicCallback {
  readonly host: string;
  readonly port: number;
}

/** WebUI credentials for JSON-RPC name/room metadata. */
export interface HomematicCredentials {
  readonly username: string;
  readonly password: string;
}

/** Cache directory / toggle. */
export interface HomematicCache {
  readonly dir?: string;
  readonly enabled?: boolean;
}

/** Construction options for {@link Homematic}. */
export interface HomematicOptions {
  /** CCU host name or IP. */
  readonly host: string;
  /** Interface names, e.g. `'HmIP-RF'`, `'BidCos-RF'`. */
  readonly interfaces: readonly string[];
  readonly credentials?: HomematicCredentials;
  readonly callback: HomematicCallback;
  readonly cache?: HomematicCache;
  readonly tls?: boolean;
  /** Logical central name; defaults to `'nodehomematic'`. */
  readonly centralName?: string;
}

const DEFAULT_CENTRAL_NAME = 'nodehomematic';

/**
 * Module-level symbol marking the INTERNAL test-construction path. It is NOT
 * exported from the package entrypoint (`src/index.ts`), so it never reaches
 * the published surface; tests import it directly from this module.
 */
export const HOMEMATIC_TEST_INIT: unique symbol = Symbol('nodehomematic.test-init');

/**
 * Test-only injectables, forwarded into the {@link CentralUnit} the facade
 * builds. Never exported from the package entrypoint — referencing internal
 * transport/central types here would otherwise bleed them into the public
 * `.d.ts`. CRUCIAL: this type is referenced ONLY by the (non-exported)
 * {@link createHomematicForTest} free function, never by a member of the
 * {@link Homematic} class, so it cannot leak the internal type graph into the
 * published declaration of `Homematic`.
 */
export interface HomematicTestInjectables {
  /**
   * Inject a fully-constructed {@link CentralUnit}. When supplied it is used
   * verbatim and the other CCU options are ignored; only `interfaces` is still
   * validated so an empty/unknown configuration fails fast.
   */
  readonly central?: CentralUnit;
  readonly storageBackend?: StorageBackend;
  readonly makeInterfaceClient?: (iface: Interface) => InterfaceClient;
  readonly jsonClient?: JsonRpcClientLike;
}

/**
 * Module-private channel handing test injectables to the next {@link Homematic}
 * constructor call. Kept off the class so the published `Homematic` type never
 * references the internal {@link HomematicTestInjectables} graph. Marked with
 * {@link HOMEMATIC_TEST_INIT} as a defensive sanity check.
 */
let pendingTestInjectables:
  | { readonly [HOMEMATIC_TEST_INIT]: true; readonly injectables: HomematicTestInjectables }
  | undefined;

/**
 * INTERNAL test-construction helper. Builds a {@link Homematic} wiring its
 * {@link CentralUnit} from the supplied {@link HomematicTestInjectables}. NOT
 * exported from the package entrypoint; tests import it directly from this
 * module. The injectables travel through a module-private variable rather than
 * the public constructor signature, so the published `Homematic` declaration
 * stays free of internal types.
 */
export function createHomematicForTest(
  options: HomematicOptions,
  injectables: HomematicTestInjectables,
): Homematic {
  pendingTestInjectables = { [HOMEMATIC_TEST_INIT]: true, injectables };
  try {
    return new Homematic(options);
  } finally {
    pendingTestInjectables = undefined;
  }
}

/** Map a public interface string to the internal {@link Interface} enum. */
function toInterface(name: string): Interface {
  const match = (Object.values(Interface) as string[]).includes(name)
    ? (name as Interface)
    : undefined;
  if (match === undefined) {
    throw new ValidationError(`Unknown interface "${name}".`);
  }
  return match;
}

/** Device address owning a channel address (`DEV:idx` → `DEV`). */
const CHANNEL_ADDRESS_PATTERN = /^[0-9A-Za-z_-]+:\d+$/;
const PRESS_ACTIONS: ReadonlySet<string> = new Set<HmLinkPressAction>([
  'toggle',
  'on',
  'off',
  'none',
]);

/** Throw unless `address` is shaped like a channel address (`DEVICE:index`). */
function requireChannelAddress(address: string): void {
  if (!CHANNEL_ADDRESS_PATTERN.test(address)) {
    throw new ValidationError(`Invalid channel address "${address}".`);
  }
}

/** Throw unless `action` is a catalogue press action (callers may be untyped JS). */
function requirePressAction(action: string): void {
  if (!PRESS_ACTIONS.has(action)) {
    throw new ValidationError(`Unknown press action "${action}".`);
  }
}

function deviceAddressOf(channelAddress: string): string {
  const colon = channelAddress.lastIndexOf(':');
  return colon === -1 ? channelAddress : channelAddress.slice(0, colon);
}

/**
 * Build the {@link CentralUnit} backing a facade. Validates `interfaces`, then
 * either reuses an injected central (tests) or constructs a real one, forwarding
 * any test injectables. Injectables are empty for public construction.
 */
function buildCentral(
  options: HomematicOptions,
  injectables: HomematicTestInjectables,
): CentralUnit {
  const interfaces = options.interfaces.map(toInterface);
  if (interfaces.length === 0) {
    throw new ValidationError('At least one interface is required.');
  }
  if (injectables.central !== undefined) {
    return injectables.central;
  }
  return new CentralUnit({
    centralName: options.centralName ?? DEFAULT_CENTRAL_NAME,
    host: options.host,
    interfaces,
    callback: options.callback,
    ...(options.credentials !== undefined ? { credentials: options.credentials } : {}),
    ...(options.cache !== undefined ? { cache: options.cache } : {}),
    ...(options.tls !== undefined ? { tls: options.tls } : {}),
    ...(injectables.storageBackend !== undefined
      ? { storageBackend: injectables.storageBackend }
      : {}),
    ...(injectables.makeInterfaceClient !== undefined
      ? { makeInterfaceClient: injectables.makeInterfaceClient }
      : {}),
    ...(injectables.jsonClient !== undefined ? { jsonClient: injectables.jsonClient } : {}),
  });
}

export class Homematic {
  readonly #central: CentralUnit;
  readonly #emitter: TypedEventEmitter<HomematicEventMap>;
  /** Guard against re-entrant error emission when an `error` listener throws. */
  #emittingError = false;

  /** dpId (lowercased unique id) → live data point. */
  readonly #dataPointsById = new Map<string, GenericDataPoint>();
  /** Device address → model device. */
  readonly #devicesByAddress = new Map<string, ModelDevice>();

  /** Every live custom entity, in build order. */
  #customEntityList: CustomEntity[] = [];
  /** `device:channel` → live custom entity, for command routing. */
  readonly #customEntitiesByKey = new Map<string, CustomEntity>();

  /** Ids of the values told as `valueUnread` that are not known again yet. */
  readonly #toldUnread = new Set<string>();
  readonly #unsubscribers: Array<() => void> = [];
  #started = false;

  // --- hub layer (Phase 5) ---------------------------------------------------
  /** Bound hub fetcher, or undefined when no JSON-RPC client is available. */
  #hub: HubFetcher | undefined;
  /** CCU-management service, built on first use, cleared at stop(). */
  #management: CcuManagement | undefined;
  /** Snapshot of system variables, refreshed on start / refreshHub. */
  #sysvars: SystemVariable[] = [];
  /** Snapshot of programs, refreshed on start / refreshHub. */
  #programs: HmProgramRecord[] = [];
  /** Device address → its aggregated room names (union of its channels'). */
  #roomsByDevice = new Map<string, string[]>();
  /** Device address → its aggregated function names (union of its channels'). */
  #functionsByDevice = new Map<string, string[]>();
  /** Device/channel address → the name a rename on this facade made the CCU store. */
  readonly #renamedNames = new Map<string, string>();

  /**
   * Build a facade that owns a real {@link CentralUnit} for `options`. (Tests
   * inject a pre-built central / transport stubs through the non-exported
   * {@link createHomematicForTest}, which never widens this public signature.)
   */
  public constructor(options: HomematicOptions) {
    const injectables = pendingTestInjectables?.injectables ?? {};
    this.#central = buildCentral(options, injectables);
    this.#emitter = new TypedEventEmitter<HomematicEventMap>((error) =>
      this.#onListenerError(error),
    );
  }

  // --- public event API -----------------------------------------------------

  /** Subscribe to a public event. Returns an unsubscribe function. */
  public on<K extends keyof HomematicEventMap>(
    event: K,
    listener: (payload: HomematicEventMap[K]) => void,
  ): () => void {
    return this.#emitter.on(event, listener);
  }

  /** Subscribe to a public event for a single delivery. */
  public once<K extends keyof HomematicEventMap>(
    event: K,
    listener: (payload: HomematicEventMap[K]) => void,
  ): () => void {
    return this.#emitter.once(event, listener);
  }

  /** Remove a previously-registered public event listener. */
  public off<K extends keyof HomematicEventMap>(
    event: K,
    listener: (payload: HomematicEventMap[K]) => void,
  ): void {
    this.#emitter.off(event, listener);
  }

  // --- lifecycle ------------------------------------------------------------

  /**
   * Connect, discover the devices and read their values. Goes on with the
   * interfaces that answer: each other one is told as a `connection` event that
   * is not `CONNECTED` and tried until it answers, then its devices arrive as
   * `deviceAdded`. Rejects only when NO interface answers, with the callback
   * port and every timer released.
   */
  public async start(): Promise<void> {
    if (this.#started) return;
    this.#started = true;
    this.#toldUnread.clear();
    try {
      await this.#central.start();
      this.#rebuildModel(this.#central.registry.getAll());
      this.#subscribe();
      // Initial values may have been seeded by the central during start(),
      // before the facade built its model / subscribed. Backfill those data
      // points from the central's value cache so devices() shows values
      // immediately. Live pushes flow through the valueReceived subscription.
      this.#backfillSeededValues();
      this.#tellMissingInterfaces();
      this.#tellUnreadValues();
      await this.#initHub();
    } catch (error: unknown) {
      // Roll back so a failed start does not wedge the facade: a subsequent
      // start() attempt is allowed (and will call central.start() again).
      this.#started = false;
      this.#unsubscribe();
      await this.#central.stop();
      throw error;
    }
  }

  /** Stop the central and clear all subscriptions and the model index. */
  public async stop(): Promise<void> {
    if (!this.#started) return;
    this.#started = false;
    this.#unsubscribe();
    await this.#central.stop();
    this.#dataPointsById.clear();
    this.#devicesByAddress.clear();
    this.#customEntityList = [];
    this.#customEntitiesByKey.clear();
    this.#hub = undefined;
    this.#management = undefined;
    this.#sysvars = [];
    this.#programs = [];
    this.#roomsByDevice.clear();
    this.#functionsByDevice.clear();
    this.#renamedNames.clear();
  }

  /**
   * Check one interface now: ping it, register the callback again and re-read
   * its values (`name` as given in `interfaces`, e.g. `'HmIP-RF'`). Resolves
   * `true` when all of it worked. `false` means one of it failed: a value that
   * could not be read is told as `valueUnread`, reads `null` and is tried again
   * later (one the CCU only sends as an event does not count); an interface
   * that does not answer is told as a `connection` event and recovered.
   * Calls made while one is running share it. Throws {@link ValidationError}
   * for an interface that is not configured or before `start()`.
   */
  public async refreshInterface(name: string): Promise<boolean> {
    const iface = toInterface(name);
    if (!this.#started) {
      throw new ValidationError('Homematic is not started; call start() first.');
    }
    if (!this.#central.hasInterface(iface)) {
      throw new ValidationError(`Interface "${name}" is not configured.`);
    }
    return this.#central.refreshInterface(iface);
  }

  // --- public read surface --------------------------------------------------

  /**
   * An immutable snapshot of every known device. The `rooms`/`functions` carried
   * by each device are the union of the model's own metadata and the hub's
   * channel-address-keyed ReGa mapping (Phase 5), aggregated to the device.
   */
  public devices(): HmDevice[] {
    return [...this.#devicesByAddress.values()].map((device) =>
      toHmDevice(
        device,
        this.#roomsByDevice.get(device.address),
        this.#functionsByDevice.get(device.address),
        this.#renamedNames,
      ),
    );
  }

  /**
   * Re-read device and channel names from the CCU WebUI, so a rename made on
   * the CCU (or a name given after pairing) shows in `devices()`. Keeps the
   * names it has when there are no WebUI credentials or the read fails.
   */
  public async refreshNames(): Promise<void> {
    const details = await this.#central.refreshDetails();
    if (details === undefined) return;
    this.#renamedNames.clear();
    for (const [address, name] of details.nameByAddress) this.#renamedNames.set(address, name);
  }

  /**
   * Current value of a data point (resolving the ref). `null` while it is not
   * known: never read, or not readable any more after a lost link.
   */
  public getValue(ref: DataPointRef): HmValue {
    return this.#resolveDataPoint(ref).value;
  }

  /**
   * Validate + convert `value` against the data point's metadata (throwing
   * BEFORE any network call on an invalid value), then write it to the CCU.
   */
  public async setValue(ref: DataPointRef, value: HmValue): Promise<void> {
    const dp = this.#resolveDataPoint(ref);
    const ccu = dp.prepareWrite(value);
    await this.#central.setValue(dp.dpk, ccu);
  }

  /**
   * Trigger a firmware update for a device by its address (e.g. `001B9D89A09163`).
   *
   * Resolves the interface owning the device (the same routing used by
   * {@link Homematic.setValue}) and dispatches the standard XML-RPC
   * `installFirmware(address)` command on it. The promise resolves once the CCU
   * accepts the request — the actual flash runs asynchronously on the device and
   * its progress is reflected later by the descriptor's `firmwareUpdateState`.
   * Throws {@link ValidationError} for an unknown device, or a typed transport
   * error (e.g. `ClientError`) if the CCU/interface rejects the call (which the
   * caller can surface as "firmware update not supported").
   */
  public async installFirmware(deviceAddress: string): Promise<void> {
    const device = this.#devicesByAddress.get(deviceAddress);
    if (device === undefined) {
      throw new ValidationError(`Unknown device "${deviceAddress}".`);
    }
    await this.#central.installFirmware(device.interfaceId, deviceAddress);
  }

  /**
   * Direct links of one channel, plus whether it has a central link.
   *
   * `links` is XML-RPC `getLinks(address, 0)` (`SENDER`, `RECEIVER`, `NAME`),
   * as read by aiohomematic `LinkCoordinator.get_device_links`
   * (`aiohomematic/central/coordinators/link.py`). `central` is
   * `Channel._has_central_link` (`aiohomematic/model/device.py`):
   * `getMetadata(address, "reportValueUsageData")` with `PRESS_SHORT > 0`.
   * A metadata fault yields `central: false` and does not fail the call; a
   * `getLinks` fault is a {@link ClientError}.
   */
  public async getChannelLinkState(channelAddress: string): Promise<HmChannelLinkState> {
    const device = this.#requireKnownChannel(channelAddress);
    const raw = await this.#central.getLinks(device.interfaceId, channelAddress, GET_LINKS_FLAGS);
    const central = await this.#hasCentralLink(device.interfaceId, channelAddress);
    return { central, links: parseChannelLinks(raw) };
  }

  /**
   * Create the central link for one channel so the CCU pushes `PRESS_*` to
   * this client. Idempotent: when a central link already exists this returns
   * without a second call.
   *
   * Protocol: aiohomematic `Channel.create_central_link`
   * (`aiohomematic/model/device.py`) → `CcuBackend.report_value_usage`
   * (`aiohomematic/client/backends/ccu.py`) sends
   * `reportValueUsage(channelAddress, "PRESS_SHORT", 1)` on that channel's
   * interface. HmIP-RF and BidCos-RF use this same call; it is not `addLink`
   * to a central address. The value id and ref counter are
   * `REPORT_VALUE_USAGE_VALUE_ID` (`"PRESS_SHORT"`) and `1` in
   * `aiohomematic/const.py`. A `false` result or an XML-RPC fault is a
   * {@link ClientError}.
   *
   * aiohomematic only does this for channels with key-press events. This
   * method does it for any known channel address.
   */
  public async createCentralLink(channelAddress: string): Promise<void> {
    const device = this.#requireKnownChannel(channelAddress);
    if (await this.#hasCentralLink(device.interfaceId, channelAddress)) return;
    const accepted = await this.#central.reportValueUsage(
      device.interfaceId,
      channelAddress,
      REPORT_VALUE_USAGE_VALUE_ID,
      REPORT_VALUE_USAGE_REF_CREATE,
    );
    if (!accepted) {
      throw new ClientError(`reportValueUsage refused for channel "${channelAddress}".`);
    }
  }

  /**
   * Remove the central link for one channel. Idempotent: when none exists this
   * returns without a call.
   *
   * Protocol: aiohomematic `Channel.remove_central_link`
   * (`aiohomematic/model/device.py`) sends
   * `reportValueUsage(channelAddress, "PRESS_SHORT", 0)`. That method also
   * skips the call when JSON-RPC `Channel.hasProgramIds` is true
   * (`client/json_rpc.py` `has_program_ids`); this method does not, and clears
   * the link whenever the metadata counter is `> 0`. A `false` result or an
   * XML-RPC fault is a {@link ClientError}.
   */
  public async removeCentralLink(channelAddress: string): Promise<void> {
    const device = this.#requireKnownChannel(channelAddress);
    if (!(await this.#hasCentralLink(device.interfaceId, channelAddress))) return;
    const accepted = await this.#central.reportValueUsage(
      device.interfaceId,
      channelAddress,
      REPORT_VALUE_USAGE_VALUE_ID,
      REPORT_VALUE_USAGE_REF_REMOVE,
    );
    if (!accepted) {
      throw new ClientError(`reportValueUsage refused for channel "${channelAddress}".`);
    }
  }

  // --- key event program (HmIP) -------------------------------------------------

  /**
   * Make the CCU USE the given keys so a HmIP device sends their presses to the
   * access point: create the program `input.name`, or rewrite its conditions to
   * exactly `channelAddresses` x `parameters` (default short and long press).
   * Idempotent by name. The program has no destination; it exists only so the
   * CCU subscribes to the key data points (ReGa scripts and their eq-3/occu
   * sources: `central/rega/key-event-program.ts`). All channels must be on one
   * interface and the CCU must have their data points; a missing one is a
   * {@link ValidationError} naming it. Two programs with the same name are a
   * {@link ValidationError} listing their ids (`deleteProgram(id)` removes one).
   * Needs WebUI credentials.
   */
  public async ensureKeyEventProgram(
    input: HmKeyEventProgramInput,
  ): Promise<HmKeyEventProgramResult> {
    if (input.channelAddresses.length === 0) {
      throw new ValidationError('ensureKeyEventProgram needs at least one channel.');
    }
    const interfaces = new Set(
      input.channelAddresses.map((address) =>
        interfaceNameOf(this.#requireKnownChannel(address).interfaceId),
      ),
    );
    const [iface] = [...interfaces];
    if (interfaces.size !== 1 || iface === undefined) {
      throw new ValidationError('The key channels of one program must share an interface.');
    }
    return this.#requireManagement().keyPrograms().ensure(iface, input);
  }

  /** Delete the key event program `name`; `removed: false` when it does not exist. A duplicate name is a {@link ValidationError}. Needs WebUI credentials. */
  public async removeKeyEventProgram(name: string): Promise<{ removed: boolean }> {
    return this.#requireManagement().keyPrograms().remove(name);
  }

  /**
   * Delete one CCU program by its ReGa id (digits only). `removed: false` when
   * the id is missing or is not a program — nothing is deleted then. This is
   * the way out of two programs that share a name. Needs WebUI credentials.
   */
  public async deleteProgram(programId: string): Promise<{ removed: boolean }> {
    return this.#requireManagement().keyPrograms().delete(programId);
  }

  /** The key event program `name` and the channels it listens to, or `null`. A duplicate name is a {@link ValidationError}. Needs WebUI credentials. */
  public async getKeyEventProgram(name: string): Promise<HmKeyEventProgram | null> {
    return this.#requireManagement().keyPrograms().get(name);
  }

  /**
   * The CCU programs whose conditions reference a key data point of any of
   * `keyAddresses` (`PRESS_SHORT` / `PRESS_LONG` / `PRESS_LONG_RELEASE`), in
   * ONE ReGa scan of all programs (chunked at 100 channels). It covers a
   * program written by hand on the CCU as well as one this library created.
   * Rejects (never answers `[]`) when the CCU cannot be read, so a caller can
   * tell "unknown" from "none". An address of no known device is a
   * {@link ValidationError}. Needs WebUI credentials.
   */
  public async keyProgramReferences(
    keyAddresses: readonly string[],
  ): Promise<HmKeyProgramReference[]> {
    const management = this.#requireManagement();
    const channels = [...new Set(keyAddresses)].map((address) => {
      const device = this.#devicesByAddress.get(address.split(':')[0] ?? '');
      if (device === undefined) throw new ValidationError(`Unknown channel "${address}".`);
      return { interfaceName: interfaceNameOf(device.interfaceId), address };
    });
    if (channels.length === 0) return [];
    return management.keyDiagnosis().programReferences(channels);
  }

  /**
   * Read-only diagnosis of "why does a key of this device not deliver
   * `PRESS_SHORT` to this client?": for the device's key channels it collects
   * the XML-RPC side (central link, direct links, VALUES, MASTER, and the
   * maintenance channel `:0`), the ReGa side (channel and key data point
   * objects with their last update, and the programs that reference them;
   * needs WebUI credentials, otherwise `rega.available` is `false`) and what
   * this client itself received. Each section fails on its own with
   * `{ ok: false, error }`. Sources and semantics: `key-event-diagnosis.ts`.
   * Throws {@link ValidationError} for an unknown device or before `start()`.
   */
  public async diagnoseKeyEvents(deviceAddress: string): Promise<HmKeyEventDiagnosis> {
    const management = this.#requireManagement();
    const device = this.#devicesByAddress.get(deviceAddress);
    if (device === undefined) {
      throw new ValidationError(`Unknown device "${deviceAddress}".`);
    }
    return diagnoseKeyEvents(
      {
        getMetadata: (iface, address, dataId) => this.#central.getMetadata(iface, address, dataId),
        getLinks: (iface, address, flags) => this.#central.getLinks(iface, address, flags),
        readParamset: (iface, address, key) => this.#central.readParamset(iface, address, key),
        getParamsetSpec: (iface, address, key) =>
          this.#central.getParamsetSpec(iface, address, key),
        getConnectionInfo: (iface) => this.#central.getConnectionInfo(iface),
        readRega: (iface, addresses) => management.keyDiagnosis().read(iface, addresses),
        now: () => Date.now(),
      },
      device,
    );
  }

  // --- direct links + switch link profiles ------------------------------------

  /**
   * Create a direct link from `sender` to `receiver` (XML-RPC
   * `addLink(sender, receiver, name, description)` on the sender's interface,
   * as eq-3/occu `WebUI/www/api/methods/interface/addlink.tcl` forwards it).
   * Idempotent: when `getLinks(sender)` already lists the pair this returns
   * without a call and leaves the existing name and description unchanged.
   * The sender must be a known channel; a fault is a {@link ClientError}.
   */
  public async addLink(
    sender: string,
    receiver: string,
    name: string = '',
    description: string = '',
  ): Promise<void> {
    const device = this.#requireKnownChannel(sender);
    requireChannelAddress(receiver);
    if ((await this.#findLink(device.interfaceId, sender, receiver)) !== undefined) return;
    await this.#central.addLink(device.interfaceId, sender, receiver, name, description);
  }

  /**
   * Remove the direct link from `sender` to `receiver` (XML-RPC
   * `removeLink(sender, receiver)`, eq-3/occu `interface/removelink.tcl`).
   * Idempotent: when `getLinks(sender)` does not list the pair this returns
   * without a call — removing a link that does not exist is not an error.
   */
  public async removeLink(sender: string, receiver: string): Promise<void> {
    const device = this.#requireKnownChannel(sender);
    requireChannelAddress(receiver);
    if ((await this.#findLink(device.interfaceId, sender, receiver)) === undefined) return;
    await this.#central.removeLink(device.interfaceId, sender, receiver);
  }

  /**
   * Every direct link of a device or channel (XML-RPC `getLinks(address, 0)`;
   * a device address lists the links of all its channels) with `name`,
   * `description` and the resolved switch `profile`. The profile is read with
   * `getParamset(receiver, sender)` for each `KEY_TRANSCEIVER` →
   * `SWITCH_VIRTUAL_RECEIVER` link between known channels and is `null` for any
   * other link (see {@link Homematic.getLinkProfile}). A failed read is a
   * {@link ClientError}.
   */
  public async listLinks(deviceOrChannelAddress: string): Promise<HmLink[]> {
    const device = this.#requireKnownAddress(deviceOrChannelAddress);
    const raw = await this.#central.getLinks(
      device.interfaceId,
      deviceOrChannelAddress,
      GET_LINKS_FLAGS,
    );
    const links: HmLink[] = [];
    for (const link of parseLinks(raw)) {
      links.push({ ...link, profile: await this.#readLinkProfile(link) });
    }
    return links;
  }

  /**
   * The switch profile of one existing link: short and long press each
   * `toggle | on | off | none`, or `{ kind: 'custom' }` when the receiver
   * paramset matches no catalogue entry exactly (catalogue and sources:
   * `src/api/link-profile.ts`, from eq-3/occu
   * `WebUI/www/config/easymodes/SWITCH_VIRTUAL_RECEIVER/KEY_TRANSCEIVER.tcl`).
   * `null` when the link is not `KEY_TRANSCEIVER` → `SWITCH_VIRTUAL_RECEIVER`.
   * An unknown link is a {@link ValidationError}.
   */
  public async getLinkProfile(sender: string, receiver: string): Promise<HmLinkProfile | null> {
    const device = this.#requireKnownChannel(sender);
    const link = await this.#findLink(device.interfaceId, sender, receiver);
    if (link === undefined) {
      throw new ValidationError(`No link from "${sender}" to "${receiver}".`);
    }
    return this.#readLinkProfile(link);
  }

  /**
   * Write a catalogue profile to a key → switch link: ONE
   * `putParamset(receiver, sender, values)` with exactly the parameters the
   * two actions define (`none` writes only `PROFILE_ACTION_TYPE = 0`). Refused
   * with a {@link ValidationError}, before any write, when the link does not
   * exist, is not `KEY_TRANSCEIVER` → `SWITCH_VIRTUAL_RECEIVER`, or currently
   * reads `custom` — a custom link is never rewritten.
   */
  public async setLinkProfile(
    sender: string,
    receiver: string,
    actions: HmSwitchLinkActions,
  ): Promise<void> {
    requirePressAction(actions.short);
    requirePressAction(actions.long);
    const senderDevice = this.#requireKnownChannel(sender);
    const receiverDevice = this.#requireKnownChannel(receiver);
    const link = await this.#findLink(senderDevice.interfaceId, sender, receiver);
    if (link === undefined) {
      throw new ValidationError(`No link from "${sender}" to "${receiver}".`);
    }
    const current = await this.#readLinkProfile(link);
    if (current === null) {
      throw new ValidationError(
        `The link "${sender}" → "${receiver}" is not a key → switch actuator link.`,
      );
    }
    if (current.kind === 'custom') {
      throw new ValidationError(
        `The link "${sender}" → "${receiver}" has a custom profile; it is not rewritten.`,
      );
    }
    await this.#central.writeParamset(
      receiverDevice.interfaceId,
      receiver,
      sender,
      switchLinkValues(actions),
    );
  }

  // --- names and rooms (WebUI credentials) -------------------------------------

  /**
   * Rename a device and, with `renameChannels`, every channel of it to
   * `<name>:<channelIndex>` (the CCU's own channel-name pattern). ReGa script
   * over `ReGa.runScript` doing what JSON-RPC `Device.setName` /
   * `Channel.setName` do (eq-3/occu `WebUI/www/api/methods/device/setname.tcl`).
   * Resolves with the names the CCU stored (it keeps names unique); `devices()`
   * shows them from then on. Needs WebUI credentials.
   */
  public async renameDevice(
    address: string,
    name: string,
    options: HmRenameDeviceOptions,
  ): Promise<HmDeviceRename> {
    this.#requireKnownDevice(address);
    const result = await this.#requireTopology().renameDevice(
      address,
      name,
      options.renameChannels,
    );
    this.#rememberNames([result.device, ...result.channels]);
    return result;
  }

  /**
   * Addresses of the devices in the CCU inbox (ReGa `ReadyConfig()` false: paired,
   * not yet confirmed). Read live, one ReGa round-trip. Needs WebUI credentials.
   */
  public async inboxAddresses(): Promise<string[]> {
    return this.#requireTopology().inboxAddresses();
  }

  /**
   * Take a device out of the CCU inbox, as the WebUI "Done" on a new device does
   * (`ReadyConfig(true)` on the device and each channel). Resolves with the
   * device's `ReadyConfig()` read back (`true` = confirmed). Needs WebUI credentials.
   */
  public async confirmInboxDevice(address: string): Promise<HmInboxConfirm> {
    this.#requireKnownDevice(address);
    return this.#requireTopology().confirmInboxDevice(address);
  }

  /**
   * Acknowledge a CCU alarm system variable by name or id (ReGa `AlReceipt()`, the
   * WebUI "Acknowledge"). An alarm variable is read-only for
   * {@link Homematic.setSystemVariable}; this is how it is cleared. Resolves with
   * the alarm state read back. Needs WebUI credentials.
   */
  public async acknowledgeAlarm(nameOrId: string): Promise<HmAlarmAcknowledge> {
    return this.#requireTopology().acknowledgeAlarm(nameOrId);
  }

  /** Rename one channel (as JSON-RPC `Channel.setName`); resolves with the stored name. Needs WebUI credentials. */
  public async renameChannel(address: string, name: string): Promise<HmNamedObject> {
    this.#requireKnownChannel(address);
    const result = await this.#requireTopology().renameChannel(address, name);
    this.#rememberNames([result]);
    return result;
  }

  /**
   * Every CCU room with its member channel addresses, read live (ReGa walk of
   * `ID_ROOMS`, as JSON-RPC `Room.getAll`). `HmDevice.rooms` is the snapshot
   * taken at `start()`. Needs WebUI credentials.
   */
  public async listRooms(): Promise<HmRoom[]> {
    return this.#requireTopology().rooms();
  }

  /** Create an empty room (eq-3/occu `rega/esp/rooms.fn` `createRoomRetId`); a duplicate name is refused. Needs WebUI credentials. */
  public async createRoom(name: string): Promise<HmRoom> {
    return this.#requireTopology().createRoom(name);
  }

  /** Rename a room by its id (`rooms.fn` `changeRoomName`). Needs WebUI credentials. */
  public async renameRoom(roomId: string, name: string): Promise<void> {
    await this.#requireTopology().renameRoom(roomId, name);
  }

  /** Delete a room by its id (`rega/esp/system.fn` `DeleteObject`). Needs WebUI credentials. */
  public async deleteRoom(roomId: string): Promise<void> {
    await this.#requireTopology().deleteRoom(roomId);
  }

  /** Add a channel to a room (as JSON-RPC `Room.addChannel`, by address). Needs WebUI credentials. */
  public async addChannelToRoom(roomId: string, channelAddress: string): Promise<void> {
    await this.#requireTopology().addChannelToRoom(roomId, channelAddress);
  }

  /** Remove a channel from a room (as JSON-RPC `Room.removeChannel`, by address). Needs WebUI credentials. */
  public async removeChannelFromRoom(roomId: string, channelAddress: string): Promise<void> {
    await this.#requireTopology().removeChannelFromRoom(roomId, channelAddress);
  }

  // --- CCU management ---------------------------------------------------------

  /**
   * Every interface the CCU offers (BidCos-RF, HmIP-RF, VirtualDevices, ...)
   * with connection state, duty cycle, firmware and type where the CCU reports
   * them. A value the CCU did not answer is `null`, never `0`. Needs a started
   * facade.
   *
   * CCU methods: JSON-RPC `Interface.listInterfaces` / `Interface.isPresent`
   * (eq-3/occu `WebUI/www/api/methods/interface/`), XML-RPC
   * `listBidcosInterfaces` on BidCos-RF, JSON-RPC `Interface.getDutyCycle`
   * (RaspberryMatic / OpenCCU only) for the HmIP access point.
   */
  public async listInterfaces(): Promise<HmInterfaceInfo[]> {
    return this.#requireManagement().listInterfaces();
  }

  /**
   * Open (default 60 s, 1..3600) or close the pairing window of a configured
   * interface. XML-RPC `setInstallMode`; `mode: 'secure'` (BidCos only) also
   * teaches the HomeMatic Secure key.
   */
  public async setInstallMode(request: HmInstallModeRequest): Promise<void> {
    await this.#requireManagement().setInstallMode(request);
  }

  /** Seconds left of an interface's pairing window (`null` when the CCU's answer was unusable). XML-RPC `getInstallMode`. */
  public async getInstallMode(interfaceName: string): Promise<number | null> {
    return this.#requireManagement().getInstallMode(interfaceName);
  }

  /**
   * Remove a device from its interface (XML-RPC `deleteDevice`). `flags` is an OR
   * of {@link HM_DELETE_FLAGS}: `RESET` (0x01, factory reset), `FORCE` (0x02,
   * remove even when unreachable), `DEFER` (0x04, remove when next reachable);
   * `0` is a plain removal. The model drops the device once the CCU reports it
   * through the `deleteDevices` callback. Throws {@link ValidationError} for an
   * unknown device or invalid flags.
   */
  public async deleteDevice(deviceAddress: string, flags: number = 0): Promise<void> {
    this.#requireManagement();
    const device = this.#devicesByAddress.get(deviceAddress);
    if (device === undefined) {
      throw new ValidationError(`Unknown device "${deviceAddress}".`);
    }
    if (!Number.isInteger(flags) || flags < 0 || flags > 7) {
      throw new ValidationError(
        `Invalid delete flags ${String(flags)} (expected an integer 0..7).`,
      );
    }
    await this.#central.deleteDevice(device.interfaceId, deviceAddress, flags);
  }

  /**
   * The CCU's active service messages (UNREACH, LOWBAT, CONFIG_PENDING,
   * STICKY_UNREACH, ...). Needs WebUI credentials. ReGa script over
   * `ReGa.runScript` (eq-3/occu `WebUI/www/rega/esp/system.fn`, `ID_SERVICES`).
   */
  public async serviceMessages(): Promise<HmServiceMessage[]> {
    return this.#requireManagement().serviceMessages();
  }

  /** Acknowledge a service message by its `id` (ReGa `AlReceipt`, as the WebUI does). Needs WebUI credentials. */
  public async acknowledgeServiceMessage(id: string): Promise<void> {
    await this.#requireManagement().acknowledgeServiceMessage(id);
  }

  /**
   * Version, product (CCU3 / RaspberryMatic / OpenCCU), serial and hostname.
   * Needs WebUI credentials. JSON-RPC `CCU.getVersion`, `CCU.getSerial`
   * (eq-3/occu `WebUI/www/api/methods/ccu/`) plus a ReGa read of `/VERSION`.
   */
  public async ccuInfo(): Promise<HmCcuInfo> {
    return this.#requireManagement().ccuInfo();
  }

  /**
   * The CCU's heating groups ("Gruppen"): HmIP heating groups and HomeMatic
   * heating groups with their member channels. Writes are separate and
   * undocumented: {@link Homematic.createGroup}, `updateGroup`, `deleteGroup`.
   * JSON-RPC `CCU.getHeatingGroupList` (eq-3/occu
   * `WebUI/www/api/methods/ccu/getheatinggrouplist.tcl`). Needs WebUI credentials.
   */
  public async groups(): Promise<HmGroup[]> {
    return this.#requireManagement().groups();
  }

  /**
   * Create a heating group (`type` e.g. `hmip.heating.group`, `members` channel
   * addresses). Resolves with the group as read back from the CCU; a write the
   * read-back does not show rejects with `GroupWriteVerificationError`.
   *
   * UNDOCUMENTED and firmware-dependent: no CCU API exists for this, so the call
   * reproduces the WebUI's own HMServer page requests (eq-3/occu
   * `HMserver/opt/HMServer/pages/GroupEditPage.ftl`, `GroupListPage.ftl`).
   * Needs WebUI credentials.
   */
  public async createGroup(input: HmGroupCreate): Promise<HmGroup> {
    return this.#requireManagement().createGroup(input);
  }

  /** Rename a group and/or replace its member list (same caveats as {@link Homematic.createGroup}). */
  public async updateGroup(id: number, patch: HmGroupUpdate): Promise<HmGroup> {
    return this.#requireManagement().updateGroup(id, patch);
  }

  /** Delete a group, verified by the read-back (same caveats as {@link Homematic.createGroup}). */
  public async deleteGroup(id: number): Promise<void> {
    await this.#requireManagement().deleteGroup(id);
  }

  // --- device configuration (MASTER paramset) -------------------------------

  /**
   * The MASTER configuration parameters of a channel, with the metadata needed
   * to render a form. Empty array when nothing is known for the channel.
   */
  public getConfigParams(channelAddress: string): HmConfigParam[] {
    const interfaceId = this.#interfaceIdForChannel(channelAddress);
    const spec = this.#central.getParamsetSpec(interfaceId, channelAddress, ParamsetKey.MASTER);
    if (spec === undefined) return [];
    return Object.entries(spec).map(([parameter, data]) => toConfigParam(parameter, data));
  }

  /** Read and convert the current MASTER configuration values of a channel. */
  public async getConfig(channelAddress: string): Promise<Record<string, HmValue>> {
    const interfaceId = this.#interfaceIdForChannel(channelAddress);
    const spec = this.#central.getParamsetSpec(interfaceId, channelAddress, ParamsetKey.MASTER);
    if (spec === undefined) {
      throw new DescriptionNotFoundError(
        `No MASTER paramset description discovered for channel "${channelAddress}".`,
      );
    }
    const raw = await this.#central.readParamset(interfaceId, channelAddress, ParamsetKey.MASTER);
    const out: Record<string, HmValue> = {};
    for (const [parameter, value] of Object.entries(raw)) {
      const data = spec[parameter];
      out[parameter] =
        data === undefined
          ? coerceUnknownToHmValue(value)
          : convertFromCcu(parameterSpecFromData(data), value);
    }
    return out;
  }

  /**
   * Validate + convert every value against its MASTER spec (throwing BEFORE any
   * network call on an invalid/unknown parameter), then write them all in ONE
   * `putParamset`.
   */
  public async setConfig(channelAddress: string, values: Record<string, HmValue>): Promise<void> {
    const interfaceId = this.#interfaceIdForChannel(channelAddress);
    const spec = this.#central.getParamsetSpec(interfaceId, channelAddress, ParamsetKey.MASTER);
    const family = interfaceFamilyOf(interfaceId);
    const enumAsIndex = family === 'HM';
    const ccuValues: Record<string, boolean | number | string> = {};
    for (const [parameter, value] of Object.entries(values)) {
      const data = spec?.[parameter];
      if (data === undefined) {
        throw new ValidationError(
          `Unknown MASTER parameter "${parameter}" for channel "${channelAddress}".`,
        );
      }
      ccuValues[parameter] = convertToCcu(parameterSpecFromData(data), value, { enumAsIndex });
    }
    await this.#central.writeParamset(interfaceId, channelAddress, ParamsetKey.MASTER, ccuValues);
  }

  // --- hub: system variables + programs -------------------------------------

  /**
   * An immutable snapshot of every known system variable (empty when no hub /
   * credentials). Refreshed at {@link Homematic.start} and {@link Homematic.refreshHub}.
   */
  public systemVariables(): HmSysVar[] {
    return this.#sysvars.map(toHmSysVar);
  }

  /** Read a single system variable's current value by name. Throws if no hub. */
  public async getSystemVariable(name: string): Promise<HmValue> {
    return this.#requireHub().getSystemVariable(name);
  }

  /**
   * Write a system variable by name. Validates against the snapshot BEFORE any
   * network call: an unknown or read-only variable throws {@link ValidationError}
   * (no write is attempted). Throws if no hub.
   */
  public async setSystemVariable(name: string, value: HmValue): Promise<void> {
    const hub = this.#requireHub();
    const sysvar = this.#sysvars.find((v) => v.name === name);
    if (sysvar === undefined) {
      throw new ValidationError(`Unknown system variable "${name}".`);
    }
    if (!sysvar.writable) {
      throw new ValidationError(`System variable "${name}" is read-only.`);
    }
    await hub.setSystemVariable(name, value);
  }

  /**
   * An immutable snapshot of every known program (empty when no hub). Refreshed
   * at {@link Homematic.start} and {@link Homematic.refreshHub}.
   */
  public programs(): HmProgram[] {
    return this.#programs.map(toHmProgram);
  }

  /** Execute a program, resolved by id or name from the snapshot. Throws if no hub. */
  public async runProgram(idOrName: string): Promise<void> {
    const hub = this.#requireHub();
    await hub.runProgram(this.#resolveProgramId(idOrName));
  }

  /** Enable/disable a program, resolved by id or name. Throws if no hub. */
  public async setProgramActive(idOrName: string, active: boolean): Promise<void> {
    const hub = this.#requireHub();
    await hub.setProgramActive(this.#resolveProgramId(idOrName), active);
  }

  /** Re-fetch the system-variable and program snapshots from the hub. Throws if no hub. */
  public async refreshHub(): Promise<void> {
    const hub = this.#requireHub();
    this.#sysvars = await hub.fetchSystemVariables();
    this.#programs = await hub.fetchPrograms();
  }

  // --- custom entities ------------------------------------------------------

  /**
   * An immutable snapshot of every live custom entity (Climate / Switch / Light
   * / Cover / Lock), each mapped to its public {@link HmCustomEntity} shape by
   * reading the entity's current getters. No functions leak into the snapshot;
   * issue commands through the typed command methods below.
   */
  public customEntities(): HmCustomEntity[] {
    return this.#customEntityList.map((entity) => toHmCustomEntity(entity));
  }

  /** Set a climate entity's target temperature (clamped to its range). */
  public async climateSetTemperature(
    device: string,
    channel: string | number,
    temperature: number,
  ): Promise<void> {
    await this.#climate(device, channel).setTemperature(temperature);
  }

  /** Set a climate entity's operating mode. */
  public async climateSetMode(
    device: string,
    channel: string | number,
    mode: ClimateMode,
  ): Promise<void> {
    await this.#climate(device, channel).setMode(mode);
  }

  /** Enable or disable a climate entity's boost mode. */
  public async climateSetBoost(
    device: string,
    channel: string | number,
    on: boolean,
  ): Promise<void> {
    await this.#climate(device, channel).setBoost(on);
  }

  /** Turn a switch entity on. */
  public async switchTurnOn(device: string, channel: string | number): Promise<void> {
    await this.#switch(device, channel).turnOn();
  }

  /** Turn a switch entity off. */
  public async switchTurnOff(device: string, channel: string | number): Promise<void> {
    await this.#switch(device, channel).turnOff();
  }

  /** Turn a light entity on (full brightness, or `brightness` 0..255 when given). */
  public async lightTurnOn(
    device: string,
    channel: string | number,
    brightness?: number,
  ): Promise<void> {
    const light = this.#light(device, channel);
    await (brightness === undefined ? light.turnOn() : light.turnOn(brightness));
  }

  /** Turn a light entity off. */
  public async lightTurnOff(device: string, channel: string | number): Promise<void> {
    await this.#light(device, channel).turnOff();
  }

  /** Set a light entity's brightness (0..255). */
  public async lightSetBrightness(
    device: string,
    channel: string | number,
    brightness: number,
  ): Promise<void> {
    await this.#light(device, channel).setBrightness(brightness);
  }

  /** Open a cover entity fully. */
  public async coverOpen(device: string, channel: string | number): Promise<void> {
    await this.#cover(device, channel).open();
  }

  /** Close a cover entity fully. */
  public async coverClose(device: string, channel: string | number): Promise<void> {
    await this.#cover(device, channel).close();
  }

  /** Stop a cover entity where it is. */
  public async coverStop(device: string, channel: string | number): Promise<void> {
    await this.#cover(device, channel).stop();
  }

  /** Move a cover entity to `position` (0..100). */
  public async coverSetPosition(
    device: string,
    channel: string | number,
    position: number,
  ): Promise<void> {
    await this.#cover(device, channel).setPosition(position);
  }

  /** Lock a lock entity. */
  public async lockLock(device: string, channel: string | number): Promise<void> {
    await this.#lock(device, channel).lock();
  }

  /** Unlock a lock entity. */
  public async lockUnlock(device: string, channel: string | number): Promise<void> {
    await this.#lock(device, channel).unlock();
  }

  /** Release a lock entity's latch (open). */
  public async lockOpen(device: string, channel: string | number): Promise<void> {
    await this.#lock(device, channel).open();
  }

  // --- internals ------------------------------------------------------------

  /**
   * Resolve the live custom entity for `(device, channel)`, asserting its
   * `kind`. `channel` may be a numeric index, a numeric string, or the full
   * channel address (normalised like the {@link DataPointRef} resolver). Throws
   * {@link ValidationError} when absent or of the wrong kind.
   */
  #entity(device: string, channel: string | number, expectedKind: string): CustomEntity {
    const channelAddress =
      typeof channel === 'string' && (channel.includes(':') || channel.startsWith(`${device}:`))
        ? channel
        : `${device}:${channel}`;
    const entity = this.#customEntitiesByKey.get(`${device}:${channelAddress}`);
    if (entity === undefined) {
      throw new ValidationError(`No custom entity for "${device}" channel "${channelAddress}".`);
    }
    if (entity.kind !== expectedKind) {
      throw new ValidationError(
        `Custom entity "${device}" channel "${channelAddress}" is a ${entity.kind}, not a ${expectedKind}.`,
      );
    }
    return entity;
  }

  #climate(device: string, channel: string | number): ClimateEntity {
    const entity = this.#entity(device, channel, 'climate');
    if (!(entity instanceof ClimateEntity)) {
      throw new ValidationError(`Custom entity for "${device}" is not a climate entity.`);
    }
    return entity;
  }

  #switch(device: string, channel: string | number): SwitchEntity {
    const entity = this.#entity(device, channel, 'switch');
    if (!(entity instanceof SwitchEntity)) {
      throw new ValidationError(`Custom entity for "${device}" is not a switch entity.`);
    }
    return entity;
  }

  #light(device: string, channel: string | number): DimmerEntity {
    const entity = this.#entity(device, channel, 'light');
    if (!(entity instanceof DimmerEntity)) {
      throw new ValidationError(`Custom entity for "${device}" is not a light entity.`);
    }
    return entity;
  }

  #cover(device: string, channel: string | number): CoverEntity {
    // Both 'cover' and 'blind' kinds are CoverEntity instances.
    const channelAddress =
      typeof channel === 'string' && (channel.includes(':') || channel.startsWith(`${device}:`))
        ? channel
        : `${device}:${channel}`;
    const entity = this.#customEntitiesByKey.get(`${device}:${channelAddress}`);
    if (entity === undefined || !(entity instanceof CoverEntity)) {
      throw new ValidationError(
        `No cover custom entity for "${device}" channel "${channelAddress}".`,
      );
    }
    return entity;
  }

  #lock(device: string, channel: string | number): IpLockEntity | RfLockEntity {
    const entity = this.#entity(device, channel, 'lock');
    if (entity instanceof IpLockEntity || entity instanceof RfLockEntity) {
      return entity;
    }
    throw new ValidationError(`Custom entity for "${device}" is not a lock entity.`);
  }

  /**
   * Route an error thrown by a public-event listener to the `error` event so it
   * is surfaced rather than swallowed. If the failing listener was itself an
   * `error` listener (or another `error` listener throws while we re-emit), we
   * fall back to `console.error` to avoid unbounded recursion.
   */
  #onListenerError(error: unknown): void {
    if (this.#emittingError) {
      console.error('nodehomematic: error event listener threw', error);
      return;
    }
    this.#emittingError = true;
    try {
      this.#emitter.emit('error', error instanceof Error ? error : new Error(String(error)));
    } finally {
      this.#emittingError = false;
    }
  }

  #rebuildModel(nodes: readonly DeviceNode[]): void {
    this.#dataPointsById.clear();
    this.#devicesByAddress.clear();
    for (const device of buildModel(nodes)) {
      this.#indexDevice(device);
    }
    this.#rebuildCustomEntities();
  }

  /**
   * Rebuild the custom-entity views from the current model. Each entity is wired
   * to {@link Homematic.#writeRaw} so commands flow through the same validated
   * send path as {@link Homematic.setValue}.
   */
  #rebuildCustomEntities(): void {
    const writer: CustomEntityWriter = (channelAddress, parameter, value) =>
      this.#writeRaw(channelAddress, parameter, value);
    const list: CustomEntity[] = [];
    this.#customEntitiesByKey.clear();
    for (const device of this.#devicesByAddress.values()) {
      for (const entity of buildCustomEntities(device, writer)) {
        list.push(entity);
        this.#customEntitiesByKey.set(
          `${entity.deviceAddress}:${entity.primaryChannelAddress}`,
          entity,
        );
      }
    }
    this.#customEntityList = list;
  }

  /**
   * Resolve the live data point for `(channelAddress, parameter)` and route a
   * write through the SAME validate + convert + send path as
   * {@link Homematic.setValue}: `dp.prepareWrite(value)` then `central.setValue`.
   */
  async #writeRaw(channelAddress: string, parameter: string, value: HmValue): Promise<void> {
    const deviceAddress = deviceAddressOf(channelAddress);
    const device = this.#devicesByAddress.get(deviceAddress);
    if (device === undefined) {
      throw new ValidationError(
        `Unknown device "${deviceAddress}" for channel "${channelAddress}".`,
      );
    }
    const dpId = dpkToUniqueId(
      makeDpk(device.interfaceId, channelAddress, ParamsetKey.VALUES, parameter),
    );
    const dp = this.#dataPointsById.get(dpId);
    if (dp === undefined) {
      throw new ValidationError(
        `Unknown data point ${channelAddress} ${parameter} on device "${deviceAddress}".`,
      );
    }
    const ccu = dp.prepareWrite(value);
    await this.#central.setValue(dp.dpk, ccu);
  }

  #indexDevice(device: ModelDevice): void {
    this.#devicesByAddress.set(device.address, device);
    for (const dp of device.allDataPoints()) {
      this.#dataPointsById.set(dp.id, dp);
    }
  }

  #removeDevice(address: string): void {
    const device = this.#devicesByAddress.get(address);
    if (device === undefined) return;
    for (const dp of device.allDataPoints()) {
      this.#dataPointsById.delete(dp.id);
    }
    this.#devicesByAddress.delete(address);
  }

  #unsubscribe(): void {
    for (const off of this.#unsubscribers.splice(0)) off();
  }

  /** The interfaces that did not answer the start were found out before anyone could listen. */
  #tellMissingInterfaces(): void {
    for (const { interfaceId, state } of this.#central.connections()) {
      if (state !== ClientState.CONNECTED) this.#emitter.emit('connection', { interfaceId, state });
    }
  }

  /** So were the values that could not be read; the central goes on asking for them. */
  #tellUnreadValues(): void {
    const at = Date.now();
    for (const dpk of this.#central.unreadValues()) this.#onValueUnread(dpk, at, false);
  }

  #subscribe(): void {
    const bus = this.#central.eventBus;
    this.#unsubscribers.push(
      bus.subscribe({
        type: 'valueReceived',
        handler: (event) =>
          this.#onValueReceived(event.dpk, event.value, event.receivedAt, event.origin === 'event'),
      }),
      bus.subscribe({
        type: 'valueUnread',
        handler: (event) => this.#onValueUnread(event.dpk, event.at, event.kept),
      }),
      bus.subscribe({
        type: 'deviceAdded',
        handler: (event) => this.#onDeviceAdded(event.address),
      }),
      bus.subscribe({
        type: 'deviceUpdated',
        handler: (event) => this.#onDeviceUpdated(event.address),
      }),
      bus.subscribe({
        type: 'deviceRemoved',
        handler: (event) => this.#onDeviceRemoved(event.address),
      }),
      bus.subscribe({
        type: 'connectionStateChanged',
        handler: (event) =>
          this.#emitter.emit('connection', {
            interfaceId: event.interfaceId,
            state: event.state,
          }),
      }),
      bus.subscribe({
        type: 'systemError',
        handler: (event) =>
          this.#emitter.emit(
            'error',
            new Error(`[${event.interfaceId}] system error ${event.code}: ${event.message}`),
          ),
      }),
      bus.subscribe({
        type: 'ready',
        handler: () => this.#emitter.emit('ready'),
      }),
    );
  }

  /**
   * Apply any values the central has already cached (e.g. seeded at start before
   * the facade subscribed) onto the freshly-built data points. Silent: this is a
   * one-shot catch-up, not a live change, so it emits no `valueChanged`.
   */
  #backfillSeededValues(
    dataPoints: Iterable<GenericDataPoint> = this.#dataPointsById.values(),
  ): void {
    for (const dp of dataPoints) {
      const entry = this.#central.getValueEntry(dp.dpk);
      if (entry === undefined) continue;
      dp.applyCcuValue(entry.value, entry.at);
    }
  }

  /**
   * An ACTION parameter (`PRESS_SHORT`, `PRESS_LONG`, …) is an occurrence, not a
   * state: every press arrives as the same `true`, so "unchanged" must not
   * swallow it. A pushed event of an ACTION parameter is always emitted; a
   * seeded read-back of one never is (it would replay an old press).
   */
  #onValueReceived(dpk: DataPointKey, value: unknown, receivedAt: number, pushed: boolean): void {
    const dp = this.#dataPointsById.get(dpkToUniqueId(dpk));
    if (dp === undefined) return;
    const result = dp.applyCcuValue(value, receivedAt);
    const occurrence = dp.type === ParameterType.ACTION;
    // One that cannot be converted is still not known.
    const knownAgain = result.next !== null && this.#toldUnread.delete(dp.id);
    const isTold = occurrence ? pushed : result.changed;
    if (!isTold && !knownAgain) return;
    const channel = dp.dpk.channelAddress;
    const point = {
      dpId: dp.id,
      device: deviceAddressOf(channel),
      channel,
      parameter: dp.parameter,
      value: result.next,
      ts: receivedAt,
    };
    if (isTold) this.#emitter.emit('valueChanged', { ...point, prevValue: result.prev });
    else this.#emitter.emit('valueConfirmed', point);
  }

  /** A value was not read again: it is `null` from now on unless `kept`, and that is told. */
  #onValueUnread(dpk: DataPointKey, at: number, kept: boolean): void {
    const dp = this.#dataPointsById.get(dpkToUniqueId(dpk));
    if (dp === undefined) return;
    const { changed, prev } = kept ? { changed: false, prev: dp.value } : dp.forget();
    const channel = dp.dpk.channelAddress;
    const point = {
      dpId: dp.id,
      device: deviceAddressOf(channel),
      channel,
      parameter: dp.parameter,
      prevValue: prev,
      ts: at,
    };
    this.#toldUnread.add(dp.id);
    this.#emitter.emit('valueUnread', { ...point, kept });
    if (changed) this.#emitter.emit('valueChanged', { ...point, value: null });
  }

  #onDeviceAdded(address: string): void {
    const node = this.#central.registry.get(address);
    if (node !== undefined) {
      this.#removeDevice(address);
      const device = buildDevice(node);
      this.#indexDevice(device);
      // It may have sent a value already.
      this.#backfillSeededValues(device.allDataPoints());
    }
    this.#rebuildCustomEntities();
    this.#emitter.emit('deviceAdded', { device: address });
  }

  /** A known device was re-discovered: replace the model object and tell consumers. */
  #onDeviceUpdated(address: string): void {
    const node = this.#central.registry.get(address);
    if (node === undefined) return;
    this.#removeDevice(address);
    const device = buildDevice(node);
    this.#indexDevice(device);
    // The rebuilt data points start empty: carry the cached values over, silently.
    this.#backfillSeededValues(device.allDataPoints());
    this.#rebuildCustomEntities();
    this.#emitter.emit('deviceUpdated', {
      device: address,
      snapshot: toHmDevice(
        device,
        this.#roomsByDevice.get(address),
        this.#functionsByDevice.get(address),
        this.#renamedNames,
      ),
      replaced: true,
    });
  }

  #onDeviceRemoved(address: string): void {
    for (const dp of this.#devicesByAddress.get(address)?.allDataPoints() ?? []) {
      this.#toldUnread.delete(dp.id);
    }
    this.#removeDevice(address);
    this.#rebuildCustomEntities();
    this.#emitter.emit('deviceRemoved', { device: address });
  }

  /** Resolve a {@link DataPointRef} to its live {@link GenericDataPoint}. */
  #resolveDataPoint(ref: DataPointRef): GenericDataPoint {
    if (typeof ref === 'string') {
      const dp = this.#dataPointsById.get(ref.toLowerCase());
      if (dp === undefined) {
        throw new ValidationError(`Unknown data point id "${ref}".`);
      }
      return dp;
    }
    // `channel` may be a numeric index, a numeric string, or already a full
    // channel address (`DEV:idx`). Only concatenate when it is a bare index;
    // otherwise use it verbatim to avoid producing `DEV:DEV:idx`.
    const channel = ref.channel;
    const channelAddress =
      typeof channel === 'string' && (channel.includes(':') || channel.startsWith(`${ref.device}:`))
        ? channel
        : `${ref.device}:${channel}`;
    const device = this.#devicesByAddress.get(ref.device);
    if (device === undefined) {
      throw new ValidationError(`Unknown device "${ref.device}".`);
    }
    const dpId = dpkToUniqueId(
      makeDpk(device.interfaceId, channelAddress, ParamsetKey.VALUES, ref.parameter),
    );
    const dp = this.#dataPointsById.get(dpId);
    if (dp === undefined) {
      throw new ValidationError(
        `Unknown data point ${channelAddress} ${ref.parameter} on device "${ref.device}".`,
      );
    }
    return dp;
  }

  /**
   * Best-effort hub initialisation, run at the end of {@link Homematic.start}.
   * If a {@link HubFetcher} is available (credentials present), fetch the
   * system-variable + program snapshots and the rooms/functions mapping. Every
   * fetch is isolated: a failure on the real CCU (e.g. a ReGa script that errors
   * on a given firmware) is logged and swallowed so it never wedges start().
   */
  async #initHub(): Promise<void> {
    this.#hub = this.#central.getHubFetcher();
    if (this.#hub === undefined) return;
    const hub = this.#hub;
    await this.#tryHub('system variables', async () => {
      this.#sysvars = await hub.fetchSystemVariables();
    });
    await this.#tryHub('programs', async () => {
      this.#programs = await hub.fetchPrograms();
    });
    await this.#tryHub('rooms/functions', async () => {
      const { rooms, functions } = await hub.fetchRoomsFunctions();
      this.#applyRoomsFunctions(rooms, functions);
    });
  }

  /** Run a best-effort hub fetch; isolate + log any failure (never throws). */
  async #tryHub(label: string, fn: () => Promise<void>): Promise<void> {
    try {
      await fn();
    } catch (error: unknown) {
      // Hub metadata is best-effort: a failure must not fail start(). Surface it
      // for diagnostics without re-emitting it as a public `error` event.
      console.warn(`nodehomematic: hub fetch "${label}" failed`, error);
    }
  }

  /**
   * Aggregate the channel-address-keyed rooms/functions maps to the DEVICE level
   * (union of every channel's entries, plus any entry keyed by the bare device
   * address) and store them for {@link Homematic.devices} to merge in. Replaces
   * any previous mapping.
   */
  #applyRoomsFunctions(
    rooms: ReadonlyMap<string, readonly string[]>,
    functions: ReadonlyMap<string, readonly string[]>,
  ): void {
    this.#roomsByDevice = aggregateByDevice(rooms);
    this.#functionsByDevice = aggregateByDevice(functions);
  }

  /** Resolve a program id-or-name to its id via the snapshot, or throw. */
  #resolveProgramId(idOrName: string): string {
    const byId = this.#programs.find((p) => p.id === idOrName);
    if (byId !== undefined) return byId.id;
    const byName = this.#programs.find((p) => p.name === idOrName);
    if (byName !== undefined) return byName.id;
    throw new ValidationError(`Unknown program "${idOrName}".`);
  }

  /** Return the management service (built on first use), or throw before start(). */
  #requireManagement(): CcuManagement {
    if (!this.#started) {
      throw new ValidationError('Homematic is not started; call start() first.');
    }
    this.#management ??= this.#central.getManagement();
    return this.#management;
  }

  /** Return the bound hub fetcher, or throw if none (no credentials). */
  #requireHub(): HubFetcher {
    if (this.#hub === undefined) {
      throw new ValidationError('Hub is unavailable (no WebUI credentials configured).');
    }
    return this.#hub;
  }

  /** Throw unless `start()` has run and `address` is a known device. */
  #requireKnownDevice(address: string): ModelDevice {
    if (!this.#started) {
      throw new ValidationError('Homematic is not started; call start() first.');
    }
    const device = this.#devicesByAddress.get(address);
    if (device === undefined) throw new ValidationError(`Unknown device "${address}".`);
    return device;
  }

  /** A known device address, or a known channel address (its device). */
  #requireKnownAddress(address: string): ModelDevice {
    return address.includes(':')
      ? this.#requireKnownChannel(address)
      : this.#requireKnownDevice(address);
  }

  /** Channel type from the model; `undefined` for an unknown channel. */
  #channelType(channelAddress: string): string | undefined {
    return this.#devicesByAddress.get(deviceAddressOf(channelAddress))?.channel(channelAddress)
      ?.type;
  }

  /** The `getLinks(sender, 0)` row for one pair, if the CCU lists it. */
  async #findLink(
    interfaceId: string,
    sender: string,
    receiver: string,
  ): Promise<ParsedLink | undefined> {
    const raw = await this.#central.getLinks(interfaceId, sender, GET_LINKS_FLAGS);
    return parseLinks(raw).find((link) => link.sender === sender && link.receiver === receiver);
  }

  /** `null` outside the catalogue's pair; else the receiver paramset, classified. */
  async #readLinkProfile(link: ParsedLink): Promise<HmLinkProfile | null> {
    if (!isSwitchLinkPair(this.#channelType(link.sender), this.#channelType(link.receiver))) {
      return null;
    }
    const receiverDevice = this.#devicesByAddress.get(deviceAddressOf(link.receiver));
    if (receiverDevice === undefined) return null;
    const paramset = await this.#central.readParamset(
      receiverDevice.interfaceId,
      link.receiver,
      link.sender,
    );
    return classifyLinkParamset(paramset);
  }

  /** The names/rooms service (needs `start()`; a script without credentials throws). */
  #requireTopology(): CcuTopology {
    return this.#requireManagement().topology();
  }

  /** Keep the names a rename made the CCU store, for `devices()`. */
  #rememberNames(named: readonly HmNamedObject[]): void {
    for (const entry of named) this.#renamedNames.set(entry.address, entry.name);
  }

  /** Throw unless `start()` has run and `channelAddress` is a known channel. */
  #requireKnownChannel(channelAddress: string): ModelDevice {
    if (!this.#started) {
      throw new ValidationError('Homematic is not started; call start() first.');
    }
    const deviceAddress = deviceAddressOf(channelAddress);
    const device = this.#devicesByAddress.get(deviceAddress);
    if (device === undefined || device.channel(channelAddress) === undefined) {
      throw new ValidationError(`Unknown channel "${channelAddress}".`);
    }
    return device;
  }

  /**
   * `Channel._has_central_link`: metadata `PRESS_SHORT > 0`. A metadata fault
   * is "no central link" (aiohomematic catches `BaseHomematicException` here).
   */
  async #hasCentralLink(interfaceId: string, channelAddress: string): Promise<boolean> {
    try {
      const metadata = await this.#central.getMetadata(
        interfaceId,
        channelAddress,
        REPORT_VALUE_USAGE_DATA,
      );
      return metadataHasCentralLink(metadata);
    } catch (err: unknown) {
      if (err instanceof BaseHomematicError) return false;
      throw err;
    }
  }

  /** Find the interfaceId owning a channel via its parent device. */
  #interfaceIdForChannel(channelAddress: string): string {
    const deviceAddress = deviceAddressOf(channelAddress);
    const device = this.#devicesByAddress.get(deviceAddress);
    if (device === undefined) {
      throw new ValidationError(
        `Unknown device "${deviceAddress}" for channel "${channelAddress}".`,
      );
    }
    return device.interfaceId;
  }
}

/** Map a {@link ParameterData} to a public {@link HmConfigParam}. */
function toConfigParam(parameter: string, data: ParameterData): HmConfigParam {
  const operations = data.OPERATIONS ?? 0;
  return {
    parameter,
    type: data.TYPE,
    flags: data.FLAGS ?? 0,
    writable: isWritable(operations),
    ...(typeof data.MIN === 'number' ? { min: data.MIN } : {}),
    ...(typeof data.MAX === 'number' ? { max: data.MAX } : {}),
    ...(data.DEFAULT !== undefined ? { default: coerceUnknownToHmValue(data.DEFAULT) } : {}),
    ...(data.UNIT !== undefined ? { unit: data.UNIT } : {}),
    ...(data.VALUE_LIST !== undefined ? { valueList: data.VALUE_LIST } : {}),
  };
}

/** Reduce an untrusted CCU scalar to an {@link HmValue}. */
function coerceUnknownToHmValue(value: unknown): HmValue {
  if (value === null || value === undefined) return null;
  if (typeof value === 'boolean' || typeof value === 'number' || typeof value === 'string') {
    return value;
  }
  if (typeof value === 'bigint') return Number(value);
  try {
    return JSON.stringify(value) ?? null;
  } catch {
    return null;
  }
}

/** Map a {@link GenericDataPoint} to its public snapshot. */
function toHmDataPoint(dp: GenericDataPoint): HmDataPoint {
  const min = dp.min;
  const max = dp.max;
  return {
    id: dp.id,
    parameter: dp.parameter,
    type: dp.type,
    value: dp.value,
    readable: dp.readable,
    writable: dp.writable,
    hasEvents: dp.hasEvents,
    ...(dp.unit !== undefined ? { unit: dp.unit } : {}),
    ...(dp.valueList !== undefined ? { valueList: dp.valueList } : {}),
    ...(min !== undefined ? { min } : {}),
    ...(max !== undefined ? { max } : {}),
  };
}

/**
 * Map a live {@link CustomEntity} to its public {@link HmCustomEntity} snapshot
 * by reading its current getters. The discriminated union is keyed by `kind`.
 */
function toHmCustomEntity(entity: CustomEntity): HmCustomEntity {
  const device = entity.deviceAddress;
  const channel = entity.primaryChannelAddress;
  if (entity instanceof ClimateEntity) {
    return {
      kind: 'climate',
      device,
      channel,
      currentTemperature: entity.currentTemperature,
      targetTemperature: entity.targetTemperature,
      currentHumidity: entity.currentHumidity,
      minTemp: entity.minTemp,
      maxTemp: entity.maxTemp,
      targetTemperatureStep: entity.targetTemperatureStep,
      mode: entity.mode,
      preset: entity.preset,
      activity: entity.activity,
    };
  }
  if (entity instanceof SwitchEntity) {
    return { kind: 'switch', device, channel, isOn: entity.isOn };
  }
  if (entity instanceof DimmerEntity) {
    return { kind: 'light', device, channel, isOn: entity.isOn, brightness: entity.brightness };
  }
  if (entity instanceof CoverEntity) {
    return {
      kind: entity.kind === 'blind' ? 'blind' : 'cover',
      device,
      channel,
      channels: entity.channelAddresses,
      statusChannels: entity.statusChannelAddresses,
      currentPosition: entity.currentPosition,
      isClosed: entity.isClosed,
      travel: entity.travel,
      ...(entity instanceof BlindEntity ? { currentTiltPosition: entity.currentTiltPosition } : {}),
    };
  }
  if (entity instanceof IpLockEntity || entity instanceof RfLockEntity) {
    return {
      kind: 'lock',
      device,
      channel,
      isLocked: entity.isLocked,
      isKnown: entity.isKnown,
    };
  }
  throw new ValidationError(`Unsupported custom entity kind "${entity.kind}".`);
}

/**
 * Map a {@link ModelDevice} to its public snapshot, overlaying any hub-derived
 * `rooms`/`functions` (union with the model's own, de-duplicated, order-stable).
 */
function toHmDevice(
  device: ModelDevice,
  hubRooms?: readonly string[],
  hubFunctions?: readonly string[],
  renamed?: ReadonlyMap<string, string>,
): HmDevice {
  const channels: HmChannel[] = device.channels.map((channel) => ({
    address: channel.address,
    index: channel.index,
    ...(channel.type !== undefined ? { type: channel.type } : {}),
    name: renamed?.get(channel.address) ?? channel.name ?? null,
    dataPoints: channel.dataPoints.map(toHmDataPoint),
  }));
  const rooms = unionStrings(device.rooms, hubRooms);
  const functions = unionStrings(device.functions, hubFunctions);
  return {
    address: device.address,
    type: device.type,
    name: renamed?.get(device.address) ?? device.name ?? null,
    ...(rooms !== undefined ? { rooms } : {}),
    ...(functions !== undefined ? { functions } : {}),
    ...(device.firmware !== undefined ? { firmware: device.firmware } : {}),
    ...(device.availableFirmware !== undefined
      ? { availableFirmware: device.availableFirmware }
      : {}),
    ...(device.updatable !== undefined ? { updatable: device.updatable } : {}),
    ...(device.firmwareUpdateState !== undefined
      ? { firmwareUpdateState: device.firmwareUpdateState }
      : {}),
    channels,
  };
}

/** Map a {@link SystemVariable} to its public {@link HmSysVar} snapshot. */
function toHmSysVar(sysvar: SystemVariable): HmSysVar {
  return {
    id: sysvar.id,
    name: sysvar.name,
    type: sysvar.type,
    value: sysvar.value,
    writable: sysvar.writable,
    isInternal: sysvar.isInternal,
    ...(sysvar.unit !== undefined ? { unit: sysvar.unit } : {}),
    ...(sysvar.valueList !== undefined ? { valueList: sysvar.valueList } : {}),
    ...(sysvar.min !== undefined ? { min: sysvar.min } : {}),
    ...(sysvar.max !== undefined ? { max: sysvar.max } : {}),
  };
}

/** Map a {@link HmProgramRecord} to its public {@link HmProgram} snapshot. */
function toHmProgram(program: HmProgramRecord): HmProgram {
  return {
    id: program.id,
    name: program.name,
    isActive: program.isActive,
    isInternal: program.isInternal,
    ...(program.lastExecuteTime !== undefined ? { lastExecuteTime: program.lastExecuteTime } : {}),
  };
}

/**
 * Aggregate a channel-address-keyed map (`DEV:idx` → names) to the device level
 * (`DEV` → union of all its channels' names). An entry keyed by the bare device
 * address is included verbatim. Order-stable, de-duplicated.
 */
function aggregateByDevice(
  byChannel: ReadonlyMap<string, readonly string[]>,
): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const [address, names] of byChannel) {
    const deviceAddress = deviceAddressOf(address);
    const existing = out.get(deviceAddress) ?? [];
    for (const name of names) {
      if (!existing.includes(name)) existing.push(name);
    }
    out.set(deviceAddress, existing);
  }
  return out;
}

/**
 * Union two optional string lists into one (de-duplicated, order-stable: base
 * first, then any new extras). Returns `undefined` when both are empty so the
 * snapshot omits the field rather than carrying an empty array.
 */
function unionStrings(
  base: readonly string[] | undefined,
  extra: readonly string[] | undefined,
): readonly string[] | undefined {
  if ((base === undefined || base.length === 0) && (extra === undefined || extra.length === 0)) {
    return undefined;
  }
  const out: string[] = [];
  for (const name of base ?? []) {
    if (!out.includes(name)) out.push(name);
  }
  for (const name of extra ?? []) {
    if (!out.includes(name)) out.push(name);
  }
  return out;
}
