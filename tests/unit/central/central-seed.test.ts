/**
 * Unit tests for the initial-value seeding on {@link CentralUnit} (Fix B):
 *  - a debug summary is logged when values are seeded,
 *  - a channel whose `getParamset(VALUES)` throws is tolerated (best-effort:
 *    start() must not abort), and the other channels still seed.
 *
 * A stub InterfaceClient serves discovery and lets one channel fail on
 * `getParamset`; a logger spy captures the debug summary.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { CentralUnit } from '../../../src/central/central-unit.js';
import type { InterfaceClient } from '../../../src/transport/interface-client.js';
import { InMemoryStorageBackend } from '../../../src/central/store/storage-backend.js';
import { Interface, ParamsetKey } from '../../../src/support/constants.js';
import { serializeMethodCall } from '../../../src/transport/xmlrpc/serialize.js';
import { makeDpk } from '../../../src/support/dpk.js';
import type { DeviceDescription, ParameterData } from '../../../src/transport/xmlrpc/types.js';

const CENTRAL_NAME = 'TestCCU';
const INTERFACE_ID = 'TestCCU-HmIP-RF';

const DEVICES: readonly DeviceDescription[] = [
  { ADDRESS: 'VCU1', TYPE: 'HmIP-SWDO', PARAMSETS: ['MASTER'], CHILDREN: ['VCU1:1', 'VCU1:2'] },
  { ADDRESS: 'VCU1:1', TYPE: 'SWITCH', PARENT: 'VCU1', PARAMSETS: ['VALUES'] },
  { ADDRESS: 'VCU1:2', TYPE: 'SWITCH', PARENT: 'VCU1', PARAMSETS: ['VALUES'] },
];

const PARAMSETS: Readonly<Record<string, Record<string, ParameterData>>> = {
  'VCU1:1|VALUES': { STATE: { TYPE: 'BOOL', OPERATIONS: 1 | 2 | 4, FLAGS: 1 } },
  'VCU1:2|VALUES': { STATE: { TYPE: 'BOOL', OPERATIONS: 1 | 2 | 4, FLAGS: 1 } },
};

/** Stub InterfaceClient: serves discovery; channel `VCU1:2` faults on getParamset. */
class StubClient {
  /** Runs while `getParamset(VCU1:1)` is answered. */
  public beforeAnswer: () => Promise<void> = () => Promise.resolve();

  public answer: Record<string, unknown> = { STATE: true };

  public constructor(private readonly id: string) {}
  public get interfaceId(): string {
    return this.id;
  }
  public initProxy(): Promise<void> {
    return Promise.resolve();
  }
  public deinitProxy(): Promise<void> {
    return Promise.resolve();
  }
  public listDevices(): Promise<DeviceDescription[]> {
    return Promise.resolve([...DEVICES]);
  }
  public getParamsetDescription(
    channelAddress: string,
    paramsetKey: ParamsetKey,
  ): Promise<Record<string, ParameterData>> {
    return Promise.resolve(PARAMSETS[`${channelAddress}|${paramsetKey}`] ?? {});
  }
  public async getParamset(channelAddress: string): Promise<Record<string, unknown>> {
    if (channelAddress === 'VCU1:2') {
      throw new Error('channel does not support getParamset VALUES');
    }
    await this.beforeAnswer();
    return this.answer;
  }
  /** How long each ping of a check may take. */
  public readonly pingTimeouts: (number | undefined)[] = [];
  public pingAnswers = true;
  public ping(_token?: string, timeoutMs?: number): Promise<boolean> {
    this.pingTimeouts.push(timeoutMs);
    return Promise.resolve(this.pingAnswers);
  }
}

describe('CentralUnit initial-value seeding', () => {
  let stub: StubClient;
  let debugMessages: string[];
  let central: CentralUnit;

  beforeEach(() => {
    stub = new StubClient(INTERFACE_ID);
    debugMessages = [];
    central = new CentralUnit({
      centralName: CENTRAL_NAME,
      host: '127.0.0.1',
      interfaces: [Interface.HMIP_RF],
      callback: { host: '127.0.0.1', port: 0 },
      storageBackend: new InMemoryStorageBackend(),
      makeInterfaceClient: () => stub as unknown as InterfaceClient,
      timings: { connectionCheckMs: 60_000, valueRefreshMs: 60_000 },
      tcpProbe: () => Promise.resolve(true),
      recoverySleep: () => Promise.resolve(),
      logger: { debug: (m) => debugMessages.push(m) },
    });
  });

  afterEach(async () => {
    await central.stop();
  });

  it('keeps a value pushed while the older one was being read', async () => {
    stub.beforeAnswer = async () => {
      const push = serializeMethodCall('event', [INTERFACE_ID, 'VCU1:1', 'STATE', false]);
      await fetch(`http://127.0.0.1:${central.callbackPort}/`, { method: 'POST', body: push });
    };
    await central.start();
    expect(central.getValue(makeDpk(INTERFACE_ID, 'VCU1:1', 'VALUES', 'STATE'))).toBe(false);
  });

  it('drops the answer to a read that was under way when it was stopped', async () => {
    stub.answer = {};
    await central.start();
    // Let the quick retries pass: one of them must not get the value first.
    await new Promise((resolve) => setTimeout(resolve, 10));
    stub.answer = { STATE: true };
    stub.beforeAnswer = () => central.stop();
    await expect(central.refreshInterface(Interface.HMIP_RF)).resolves.toBe(false);
    expect(central.getValue(makeDpk(INTERFACE_ID, 'VCU1:1', 'VALUES', 'STATE'))).toBeUndefined();
  });

  it('gives a slow interface as long as a single call may take, in three pings', async () => {
    await central.start();
    stub.pingTimeouts.length = 0;
    stub.pingAnswers = false;
    const states: string[] = [];
    central.eventBus.subscribe({
      type: 'connectionStateChanged',
      handler: ({ state }) => {
        states.push(state);
        if (state === 'RECONNECTING') void central.stop();
      },
    });
    await central.connectionCheck();
    expect(states[0]).toBe('RECONNECTING');
    expect(stub.pingTimeouts).toEqual([10_000, 20_000, 30_000]);
  });

  it('seeds the working channel, tolerates the failing one, and logs a summary', async () => {
    await central.start();

    // VCU1:1 seeded its STATE; VCU1:2 faulted and was skipped (no throw).
    expect(central.getValue(makeDpk(INTERFACE_ID, 'VCU1:1', 'VALUES', 'STATE'))).toBe(true);
    expect(central.getValue(makeDpk(INTERFACE_ID, 'VCU1:2', 'VALUES', 'STATE'))).toBeUndefined();

    // Exactly one value was seeded → a debug summary was logged.
    expect(debugMessages.some((m) => m.includes('seeded 1 initial value'))).toBe(true);
  });
});
