/**
 * Minimal in-process fake CCU for integration testing the transport layer.
 *
 * It speaks two protocols over a single `node:http` server bound to an
 * ephemeral port:
 *   - XML-RPC at `/`  — the interface endpoint the {@link XmlRpcClient} talks to
 *     (init/ping/listDevices/getDeviceDescription/getValue/setValue/...).
 *   - JSON-RPC at `/api/homematic.cgi` — the CCU WebUI endpoint the
 *     {@link JsonRpcClient} talks to (Session.login/Device.listAllDetail/...).
 *
 * It uses the REAL serializer/parser so the wire format is exercised end to
 * end. State (registered callback URL, stored values) is held in memory and is
 * inspectable by the test. It can also push an `event(...)` back to the
 * registered callback URL via {@link FakeCcu.emitEvent}, simulating a CCU push.
 *
 * Test support code: lives under `tests/`, so the ESLint type-checked rules are
 * relaxed — but it is still written cleanly and fully typed.
 */
import {
  createServer,
  request,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import { parseXmlRpc } from '../../../src/transport/xmlrpc/parse.js';
import {
  serializeFault,
  serializeMethodCall,
  serializeMethodResponse,
} from '../../../src/transport/xmlrpc/serialize.js';
import type {
  DeviceDescription,
  ParameterData,
  XmlRpcValue,
} from '../../../src/transport/xmlrpc/types.js';
import { FakeRegaTopology } from './fake-rega-topology.js';

/** A JSON-RPC error envelope field. */
interface JsonRpcError {
  readonly code: number;
  readonly message: string;
}

/** Construction options for {@link FakeCcu}. */
export interface FakeCcuOptions {
  /** Expected WebUI username for `Session.login`. Defaults to `'Admin'`. */
  readonly username?: string;
  /** Expected WebUI password for `Session.login`. Defaults to `'secret'`. */
  readonly password?: string;
  /**
   * Extra device descriptions appended to the canned set for this instance.
   * Lets a test advertise additional devices (e.g. a switch that maps to a
   * custom entity) WITHOUT changing the canned defaults other tests rely on.
   */
  readonly extraDevices?: readonly DeviceDescription[];
  /**
   * Extra paramset descriptions, keyed by `${channelAddress}|${paramsetKey}`,
   * merged on top of the canned paramsets for this instance.
   */
  readonly extraParamsets?: Readonly<Record<string, Record<string, ParameterData>>>;
  /**
   * When true, `Device.listAllDetail` returns a JSON-RPC error so name reads
   * fail. Discovery must still complete.
   */
  readonly failDeviceDetails?: boolean;
  /**
   * When true, JSON-RPC sessions behave like a real CCU: each login issues a
   * new id, a call with an unknown id is `access denied`, and {@link reboot}
   * wipes every session. Off by default (one fixed id, never checked).
   */
  readonly strictSessions?: boolean;
  /** Serve only {@link extraDevices}: one fake per interface needs addresses of its own. */
  readonly onlyExtraDevices?: boolean;
}

/** One `reportValueUsage` call the fake CCU has seen. */
export interface ReportValueUsageCall {
  readonly address: string;
  readonly valueId: string;
  readonly refCounter: number;
}

/** A direct link served by `getLinks`. */
export interface FakeDirectLink {
  readonly sender: string;
  readonly receiver: string;
  readonly name: string;
  readonly description?: string;
}

/** One link-management call (`addLink` / `removeLink` / link `putParamset`). */
export interface FakeLinkCall {
  readonly method: 'addLink' | 'removeLink' | 'putParamset';
  readonly params: readonly XmlRpcValue[];
}

/** Records of a callback (de)registration the fake CCU has seen. */
export interface RegistrationRecord {
  readonly callbackUrl: string;
  readonly interfaceId: string;
}

const SESSION_ID = 'SESSIONID123';

/**
 * Canned device descriptions returned by `listDevices`: one device with a
 * MAINTENANCE channel (`:0`) and a SHUTTER_CONTACT channel (`:1`) that exposes
 * VALUES, MASTER and LINK paramsets. PARENT/CHILDREN are wired so the graph
 * builder links them.
 */
const CANNED_DEVICES: readonly DeviceDescription[] = [
  {
    ADDRESS: 'VCU0000001',
    TYPE: 'HmIP-SWDO',
    // Mirror a real CCU device descriptor's firmware fields.
    FIRMWARE: '1.18.24',
    AVAILABLE_FIRMWARE: '1.18.24',
    UPDATABLE: true,
    FIRMWARE_UPDATE_STATE: 'UP_TO_DATE',
    PARAMSETS: ['MASTER'],
    CHILDREN: ['VCU0000001:0', 'VCU0000001:1'],
  },
  {
    ADDRESS: 'VCU0000001:0',
    TYPE: 'MAINTENANCE',
    PARENT: 'VCU0000001',
    PARAMSETS: ['MASTER'],
  },
  {
    ADDRESS: 'VCU0000001:1',
    TYPE: 'SHUTTER_CONTACT',
    PARENT: 'VCU0000001',
    PARAMSETS: ['VALUES', 'MASTER', 'LINK'],
    DIRECTION: 1,
  },
];

/** Operations bitmask shortcuts (READ=1, WRITE=2, EVENT=4). */
const READ_WRITE_EVENT = 1 | 2 | 4;
const READ_EVENT = 1 | 4;
const READ_WRITE = 1 | 2;

/** Canned paramset descriptions keyed by `${channelAddress}|${paramsetKey}`. */
const CANNED_PARAMSETS: Readonly<Record<string, Record<string, ParameterData>>> = {
  'VCU0000001:1|VALUES': {
    STATE: { TYPE: 'BOOL', OPERATIONS: READ_WRITE_EVENT, FLAGS: 1 },
    LEVEL: { TYPE: 'FLOAT', OPERATIONS: READ_EVENT, FLAGS: 1, MIN: 0, MAX: 1 },
  },
  'VCU0000001:1|MASTER': {
    CYCLIC_INFO_MSG: { TYPE: 'BOOL', OPERATIONS: READ_WRITE, FLAGS: 1 },
    CYCLIC_INFO_MSG_DIS: {
      TYPE: 'INTEGER',
      OPERATIONS: READ_WRITE,
      FLAGS: 1,
      MIN: 0,
      MAX: 100,
      DEFAULT: 28,
    },
  },
  'VCU0000001:0|MASTER': {
    DUTY_CYCLE: { TYPE: 'BOOL', OPERATIONS: 1, FLAGS: 1 },
  },
  'VCU0000001|MASTER': {},
};

/** Canned detail list returned by `Device.listAllDetail`. */
const CANNED_DEVICE_DETAIL: ReadonlyArray<Record<string, unknown>> = [
  {
    id: '4711',
    address: 'VCU0000001',
    name: 'Window Contact',
    type: 'HmIP-SWDO',
    channels: [{ address: 'VCU0000001:1', name: 'Window Contact Sensor' }],
  },
];

/** Canned room list returned by `Room.getAll`. */
const CANNED_ROOMS: ReadonlyArray<Record<string, unknown>> = [
  { id: '1234', name: 'Living Room', channelIds: ['VCU0000001:1'] },
];

/** Canned function list returned by `Subsection.getAll`. */
const CANNED_SUBSECTIONS: ReadonlyArray<Record<string, unknown>> = [
  { id: '5678', name: 'Security', channelIds: ['VCU0000001:1'] },
];

/**
 * Canned system variables returned by `SysVar.getAll`. One writable (its ReGa
 * description carries the `HAHM` extended-sysvar marker) and one read-only.
 */
const SYSVAR_WRITABLE_NAME = 'HM_Presence';
const SYSVAR_READONLY_NAME = 'HM_Temperature';
const CANNED_SYSVARS: ReadonlyArray<Record<string, unknown>> = [
  {
    id: '20001',
    name: SYSVAR_WRITABLE_NAME,
    type: 'LOGIC',
    value: 'true',
    unit: '',
    isInternal: false,
  },
  {
    id: '20002',
    name: SYSVAR_READONLY_NAME,
    type: 'FLOAT',
    value: '21.5',
    unit: '°C',
    isInternal: false,
  },
];

/** ReGa sysvar descriptions: only the writable var carries the HAHM marker. */
const CANNED_SYSVAR_DESCRIPTIONS: ReadonlyArray<Record<string, unknown>> = [
  { id: '20001', description: 'extended HAHM presence flag' },
  { id: '20002', description: 'plain temperature sensor' },
];

/** Canned programs returned by `Program.getAll`. */
const PROGRAM_NAME = 'Goodnight';
const CANNED_PROGRAMS: ReadonlyArray<Record<string, unknown>> = [
  { id: '30001', name: PROGRAM_NAME, isActive: true, isInternal: false },
  { id: '30002', name: 'Wakeup', isActive: false, isInternal: false },
];

/** Canned ReGa program descriptions. */
const CANNED_PROGRAM_DESCRIPTIONS: ReadonlyArray<Record<string, unknown>> = [
  { id: '30001', description: 'goodnight scene' },
  { id: '30002', description: 'wakeup scene' },
];

/** Channel address used as the rooms/functions key in the canned ReGa output. */
const ROOMS_FUNCTIONS_CHANNEL = 'VCU0000001:1';
const ROOMS_FUNCTIONS_RESULT = JSON.stringify({
  rooms: { [ROOMS_FUNCTIONS_CHANNEL]: ['Kitchen'] },
  functions: { [ROOMS_FUNCTIONS_CHANNEL]: ['Light'] },
});

/** Supported XML-RPC method names, for `system.listMethods`. */
const XML_RPC_METHODS: readonly string[] = [
  'init',
  'ping',
  'listDevices',
  'getDeviceDescription',
  'getParamsetDescription',
  'getParamset',
  'getValue',
  'setValue',
  'putParamset',
  'installFirmware',
  'getLinks',
  'getMetadata',
  'reportValueUsage',
  'addLink',
  'removeLink',
  'getVersion',
  'system.listMethods',
];

export class FakeCcu {
  private readonly username: string;
  private readonly password: string;
  private readonly httpServer: Server;
  private boundPort = 0;

  /** Last callback (re)registration recorded via `init(url, interfaceId)`. */
  private registration: RegistrationRecord | undefined;
  /** Last de-registration recorded via single-arg `init(url)`. */
  private deregistration: string | undefined;
  /** Stored channel/parameter values, keyed by `${address}|${parameter}`. */
  private readonly values = new Map<string, XmlRpcValue>();
  /** System-variable writes seen, keyed by name → last written value. */
  private readonly sysvarWrites = new Map<string, unknown>();
  /** Program ids executed, in order. */
  private readonly programExecutions: string[] = [];
  /** Device addresses passed to `installFirmware`, in order. */
  private readonly firmwareInstalls: string[] = [];
  /** `reportValueUsage` calls, in order (recorded even when the call faults). */
  private readonly valueUsageCalls: ReportValueUsageCall[] = [];
  /** `reportValueUsage` metadata, keyed by channel address → value id → counter. */
  private readonly valueUsage = new Map<string, Record<string, number>>();
  /** Direct links returned by `getLinks`. */
  private readonly directLinks: FakeDirectLink[] = [];
  /** Receiver link paramset values, keyed `${receiver}|${sender}`. */
  private readonly linkValues = new Map<string, Record<string, XmlRpcValue>>();
  /** `addLink` / `removeLink` / link `putParamset` calls, in order. */
  private readonly linkCallLog: FakeLinkCall[] = [];
  /** ReGa names and rooms answered for the `! nodehomematic:` scripts. */
  public readonly rega: FakeRegaTopology;
  /** When set, `reportValueUsage` answers with this fault string. */
  private reportValueUsageFault: string | undefined;
  /** When true, `Device.listAllDetail` is a JSON-RPC error. */
  private readonly failDeviceDetails: boolean;
  /** Names the CCU WebUI now reports (a rename done on the CCU), by address. */
  private readonly detailNames = new Map<string, string>();
  /** When true, every XML-RPC request is refused (simulated outage). */
  private down = false;
  /** When true, requests are accepted and never answered. */
  private silent = false;
  /** How many of the next callback registrations fault. */
  private initFaults = 0;
  /** `${address}|${parameter}` whose `getValue` faults. */
  private readonly valueFaults = new Set<string>();
  /** Run before each value read is answered (a test changes the world mid-read). */
  private beforeRead: ((address: string) => void) | undefined;
  /** The next read of `address` is answered once `until` resolved. */
  private delayedRead:
    | { readonly address: string; readonly until: () => Promise<void> }
    | undefined;
  /** Channels whose paramset descriptions fault. */
  private readonly undescribed = new Set<string>();
  /** Run before a de-registration (`init` with one argument) is answered. */
  private beforeDeinit: (() => void) | undefined;
  /** Run before a registration is answered. */
  private beforeInit: (() => void) | undefined;
  /** `next`: the next ping is held; else what answers the one held. */
  private heldPing: 'next' | (() => void) | undefined;
  /** How many of the next pings are never answered. */
  private pingsToIgnore = 0;
  /** Devices whose value reads are never answered, while everything else is. */
  private readonly silentDevices = new Set<string>();
  /** `${address}|${parameter}` the VALUES paramset leaves out of its answer. */
  private readonly omitted = new Set<string>();
  /** While true, registrations are held; {@link releaseInits} answers them. */
  private initsHeld: Array<() => void> | undefined;
  /** When true, no PONG is pushed. */
  private pongsMuted = false;
  /** Callback registrations accepted. */
  private registrations = 0;
  /** XML-RPC requests received, answered or not. */
  private requests = 0;
  /** Channel address of every value read received, answered or not. */
  public readonly readLog: string[] = [];
  /** XML-RPC method names served or refused, in order. */
  private readonly methodLog: string[] = [];
  /** When true, the WebUI answers HTTP 503 (a CCU still booting). */
  private webUiBooting = false;
  private readonly strictSessions: boolean;
  private readonly liveSessions = new Set<string>();
  private sessionSeq = 0;
  private loginRequests = 0;
  private serviceMessageScripts = 0;
  /** When true, `system.listMethods` faults (forces the getVersion fallback). */
  private listMethodsFails = false;
  /** Count of `getParamsetDescription` calls served (for warm-start assertions). */
  private paramsetFetchCount = 0;
  /** Device descriptions served by `listDevices` (canned + any extras). */
  private devices: readonly DeviceDescription[];
  /** Paramset descriptions (canned + any extras), keyed `${channel}|${key}`. */
  private paramsets: Readonly<Record<string, Record<string, ParameterData>>>;

  public constructor(options: FakeCcuOptions = {}) {
    this.username = options.username ?? 'Admin';
    this.password = options.password ?? 'secret';
    this.devices = [
      ...(options.onlyExtraDevices === true ? [] : CANNED_DEVICES),
      ...(options.extraDevices ?? []),
    ];
    this.paramsets = { ...CANNED_PARAMSETS, ...(options.extraParamsets ?? {}) };
    this.failDeviceDetails = options.failDeviceDetails ?? false;
    this.strictSessions = options.strictSessions ?? false;
    this.rega = new FakeRegaTopology(this.devices, cannedNames(), [
      { id: '1234', name: 'Living Room', channels: ['VCU0000001:1'] },
    ]);
    this.httpServer = createServer((req, res) => {
      this.handleRequest(req, res);
    });
  }

  /** Rename a device or channel as the CCU WebUI would: `Device.listAllDetail` reports it from now on. */
  public setDetailName(address: string, name: string): void {
    this.detailNames.set(address, name);
  }

  private deviceDetail(): ReadonlyArray<Record<string, unknown>> {
    const canned = new Set(CANNED_DEVICE_DETAIL.map((device) => device['address']));
    const paired = this.devices
      .filter(({ ADDRESS }) => !canned.has(ADDRESS) && this.detailNames.has(ADDRESS))
      .map(({ ADDRESS }) => ({ address: ADDRESS, name: '', channels: [] }));
    return [...CANNED_DEVICE_DETAIL, ...paired].map((device: Record<string, unknown>) => {
      const channels = device['channels'];
      return {
        ...device,
        name: this.detailNames.get(String(device['address'])) ?? device['name'],
        channels: Array.isArray(channels)
          ? channels.map((channel: Record<string, unknown>) => ({
              ...channel,
              name: this.detailNames.get(String(channel['address'])) ?? channel['name'],
            }))
          : channels,
      };
    });
  }

  /** Start listening, on an ephemeral port unless one is given. Resolves once the socket is bound. */
  public async start(port = 0): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error): void => {
        this.httpServer.removeListener('error', onError);
        reject(err);
      };
      this.httpServer.once('error', onError);
      this.httpServer.listen(port, '127.0.0.1', () => {
        this.httpServer.removeListener('error', onError);
        const address = this.httpServer.address() as AddressInfo | null;
        this.boundPort = address?.port ?? 0;
        resolve();
      });
    });
  }

  /** Stop listening and release the socket. */
  public async stop(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      this.httpServer.close((err) => {
        if (err) reject(err);
        else resolve();
      });
      this.httpServer.closeAllConnections();
    });
  }

  /** Accept requests without ever answering them (or answer again). */
  public setSilent(silent: boolean): void {
    this.silent = silent;
  }

  /** Make the next `count` callback registrations fault. */
  public failNextInits(count: number): void {
    this.initFaults = count;
  }

  /** Pair a device: `listDevices` lists it from now on (nothing is announced). */
  public addDevices(
    devices: readonly DeviceDescription[],
    paramsets: Readonly<Record<string, Record<string, ParameterData>>> = {},
  ): void {
    this.devices = [...this.devices, ...devices];
    this.paramsets = { ...this.paramsets, ...paramsets };
  }

  /** Announce every device, as a CCU does after a registration we answer with no known device. */
  public async announceAll(): Promise<void> {
    await this.emitNewDevices(this.devices.map(({ ADDRESS, TYPE }) => ({ ADDRESS, TYPE })));
  }

  /** Make `getParamsetDescription` of a channel fault (or answer again). */
  public failParamsetDescriptions(channelAddress: string, fails: boolean): void {
    if (fails) this.undescribed.add(channelAddress);
    else this.undescribed.delete(channelAddress);
  }

  /** Hold the next ping, and only that, until {@link releasePing}. */
  public holdNextPing(): void {
    this.heldPing = 'next';
  }

  /** Whether a ping is held. */
  public get isPingHeld(): boolean {
    return typeof this.heldPing === 'function';
  }

  /** Answer the held ping now. */
  public releasePing(): void {
    const held = this.heldPing;
    this.heldPing = undefined;
    if (typeof held === 'function') held();
  }

  /** Never answer the next `count` pings. */
  public ignoreNextPings(count: number): void {
    this.pingsToIgnore = count;
  }

  /** Never answer a value read of a device (or answer again); everything else is answered. */
  public setDeviceSilent(address: string, silent: boolean): void {
    if (silent) this.silentDevices.add(address);
    else this.silentDevices.delete(address);
  }

  /** Leave a value out of the VALUES paramset (or give it again). */
  public omitValue(address: string, parameter: string, omit: boolean): void {
    if (omit) this.omitted.add(valueKey(address, parameter));
    else this.omitted.delete(valueKey(address, parameter));
  }

  /** Hold every registration from here on, until {@link releaseInits}. */
  public holdInits(): void {
    this.initsHeld = [];
  }

  /** How many registrations are held. */
  public get heldInits(): number {
    return this.initsHeld?.length ?? 0;
  }

  /** Accept the held registrations now, and later ones at once. */
  public releaseInits(): void {
    const held = this.initsHeld ?? [];
    this.initsHeld = undefined;
    for (const answer of held) answer();
  }

  /** Answer pings without pushing their PONG (or push it again). */
  public mutePongs(muted: boolean): void {
    this.pongsMuted = muted;
  }

  /** Forget the callback, as a restart does that nobody noticed. */
  public forgetRegistration(): void {
    this.registration = undefined;
  }

  /** Callback registrations accepted so far. */
  public get registrationCount(): number {
    return this.registrations;
  }

  /** XML-RPC requests received so far, answered or not. */
  public get requestCount(): number {
    return this.requests;
  }

  /** Run `hook` before a de-registration is answered. */
  public onDeinit(hook: (() => void) | undefined): void {
    this.beforeDeinit = hook;
  }

  /** Run `hook` before a registration is answered. */
  public onInit(hook: (() => void) | undefined): void {
    this.beforeInit = hook;
  }

  /** Make reads of one value fault, and of the VALUES paramset holding it (or answer again). */
  public setValueFault(address: string, parameter: string, faults: boolean): void {
    if (faults) this.valueFaults.add(valueKey(address, parameter));
    else this.valueFaults.delete(valueKey(address, parameter));
  }

  /** Run `hook` before each value read is answered. */
  public onRead(hook: ((address: string) => void) | undefined): void {
    this.beforeRead = hook;
  }

  /** Answer the next read of a channel only after `until` resolved. */
  public delayRead(address: string, until: () => Promise<void>): void {
    this.delayedRead = { address, until };
  }

  /** How often an XML-RPC method was called. */
  public callCount(method: string): number {
    return this.methodLog.filter((name) => name === method).length;
  }

  /** The bound TCP port (meaningful only after {@link start} resolves). */
  public get port(): number {
    return this.boundPort;
  }

  /** The XML-RPC interface base URL (root path), e.g. `http://127.0.0.1:PORT/`. */
  public get xmlRpcUrl(): string {
    return `http://127.0.0.1:${this.boundPort}/`;
  }

  /** The JSON-RPC base URL (the client appends `/api/homematic.cgi`). */
  public get jsonRpcUrl(): string {
    return `http://127.0.0.1:${this.boundPort}`;
  }

  /** The callback URL + interfaceId recorded by the latest `init(url, id)`, if any. */
  public get lastRegistration(): RegistrationRecord | undefined {
    return this.registration;
  }

  /** The callback URL recorded by the latest single-arg `init(url)`, if any. */
  public get lastDeregistration(): string | undefined {
    return this.deregistration;
  }

  /** Read a value previously stored via `setValue` (or `undefined`). */
  public storedValue(address: string, parameter: string): XmlRpcValue | undefined {
    return this.values.get(valueKey(address, parameter));
  }

  /** The name of the canned WRITABLE system variable (HAHM marker). */
  public get writableSysVarName(): string {
    return SYSVAR_WRITABLE_NAME;
  }

  /** The name of the canned READ-ONLY system variable (no HAHM marker). */
  public get readonlySysVarName(): string {
    return SYSVAR_READONLY_NAME;
  }

  /** The name of the canned program. */
  public get programName(): string {
    return PROGRAM_NAME;
  }

  /** The last value written for a system variable by name, or `undefined`. */
  public sysVarWrite(name: string): unknown {
    return this.sysvarWrites.get(name);
  }

  /** True if a program with the given id was executed. */
  public didExecuteProgram(id: string): boolean {
    return this.programExecutions.includes(id);
  }

  /** True if `installFirmware` was called for the given device address. */
  public didInstallFirmware(deviceAddress: string): boolean {
    return this.firmwareInstalls.includes(deviceAddress);
  }

  /** `reportValueUsage` calls seen so far, in order. */
  public reportValueUsageCalls(): readonly ReportValueUsageCall[] {
    return [...this.valueUsageCalls];
  }

  /**
   * Remember a direct link so a later `getLinks` returns it. Its receiver link
   * paramset starts at the DEFAULTs of `${receiver}|LINK` (empty when none).
   */
  public addDirectLink(link: FakeDirectLink): void {
    this.directLinks.push({ ...link });
    this.linkValues.set(`${link.receiver}|${link.sender}`, this.linkDefaults(link.receiver));
  }

  /** The receiver link paramset of one link, or `undefined` without that link. */
  public linkParamset(receiver: string, sender: string): Record<string, XmlRpcValue> | undefined {
    const values = this.linkValues.get(`${receiver}|${sender}`);
    return values === undefined ? undefined : { ...values };
  }

  /** Overwrite some receiver link paramset values without a recorded call. */
  public setLinkParamset(
    receiver: string,
    sender: string,
    values: Record<string, XmlRpcValue>,
  ): void {
    const key = `${receiver}|${sender}`;
    this.linkValues.set(key, { ...(this.linkValues.get(key) ?? {}), ...values });
  }

  /** `addLink` / `removeLink` / link `putParamset` calls seen so far, in order. */
  public linkCalls(): readonly FakeLinkCall[] {
    return [...this.linkCallLog];
  }

  /**
   * Make the next `reportValueUsage` calls fault with `message`. Pass
   * `undefined` to accept them again.
   */
  public setReportValueUsageFault(message: string | undefined): void {
    this.reportValueUsageFault = message;
  }

  /**
   * Pre-seed a stored value WITHOUT a CCU push, so a subsequent `getParamset` /
   * `getValue` returns it. Used to assert the central seeds initial values at
   * start (which reads paramsets) rather than waiting for an event.
   */
  public setStoredValue(address: string, parameter: string, value: XmlRpcValue): void {
    this.values.set(valueKey(address, parameter), value);
  }

  /** Number of `getParamsetDescription` calls served so far. */
  public get paramsetFetches(): number {
    return this.paramsetFetchCount;
  }

  /**
   * Simulate a CCU outage: every XML-RPC request is refused (HTTP 500 / fault)
   * and the callback registration is dropped, until {@link restore} is called.
   */
  public dropConnection(): void {
    this.down = true;
    this.registration = undefined;
  }

  /** Resume serving XML-RPC requests after a {@link dropConnection}. */
  public restore(): void {
    this.down = false;
  }

  /**
   * Simulate a CCU reboot in progress: XML-RPC is down, the registration is
   * gone, the WebUI answers HTTP 503 and every JSON-RPC session is wiped.
   */
  public reboot(): void {
    this.dropConnection();
    this.webUiBooting = true;
    this.liveSessions.clear();
  }

  /** The rebooted CCU is up again (sessions stay wiped). */
  public finishBoot(): void {
    this.webUiBooting = false;
    this.restore();
  }

  /** `Session.login` requests received, including refused ones. */
  public get loginRequestCount(): number {
    return this.loginRequests;
  }

  /** Service-message ReGa scripts answered (succeeded). */
  public get serviceMessageScriptCount(): number {
    return this.serviceMessageScripts;
  }

  /** Toggle whether `system.listMethods` faults (to exercise getVersion fallback). */
  public setListMethodsFails(fails: boolean): void {
    this.listMethodsFails = fails;
  }

  /** Drop, forget the registration, then restore — simulates a CCU restart. */
  public restart(): void {
    this.dropConnection();
    this.deregistration = undefined;
    this.restore();
  }

  /**
   * Simulate a CCU push: POST an `event(interfaceId, channelAddress, parameter,
   * value)` XML-RPC methodCall to the currently registered callback URL.
   * Throws if no callback is registered.
   */
  public async emitEvent(
    channelAddress: string,
    parameter: string,
    value: XmlRpcValue,
  ): Promise<void> {
    const reg = this.registration;
    if (reg === undefined) {
      throw new Error('emitEvent called before a callback URL was registered via init()');
    }
    const body = serializeMethodCall('event', [reg.interfaceId, channelAddress, parameter, value]);
    await postTo(reg.callbackUrl, body);
  }

  /**
   * Simulate a CCU push of `newDevices(interfaceId, descriptions)` to the
   * registered callback URL. Throws if no callback is registered.
   */
  public async emitNewDevices(
    descriptions: ReadonlyArray<Record<string, XmlRpcValue>>,
  ): Promise<void> {
    const reg = this.registration;
    if (reg === undefined) {
      throw new Error('emitNewDevices called before a callback URL was registered via init()');
    }
    const body = serializeMethodCall('newDevices', [reg.interfaceId, [...descriptions]]);
    await postTo(reg.callbackUrl, body);
  }

  /** Simulate a CCU push of `deleteDevices` or `readdedDevice` for these addresses. */
  public async emitDevices(
    method: 'deleteDevices' | 'readdedDevice',
    addresses: readonly string[],
  ): Promise<void> {
    const reg = this.registration;
    if (reg === undefined) {
      throw new Error('emitDevices called before a callback URL was registered via init()');
    }
    await postTo(reg.callbackUrl, serializeMethodCall(method, [reg.interfaceId, [...addresses]]));
  }

  /**
   * Schedule the asynchronous PONG push a real CCU sends in response to a
   * `ping(callerId)`: the callerId is echoed back verbatim as a CENTRAL/PONG
   * event value. Fire-and-forget on the next microtask so the sync XML-RPC
   * dispatch can return `true` first. No-op when no callback is registered or
   * the callerId is not a string (defensive — a real ping carries a string).
   */
  private schedulePong(callerId: XmlRpcValue | undefined): void {
    if (typeof callerId !== 'string' || this.pongsMuted) return;
    if (this.registration === undefined) return;
    queueMicrotask(() => {
      // The client may be gone by now: a CCU does not mind.
      this.emitEvent('CENTRAL', 'PONG', callerId).catch(() => undefined);
    });
  }

  private handleRequest(req: IncomingMessage, res: ServerResponse): void {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      const url = req.url ?? '/';
      if (url.startsWith('/api/homematic.cgi')) {
        this.handleJsonRpc(body, res);
      } else {
        this.handleXmlRpc(body, res);
      }
    });
    req.on('error', () => {
      const payload = serializeFault(-1, 'request stream error');
      writeXml(res, payload);
    });
  }

  // --- XML-RPC interface endpoint -----------------------------------------

  private handleXmlRpc(body: Buffer, res: ServerResponse): void {
    this.requests += 1;
    if (this.silent) return;
    if (this.down) {
      // Simulated outage: the socket still accepts (TCP up) but the RPC layer
      // is unavailable. Mirrors a CCU mid-restart.
      writeXml(res, serializeFault(-1, 'CCU unavailable'));
      return;
    }
    let methodName: string;
    let params: XmlRpcValue[];
    try {
      const parsed = parseXmlRpc(body);
      if (parsed.kind !== 'call') {
        writeXml(res, serializeFault(-1, 'expected an XML-RPC methodCall'));
        return;
      }
      methodName = parsed.call.methodName;
      params = parsed.call.params;
    } catch (err) {
      writeXml(res, serializeFault(-1, err instanceof Error ? err.message : String(err)));
      return;
    }

    if (this.leavesUnanswered(methodName, params)) return;
    const answer = (): void => {
      try {
        const result = this.dispatchXmlRpc(methodName, params);
        writeXml(res, serializeMethodResponse(result));
      } catch (err) {
        writeXml(res, serializeFault(-1, err instanceof Error ? err.message : String(err)));
      }
    };
    if (methodName === 'init' && params.length > 1 && this.initsHeld !== undefined) {
      this.initsHeld.push(answer);
    } else if (methodName === 'ping' && this.heldPing === 'next') {
      this.heldPing = answer;
    } else if (methodName === 'getParamset' && this.delayedRead?.address === params[0]) {
      const { until } = this.delayedRead;
      this.delayedRead = undefined;
      void until().then(answer);
    } else answer();
  }

  private leavesUnanswered(method: string, params: readonly XmlRpcValue[]): boolean {
    if (method === 'ping' && this.pingsToIgnore > 0) {
      this.pingsToIgnore -= 1;
      return true;
    }
    if (method !== 'getParamset' && method !== 'getValue') return false;
    this.readLog.push(String(params[0]));
    return this.silentDevices.has(String(params[0]).split(':')[0] ?? '');
  }

  private dispatchXmlRpc(method: string, params: readonly XmlRpcValue[]): XmlRpcValue {
    this.methodLog.push(method);
    switch (method) {
      case 'init':
        return this.handleInit(params);
      case 'ping':
        // The CCU answers a ping with `true` AND asynchronously pushes a PONG
        // event back to the callback, echoing the caller-supplied callerId as
        // the event value. We mirror that: fire-and-forget AFTER returning (the
        // push is an async POST and this dispatch is sync), guarded so we only
        // emit when a callback is registered.
        this.schedulePong(params[0]);
        return true;
      case 'listDevices':
        return this.devices as unknown as XmlRpcValue;
      case 'getDeviceDescription':
        return this.handleGetDeviceDescription(params);
      case 'getParamsetDescription':
        return this.handleGetParamsetDescription(params);
      case 'getParamset':
        return this.handleGetParamset(params);
      case 'getValue':
        return this.handleGetValue(params);
      case 'setValue':
        return this.handleSetValue(params);
      case 'putParamset':
        return this.handlePutParamset(params);
      case 'installFirmware':
        return this.handleInstallFirmware(params);
      case 'getLinks':
        return this.handleGetLinks(params);
      case 'getMetadata':
        return this.handleGetMetadata(params);
      case 'reportValueUsage':
        return this.handleReportValueUsage(params);
      case 'addLink':
        return this.handleAddLink(params);
      case 'removeLink':
        return this.handleRemoveLink(params);
      case 'getVersion':
        return '3.75.7';
      case 'system.listMethods':
        if (this.listMethodsFails) {
          throw new Error('listMethods unavailable');
        }
        return [...XML_RPC_METHODS];
      default:
        throw new Error(`unknown XML-RPC method: ${method}`);
    }
  }

  private handleInit(params: readonly XmlRpcValue[]): XmlRpcValue {
    const callbackUrl = asString(params[0], 'init url');
    if (params.length >= 2) {
      if (this.initFaults > 0) {
        this.initFaults -= 1;
        throw new Error('init refused');
      }
      this.beforeInit?.();
      this.registrations += 1;
      this.registration = { callbackUrl, interfaceId: asString(params[1], 'init interfaceId') };
    } else {
      this.beforeDeinit?.();
      this.deregistration = callbackUrl;
      this.registration = undefined;
    }
    // Empty string is the canonical CCU ack for init.
    return '';
  }

  private handleGetDeviceDescription(params: readonly XmlRpcValue[]): XmlRpcValue {
    const address = asString(params[0], 'getDeviceDescription address');
    const found = this.devices.find((d) => d.ADDRESS === address);
    if (found === undefined) {
      // Mirror the CCU UNKNOWN_DEVICE fault.
      throw new Error('unknown device');
    }
    return found as unknown as XmlRpcValue;
  }

  private handleGetParamsetDescription(params: readonly XmlRpcValue[]): XmlRpcValue {
    const channelAddress = asString(params[0], 'getParamsetDescription channelAddress');
    const paramsetKey = asString(params[1], 'getParamsetDescription paramsetKey');
    this.paramsetFetchCount += 1;
    if (this.undescribed.has(channelAddress)) throw new Error('no description');
    const paramset = this.paramsets[`${channelAddress}|${paramsetKey}`];
    if (paramset === undefined) {
      // Unknown paramset → empty struct (defensive: discovery tolerates it).
      return {} as XmlRpcValue;
    }
    return paramset as unknown as XmlRpcValue;
  }

  /**
   * `getParamset(channelAddress, paramsetKey)` → the current values of every
   * parameter in that paramset. Returns any value stored via `putParamset`,
   * falling back to the paramset description's `DEFAULT` (or `0`).
   */
  private handleGetParamset(params: readonly XmlRpcValue[]): XmlRpcValue {
    const channelAddress = asString(params[0], 'getParamset channelAddress');
    const paramsetKey = asString(params[1], 'getParamset paramsetKey');
    if (paramsetKey.includes(':')) {
      // A link paramset: getParamset(receiver, sender). The reverse order
      // answers an empty struct, as a real HmIP-RF CCU does.
      const link = this.linkValues.get(`${channelAddress}|${paramsetKey}`);
      if (link !== undefined) return { ...link };
      if (this.linkValues.has(`${paramsetKey}|${channelAddress}`)) return {};
      throw new Error(`Unknown Paramset: ${paramsetKey}`);
    }
    const description = this.paramsets[`${channelAddress}|${paramsetKey}`] ?? {};
    if (paramsetKey === 'VALUES') {
      this.beforeRead?.(channelAddress);
      if (Object.keys(description).some((p) => this.valueFaults.has(valueKey(channelAddress, p)))) {
        throw new Error('paramset not readable');
      }
    }
    const result: Record<string, XmlRpcValue> = {};
    for (const [parameter, data] of Object.entries(description)) {
      // A CCU answers only what can be read, not key presses or event-only values.
      if (((data.OPERATIONS ?? 0) & 1) === 0) continue;
      if (this.omitted.has(valueKey(channelAddress, parameter))) continue;
      const stored = this.values.get(valueKey(channelAddress, parameter));
      result[parameter] = stored ?? data.DEFAULT ?? 0;
    }
    return result as XmlRpcValue;
  }

  private handlePutParamset(params: readonly XmlRpcValue[]): XmlRpcValue {
    const channelAddress = asString(params[0], 'putParamset channelAddress');
    const values = params[2];
    const paramsetKey = asString(params[1], 'putParamset paramsetKey');
    if (paramsetKey.includes(':')) {
      const key = `${channelAddress}|${paramsetKey}`;
      const current = this.linkValues.get(key);
      if (current === undefined) throw new Error(`Unknown Paramset: ${paramsetKey}`);
      this.linkCallLog.push({ method: 'putParamset', params: [...params] });
      if (isXmlStruct(values)) this.linkValues.set(key, { ...current, ...values });
      return '';
    }
    if (values !== null && typeof values === 'object' && !Array.isArray(values)) {
      for (const [parameter, value] of Object.entries(values as Record<string, XmlRpcValue>)) {
        this.values.set(valueKey(channelAddress, parameter), value);
      }
    }
    return '';
  }

  private handleGetLinks(params: readonly XmlRpcValue[]): XmlRpcValue {
    const address = asString(params[0], 'getLinks address');
    // A device address answers every link of its channels, as a real CCU does.
    const matches = (channel: string): boolean =>
      channel === address || channel.startsWith(`${address}:`);
    const links = this.directLinks.filter((link) => matches(link.sender) || matches(link.receiver));
    return links.map((link) => ({
      SENDER: link.sender,
      RECEIVER: link.receiver,
      NAME: link.name,
      DESCRIPTION: link.description ?? '',
      FLAGS: 0,
    }));
  }

  /** `addLink(sender, receiver, name, description)`; a duplicate faults. */
  private handleAddLink(params: readonly XmlRpcValue[]): XmlRpcValue {
    this.linkCallLog.push({ method: 'addLink', params: [...params] });
    const sender = asString(params[0], 'addLink sender');
    const receiver = asString(params[1], 'addLink receiver');
    if (this.directLinks.some((l) => l.sender === sender && l.receiver === receiver)) {
      throw new Error('link already exists');
    }
    this.addDirectLink({
      sender,
      receiver,
      name: asString(params[2], 'addLink name'),
      description: asString(params[3], 'addLink description'),
    });
    return '';
  }

  /** `removeLink(sender, receiver)`; an unknown link faults. */
  private handleRemoveLink(params: readonly XmlRpcValue[]): XmlRpcValue {
    this.linkCallLog.push({ method: 'removeLink', params: [...params] });
    const sender = asString(params[0], 'removeLink sender');
    const receiver = asString(params[1], 'removeLink receiver');
    const index = this.directLinks.findIndex((l) => l.sender === sender && l.receiver === receiver);
    if (index === -1) throw new Error('Unknown link');
    this.directLinks.splice(index, 1);
    this.linkValues.delete(`${receiver}|${sender}`);
    return '';
  }

  /** DEFAULT of every parameter in `${receiver}|LINK`. */
  private linkDefaults(receiver: string): Record<string, XmlRpcValue> {
    const out: Record<string, XmlRpcValue> = {};
    for (const [parameter, data] of Object.entries(this.paramsets[`${receiver}|LINK`] ?? {})) {
      out[parameter] = data.DEFAULT ?? 0;
    }
    return out;
  }

  private handleGetMetadata(params: readonly XmlRpcValue[]): XmlRpcValue {
    const address = asString(params[0], 'getMetadata address');
    const dataId = asString(params[1], 'getMetadata dataId');
    if (dataId !== 'reportValueUsageData') return {};
    const stored = this.valueUsage.get(address);
    return stored === undefined ? {} : { ...stored };
  }

  private handleReportValueUsage(params: readonly XmlRpcValue[]): XmlRpcValue {
    const address = asString(params[0], 'reportValueUsage address');
    const valueId = asString(params[1], 'reportValueUsage valueId');
    const refCounter = params[2];
    const recorded = typeof refCounter === 'number' ? refCounter : Number.NaN;
    this.valueUsageCalls.push({ address, valueId, refCounter: recorded });
    if (this.reportValueUsageFault !== undefined) {
      throw new Error(this.reportValueUsageFault);
    }
    if (typeof refCounter !== 'number') {
      throw new Error('reportValueUsage refCounter must be an integer');
    }
    const previous = this.valueUsage.get(address) ?? {};
    this.valueUsage.set(address, { ...previous, [valueId]: refCounter });
    return true;
  }

  private handleInstallFirmware(params: readonly XmlRpcValue[]): XmlRpcValue {
    const address = asString(params[0], 'installFirmware address');
    this.firmwareInstalls.push(address);
    // The CCU acks installFirmware with an empty string (like init/setValue).
    return '';
  }

  private handleGetValue(params: readonly XmlRpcValue[]): XmlRpcValue {
    const address = asString(params[0], 'getValue address');
    const parameter = asString(params[1], 'getValue parameter');
    this.beforeRead?.(address);
    if (this.valueFaults.has(valueKey(address, parameter))) throw new Error('value not readable');
    const stored = this.values.get(valueKey(address, parameter));
    // Default canned value when nothing has been set yet.
    return stored ?? true;
  }

  private handleSetValue(params: readonly XmlRpcValue[]): XmlRpcValue {
    const address = asString(params[0], 'setValue address');
    const parameter = asString(params[1], 'setValue parameter');
    const value = params[2] ?? null;
    this.values.set(valueKey(address, parameter), value);
    return '';
  }

  // --- JSON-RPC WebUI endpoint --------------------------------------------

  private handleJsonRpc(body: Buffer, res: ServerResponse): void {
    let method: string;
    let params: Record<string, unknown>;
    try {
      const envelope = JSON.parse(body.toString('utf-8')) as {
        method?: unknown;
        params?: unknown;
      };
      method = typeof envelope.method === 'string' ? envelope.method : '';
      params =
        envelope.params !== null && typeof envelope.params === 'object'
          ? (envelope.params as Record<string, unknown>)
          : {};
    } catch {
      writeJson(res, { result: null, error: { code: -32700, message: 'parse error' } });
      return;
    }

    if (method === 'Session.login') this.loginRequests += 1;
    if (this.webUiBooting) {
      res.writeHead(503, { 'Content-Type': 'text/html' });
      res.end('<html><body>503 Service Unavailable</body></html>');
      return;
    }
    if (this.strictSessions && method !== 'Session.login') {
      const sid = typeof params['_session_id_'] === 'string' ? params['_session_id_'] : '';
      if (!this.liveSessions.has(sid)) {
        writeJson(res, { result: null, error: { code: 401, message: 'access denied' }, id: 0 });
        return;
      }
    }
    const { result, error } = this.dispatchJsonRpc(method, params);
    writeJson(res, { result, error, id: 0 });
  }

  private dispatchJsonRpc(
    method: string,
    params: Record<string, unknown>,
  ): { result: unknown; error: JsonRpcError | null } {
    switch (method) {
      case 'Session.login':
        return this.handleLogin(params);
      case 'Session.renew':
        return { result: true, error: null };
      case 'Session.logout':
        return { result: true, error: null };
      case 'Device.listAllDetail':
        if (this.failDeviceDetails) {
          return { result: null, error: { code: -32603, message: 'internal error' } };
        }
        return { result: this.deviceDetail(), error: null };
      case 'Room.getAll':
        return { result: CANNED_ROOMS, error: null };
      case 'Subsection.getAll':
        return { result: CANNED_SUBSECTIONS, error: null };
      case 'SysVar.getAll':
        return { result: CANNED_SYSVARS, error: null };
      case 'SysVar.getValueByName':
        return { result: this.handleSysVarGetByName(params), error: null };
      case 'SysVar.setBool':
        return { result: this.handleSysVarSet(params, true), error: null };
      case 'SysVar.setFloat':
        return { result: this.handleSysVarSet(params, false), error: null };
      case 'Program.getAll':
        return { result: CANNED_PROGRAMS, error: null };
      case 'Program.execute':
        return { result: this.handleProgramExecute(params), error: null };
      case 'ReGa.runScript':
        return { result: this.handleRegaRunScript(params), error: null };
      default:
        return { result: null, error: { code: -32601, message: 'method not found' } };
    }
  }

  /** Return the canned value of a system variable by name (raw string form). */
  private handleSysVarGetByName(params: Record<string, unknown>): unknown {
    const name = String(params['name'] ?? '');
    const found = CANNED_SYSVARS.find((v) => v['name'] === name);
    return found?.['value'] ?? null;
  }

  /** Record a system-variable write (bool → stored as 0/1, float → number). */
  private handleSysVarSet(params: Record<string, unknown>, asBool: boolean): unknown {
    const name = String(params['name'] ?? '');
    const raw = params['value'];
    this.sysvarWrites.set(name, asBool ? Number(raw) : Number(raw));
    return true;
  }

  /** Record a program execution by id. */
  private handleProgramExecute(params: Record<string, unknown>): unknown {
    this.programExecutions.push(String(params['id'] ?? ''));
    return true;
  }

  /**
   * Dispatch a ReGa script by inspecting its body. The result is returned as the
   * raw script output the {@link JsonRpcClient} surfaces (a JSON string for the
   * description / rooms scripts; a trivial `''` ack for the set scripts).
   */
  private handleRegaRunScript(params: Record<string, unknown>): unknown {
    const script = String(params['script'] ?? '');
    const topology = this.rega.run(script);
    if (topology !== undefined) return topology;
    if (script.includes('ID_SERVICES')) {
      this.serviceMessageScripts += 1;
      return '[]';
    }
    if (script.includes('ID_SYSTEM_VARIABLES')) {
      return JSON.stringify(CANNED_SYSVAR_DESCRIPTIONS);
    }
    if (script.includes('ID_PROGRAMS')) {
      return JSON.stringify(CANNED_PROGRAM_DESCRIPTIONS);
    }
    if (script.includes('ChnRoom')) {
      return ROOMS_FUNCTIONS_RESULT;
    }
    // A string-sysvar write (`set_system_variable`) or a program-state change.
    if (script.includes('.State(')) {
      const match = /dom\.GetObject\("([^"]*)"\)/.exec(script);
      if (match) {
        const stateMatch = /\.State\("([^"]*)"\)/.exec(script);
        this.sysvarWrites.set(match[1] ?? '', stateMatch?.[1] ?? '');
      }
    }
    return '';
  }

  private handleLogin(params: Record<string, unknown>): {
    result: unknown;
    error: JsonRpcError | null;
  } {
    const user = String(params['username'] ?? '');
    const pass = String(params['password'] ?? '');
    if (user === this.username && pass === this.password) {
      if (!this.strictSessions) return { result: SESSION_ID, error: null };
      this.sessionSeq += 1;
      const id = `SID-${this.sessionSeq}`;
      this.liveSessions.add(id);
      return { result: id, error: null };
    }
    return { result: null, error: { code: -32001, message: 'access denied' } };
  }
}

/** A plain object (not an array, a Date or bytes). */
function isObject(value: unknown): value is Record<string, unknown> {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    !(value instanceof Date) &&
    !(value instanceof Uint8Array)
  );
}

/** An XML-RPC struct. */
function isXmlStruct(value: XmlRpcValue | undefined): value is { [key: string]: XmlRpcValue } {
  return isObject(value);
}

/** Device and channel names of the canned `Device.listAllDetail`, by address. */
function cannedNames(): Map<string, string> {
  const names = new Map<string, string>();
  for (const device of CANNED_DEVICE_DETAIL) {
    names.set(String(device['address']), String(device['name']));
    const channels = device['channels'];
    if (Array.isArray(channels)) {
      for (const channel of channels) {
        if (isObject(channel)) names.set(String(channel['address']), String(channel['name']));
      }
    }
  }
  return names;
}

/** Build the map key for a stored channel/parameter value. */
function valueKey(address: string, parameter: string): string {
  return `${address}|${parameter}`;
}

/** Narrow an XML-RPC value to a string, throwing a descriptive error otherwise. */
function asString(value: XmlRpcValue | undefined, label: string): string {
  if (typeof value === 'string') return value;
  throw new Error(`expected a string for ${label}, got ${typeof value}`);
}

/** Write an XML-RPC response buffer with the CCU content type. */
function writeXml(res: ServerResponse, payload: Buffer): void {
  res.writeHead(200, {
    'Content-Type': 'text/xml; charset=iso-8859-1',
    'Content-Length': payload.length,
  });
  res.end(payload);
}

/** Write a JSON-RPC response envelope. */
function writeJson(res: ServerResponse, envelope: Record<string, unknown>): void {
  const payload = Buffer.from(JSON.stringify(envelope), 'utf-8');
  res.writeHead(200, {
    'Content-Type': 'application/json',
    'Content-Length': payload.length,
  });
  res.end(payload);
}

/** POST a buffer to a URL using `node:http`, resolving once the response ends. */
function postTo(targetUrl: string, body: Buffer): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const parsed = new URL(targetUrl);
    const req = request(
      {
        hostname: parsed.hostname,
        port: parsed.port,
        path: parsed.pathname || '/',
        method: 'POST',
        headers: {
          'Content-Type': 'text/xml; charset=iso-8859-1',
          'Content-Length': body.length,
        },
      },
      (res) => {
        res.on('data', () => {
          /* drain */
        });
        res.on('end', () => resolve());
      },
    );
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}
