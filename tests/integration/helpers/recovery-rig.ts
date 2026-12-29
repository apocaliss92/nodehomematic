/**
 * A {@link Homematic} facade over one loopback {@link FakeCcu} per interface, so
 * each interface can fall silent, refuse or come back on its own.
 *
 * The recovery waits go through {@link Waits}: they are held until a test lets
 * them pass, so "still waiting" is a state a test can look at, not a race.
 */
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { FakeCcu } from '../fake-ccu/fake-ccu.js';
import { createHomematicForTest, type Homematic } from '../../../src/api/homematic.js';
import { InterfaceClient } from '../../../src/transport/interface-client.js';
import {
  InMemoryStorageBackend,
  type StorageBackend,
} from '../../../src/central/store/storage-backend.js';
import { CentralUnit } from '../../../src/central/central-unit.js';
import { Interface } from '../../../src/support/constants.js';

const HOST = '127.0.0.1';
const CENTRAL_NAME = 'TestCCU';
const READ_WRITE_EVENT = 1 | 2 | 4;
/** How long a call to a silent interface lasts in these tests. */
const RPC_TIMEOUT_MS = 100;

/** The recovery waits of one central: held, or passed at once. */
export class Waits {
  private open = false;
  private held: Array<() => void> = [];

  public readonly sleep = (): Promise<void> =>
    new Promise((resolve) => {
      if (this.open) setTimeout(resolve, 1);
      else this.held.push(resolve);
    });

  /** Let every wait pass, now and from here on. */
  public pass(): void {
    this.open = true;
    for (const resolve of this.held.splice(0)) resolve();
  }

  /** Hold the waits that start from here on. */
  public hold(): void {
    this.open = false;
  }
}

const VALUES = {
  STATE: { TYPE: 'BOOL', OPERATIONS: READ_WRITE_EVENT, FLAGS: 1 },
  LEVEL: { TYPE: 'INTEGER', OPERATIONS: READ_WRITE_EVENT, FLAGS: 1 },
  REPORT: { TYPE: 'INTEGER', OPERATIONS: 4, FLAGS: 1 },
  PRESS_SHORT: { TYPE: 'ACTION', OPERATIONS: READ_WRITE_EVENT, FLAGS: 1 },
} as const;

/** Pair a device with `channels` channels like the one of {@link startInterface}. */
export function pairDevice(fake: FakeCcu, address: string, channels = 1): void {
  const all = Array.from({ length: channels }, (_, index) => `${address}:${index + 1}`);
  fake.addDevices(
    [
      { ADDRESS: address, TYPE: 'TEST-LOCK', PARAMSETS: ['MASTER'], CHILDREN: all },
      ...all.map((channel) => ({
        ADDRESS: channel,
        TYPE: 'TEST-CHANNEL',
        PARENT: address,
        PARAMSETS: ['VALUES'],
      })),
    ],
    Object.fromEntries(all.map((channel) => [`${channel}|VALUES`, VALUES])),
  );
  for (const channel of all) {
    fake.setStoredValue(channel, 'STATE', false);
    fake.setStoredValue(channel, 'LEVEL', 1);
  }
}

/** A lock-like device: a STATE that can be read, and an event-only REPORT. */
export async function startInterface(address: string, port = 0, channels = 1): Promise<FakeCcu> {
  const fake = new FakeCcu({ onlyExtraDevices: true });
  pairDevice(fake, address, channels);
  await fake.start(port);
  return fake;
}

/** A loopback port nothing listens on. */
export async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, HOST, resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

export interface Rig {
  readonly hm: Homematic;
  readonly central: CentralUnit;
  readonly waits: Waits;
  /** What the facade told, in order: `HmIP-RF CONNECTED`, `A1 STATE=true`, `added A1`, … */
  readonly told: string[];
}

export interface RigOptions {
  /** XML-RPC port per interface. */
  readonly ports: Partial<Record<Interface, number>>;
  readonly callbackPort?: number;
  readonly storage?: StorageBackend;
  readonly now?: () => number;
  /** How long a call waits for its answer; short unless a test needs a slow one. */
  readonly rpcTimeoutMs?: number;
  /** How long a stop waits for a registration under way. */
  readonly stopWaitMs?: number;
}

export function buildRig(options: RigOptions): Rig {
  const waits = new Waits();
  const told: string[] = [];
  const interfaces = Object.keys(options.ports) as Interface[];
  const callback = { host: HOST, port: options.callbackPort ?? 0 };
  const central: CentralUnit = new CentralUnit({
    centralName: CENTRAL_NAME,
    host: HOST,
    interfaces,
    callback,
    storageBackend: options.storage ?? new InMemoryStorageBackend(),
    interfacePorts: options.ports,
    ...(options.now !== undefined ? { now: options.now } : {}),
    makeInterfaceClient: (iface) =>
      new InterfaceClient({
        centralName: CENTRAL_NAME,
        interface: iface,
        host: HOST,
        port: options.ports[iface]!,
        timeoutMs: options.rpcTimeoutMs ?? RPC_TIMEOUT_MS,
        callbackUrlProvider: () => `http://${HOST}:${central.callbackPort}`,
      }),
    timings: {
      connectionCheckMs: 3_600_000,
      valueRefreshMs: 3_600_000,
      ...(options.stopWaitMs !== undefined ? { stopWaitMs: options.stopWaitMs } : {}),
    },
    recoverySleep: waits.sleep,
  });
  const hm = createHomematicForTest({ host: HOST, interfaces, callback }, { central });
  const name = (interfaceId: string) => interfaceId.replace(`${CENTRAL_NAME}-`, '');
  hm.on('connection', (e) => told.push(`${name(e.interfaceId)} ${e.state}`));
  hm.on('deviceAdded', (e) => told.push(`added ${e.device}`));
  hm.on('valueChanged', (e) => told.push(`${e.device} ${e.parameter}=${String(e.value)}`));
  hm.on('valueUnread', (e) =>
    told.push(`${e.device} ${e.parameter} ${e.kept ? 'unconfirmed' : 'unread'}`),
  );
  hm.on('valueConfirmed', (e) =>
    told.push(`${e.device} ${e.parameter} confirmed ${String(e.value)}`),
  );
  return { hm, central, waits, told };
}
