/**
 * Every interface of a CCU connects, is lost and comes back on its own, and no
 * value held from before a lost link reads as known until it was read again.
 */
import { createServer } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FakeCcu } from './fake-ccu/fake-ccu.js';
import {
  buildRig,
  freePort,
  pairDevice,
  startInterface,
  type Rig,
} from './helpers/recovery-rig.js';
import { Interface } from '../../src/support/constants.js';
import { ValidationError } from '../../src/support/errors.js';
import { InMemoryStorageBackend } from '../../src/central/store/storage-backend.js';

const HMIP = Interface.HMIP_RF;
const RF = Interface.BIDCOS_RF;
const GROUPS = Interface.VIRTUAL_DEVICES;
/** The pace of the connection checks. */
const CHECK_MS = 15_000;
const STATE_A = { device: 'A1', channel: 1, parameter: 'STATE' };
const REPORT_A = { device: 'A1', channel: 1, parameter: 'REPORT' };

const fakes: FakeCcu[] = [];
const rigs: Rig[] = [];

async function fakeInterface(address: string, port?: number, channels?: number): Promise<FakeCcu> {
  const fake = await startInterface(address, port, channels);
  fakes.push(fake);
  return fake;
}

function rig(options: Parameters<typeof buildRig>[0]): Rig {
  const built = buildRig(options);
  rigs.push(built);
  return built;
}

/** Resolves when a server can listen on the port, so nothing else holds it. */
async function expectFree(port: number): Promise<void> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  await new Promise((resolve) => server.close(resolve));
}

afterEach(async () => {
  for (const { hm, waits } of rigs.splice(0)) {
    await hm.stop();
    waits.pass();
  }
  for (const fake of fakes.splice(0)) await fake.stop().catch(() => undefined);
});

/** Lose HmIP-RF, change the world, let it come back; the waits after CONNECTED are held. */
async function outage(fake: FakeCcu, built: Rig, meanwhile: () => void): Promise<void> {
  built.waits.hold();
  built.told.length = 0;
  fake.dropConnection();
  const checked = built.central.connectionCheck();
  await vi.waitFor(() => expect(built.told).toEqual(['HmIP-RF RECONNECTING']));
  meanwhile();
  fake.restore();
  const off = built.hm.on('connection', ({ state }) => {
    if (state === 'CONNECTED') built.waits.hold();
  });
  built.waits.pass();
  await checked;
  off();
}

describe('a start that fails', () => {
  it('frees the callback port, so a new instance starts', async () => {
    const callbackPort = await freePort();
    const refused = rig({ ports: { [HMIP]: await freePort() }, callbackPort });
    await expect(refused.hm.start()).rejects.toThrow(/ECONNREFUSED/);
    await expectFree(callbackPort);

    const a = await fakeInterface('A1');
    const next = rig({ ports: { [HMIP]: a.port }, callbackPort });
    await next.hm.start();
    expect(next.hm.devices()).toHaveLength(1);
  });

  it('really starts when the same instance is started again', async () => {
    const port = await freePort();
    const { hm } = rig({ ports: { [HMIP]: port }, callbackPort: await freePort() });
    await expect(hm.start()).rejects.toThrow(/ECONNREFUSED/);
    await fakeInterface('A1', port);
    await hm.start();
    expect(hm.devices()).toHaveLength(1);
  });

  it('frees the callback port when it is stopped while still starting', async () => {
    const callbackPort = await freePort();
    const a = await fakeInterface('A1');
    a.setSilent(true);
    const { hm, central } = rig({ ports: { [HMIP]: a.port }, callbackPort });
    const starting = hm.start().then(
      () => 'started',
      () => 'rejected',
    );
    await vi.waitFor(() => expect(central.callbackPort).toBe(callbackPort));
    await new Promise((resolve) => setTimeout(resolve, 20));
    await hm.stop();
    a.setSilent(false);
    expect(await starting).toBe('rejected');
    await expectFree(callbackPort);
  });
});

describe('a start with a silent interface', () => {
  it('goes on with those that answer, tells the other, and brings it in when it answers', async () => {
    const a = await fakeInterface('A1');
    const portB = await freePort();
    const { hm, waits, told } = rig({ ports: { [RF]: portB, [HMIP]: a.port } });

    await hm.start();
    expect(hm.devices().map((d) => d.address)).toEqual(['A1']);
    expect(hm.getValue(STATE_A)).toBe(false);
    expect(told).toEqual(['BidCos-RF RECONNECTING']);

    const b = await fakeInterface('B1', portB);
    waits.pass();
    await vi.waitFor(() => expect(told).toContain('BidCos-RF CONNECTED'));
    expect(b.lastRegistration?.interfaceId).toBe('TestCCU-BidCos-RF');
    expect(told).toEqual([
      'BidCos-RF RECONNECTING',
      'added B1',
      'B1 STATE=false',
      'B1 LEVEL=1',
      'BidCos-RF CONNECTED',
    ]);
    expect(hm.devices().map((d) => d.address)).toEqual(['A1', 'B1']);
  });

  it('discovers an interface the cache of an earlier start never saw', async () => {
    const storage = new InMemoryStorageBackend();
    const a = await fakeInterface('A1');
    const portB = await freePort();
    const ports = { [HMIP]: a.port, [RF]: portB };
    const first = rig({ ports, storage });
    await first.hm.start();
    await first.hm.stop();

    await fakeInterface('B1', portB);
    const second = rig({ ports, storage });
    await second.hm.start();
    expect(second.hm.devices().map((d) => d.address)).toEqual(['A1', 'B1']);
    expect(second.told).toEqual([]);
  });

  it('rejects when none answers', async () => {
    const { hm } = rig({ ports: { [HMIP]: await freePort(), [RF]: await freePort() } });
    await expect(hm.start()).rejects.toThrow(/ECONNREFUSED/);
  });
});

describe('interfaces that are lost', () => {
  it('are all told by one check, although none has recovered', async () => {
    const [a, b, c] = [
      await fakeInterface('A1'),
      await fakeInterface('B1'),
      await fakeInterface('C1'),
    ];
    const { hm, central, waits, told } = rig({
      ports: { [HMIP]: a.port, [RF]: b.port, [GROUPS]: c.port },
    });
    await hm.start();
    for (const fake of [a, b, c]) fake.setSilent(true);

    const checked = central.connectionCheck();
    await vi.waitFor(() =>
      expect([...told].sort()).toEqual([
        'BidCos-RF RECONNECTING',
        'HmIP-RF RECONNECTING',
        'VirtualDevices RECONNECTING',
      ]),
    );
    for (const fake of [a, b, c]) fake.setSilent(false);
    waits.pass();
    await checked;
    expect(told.filter((line) => line.endsWith(' CONNECTED'))).toHaveLength(3);
  });

  it('come back one by one: one that stays away holds up no other', async () => {
    const [a, b] = [await fakeInterface('A1'), await fakeInterface('B1')];
    const { hm, central, waits, told } = rig({ ports: { [HMIP]: a.port, [RF]: b.port } });
    await hm.start();
    a.setSilent(true);
    b.setSilent(true);
    const checked = central.connectionCheck();
    await vi.waitFor(() => expect(told).toHaveLength(2));
    b.setSilent(false);
    waits.pass();
    await vi.waitFor(() => expect(told).toContain('BidCos-RF CONNECTED'));
    expect(told).not.toContain('HmIP-RF CONNECTED');
    a.setSilent(false);
    await checked;
  });

  it('are not probed a second time while a probe or a recovery is under way', async () => {
    const a = await fakeInterface('A1');
    const { hm, central, waits, told } = rig({ ports: { [HMIP]: a.port } });
    await hm.start();
    a.dropConnection();
    const checked = central.connectionCheck();
    await vi.waitFor(() => expect(told).toEqual(['HmIP-RF RECONNECTING']));
    a.restore();
    const pings = a.callCount('ping');
    await central.connectionCheck();
    expect(a.callCount('ping')).toBe(pings);
    expect(told).toEqual(['HmIP-RF RECONNECTING']);
    waits.pass();
    await checked;
  });

  it('is not reported lost again because it was silent for long before it came back', async () => {
    let clock = 1_000_000;
    const a = await fakeInterface('A1');
    const { hm, central, waits, told } = rig({ ports: { [HMIP]: a.port }, now: () => clock });
    await hm.start();
    await a.emitEvent('A1:1', 'LEVEL', 2);
    a.setStoredValue('A1:1', 'LEVEL', 2);
    told.length = 0;
    a.dropConnection();
    const checked = central.connectionCheck();
    await vi.waitFor(() => expect(told).toHaveLength(1));
    clock += 600_000;
    a.restore();
    waits.pass();
    await checked;
    waits.hold();
    await central.connectionCheck();
    expect(told).toEqual(['HmIP-RF RECONNECTING', 'HmIP-RF CONNECTED']);
  });
});

describe('devices the CCU announces after a registration', () => {
  it('are skipped when known: no description is fetched, nothing is told, values stay', async () => {
    const a = await fakeInterface('A1', 0, 3);
    const { hm, told } = rig({ ports: { [HMIP]: a.port } });
    await hm.start();
    const fetched = a.paramsetFetches;
    const listed = a.callCount('listDevices');
    await a.announceAll();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(a.paramsetFetches).toBe(fetched);
    expect(a.callCount('listDevices')).toBe(listed);
    expect(told).toEqual([]);
    expect(hm.getValue(STATE_A)).toBe(false);
  });

  it('are told once when new, however often they are announced', async () => {
    const a = await fakeInterface('A1', 0, 3);
    const { hm, told } = rig({ ports: { [HMIP]: a.port } });
    await hm.start();
    const fetched = a.paramsetFetches;
    pairDevice(a, 'A2');
    await Promise.all([a.announceAll(), a.announceAll()]);
    await vi.waitFor(() => expect(hm.devices()).toHaveLength(2));
    await new Promise((resolve) => setTimeout(resolve, 50));
    // Read at once: a new lock is not unknown until it moves.
    expect(told).toEqual(['added A2', 'A2 STATE=false', 'A2 LEVEL=1']);
    // Its own MASTER is not fetched, only the channel's VALUES.
    expect(a.paramsetFetches - fetched).toBe(1);
  });

  it('do not keep the interface from coming back when a new one cannot be read', async () => {
    const a = await fakeInterface('A1');
    const { hm, told } = rig({ ports: { [HMIP]: a.port } });
    await hm.start();
    a.failParamsetDescriptions('A2:1', true);
    pairDevice(a, 'A2');
    await a.announceAll();
    await vi.waitFor(() => expect(a.paramsetFetches).toBeGreaterThan(1));
    await expect(hm.refreshInterface('HmIP-RF')).resolves.toBe(true);
    expect(told).toEqual([]);
    // It is not lost: the next registration looks at it again.
    a.failParamsetDescriptions('A2:1', false);
    await expect(hm.refreshInterface('HmIP-RF')).resolves.toBe(true);
    expect(told).toContain('added A2');
  });

  it('are taken in when they are new since the cache was written', async () => {
    const storage = new InMemoryStorageBackend();
    const a = await fakeInterface('A1');
    const ports = { [HMIP]: a.port };
    const first = rig({ ports, storage });
    await first.hm.start();
    await first.hm.stop();
    pairDevice(a, 'A2');
    a.onInit(() => void queueMicrotask(() => void a.announceAll()));
    const second = rig({ ports, storage });
    await second.hm.start();
    await vi.waitFor(() => expect(second.hm.devices().map((d) => d.address)).toEqual(['A1', 'A2']));
  });
});

describe('the values of an interface that was away', () => {
  it('are told before CONNECTED: a changed one once, an equal one not', async () => {
    const a = await fakeInterface('A1');
    const built = rig({ ports: { [HMIP]: a.port } });
    await built.hm.start();
    await outage(a, built, () => a.setStoredValue('A1:1', 'STATE', true));
    expect(built.told).toEqual(['HmIP-RF RECONNECTING', 'A1 STATE=true', 'HmIP-RF CONNECTED']);
    expect(a.lastRegistration?.interfaceId).toBe('TestCCU-HmIP-RF');
  });

  it('read as unknown and are told when they could not be read', async () => {
    const a = await fakeInterface('A1');
    const built = rig({ ports: { [HMIP]: a.port } });
    await built.hm.start();
    expect(built.hm.getValue(STATE_A)).toBe(false);

    await outage(a, built, () => a.setValueFault('A1:1', 'STATE', true));
    expect(built.told).toEqual([
      'HmIP-RF RECONNECTING',
      'A1 STATE unread',
      'A1 STATE=null',
      'HmIP-RF CONNECTED',
    ]);
    expect(built.hm.getValue(STATE_A)).toBeNull();

    a.setValueFault('A1:1', 'STATE', false);
    await outage(a, built, () => undefined);
    expect(built.told).toEqual(['HmIP-RF RECONNECTING', 'A1 STATE=false', 'HmIP-RF CONNECTED']);
  });

  it('that only arrive as events are kept, and told as unconfirmed', async () => {
    const a = await fakeInterface('A1');
    const built = rig({ ports: { [HMIP]: a.port } });
    await built.hm.start();
    await a.emitEvent('A1:1', 'REPORT', 7);
    await a.emitEvent('A1:1', 'PRESS_SHORT', true);
    await vi.waitFor(() => expect(built.hm.getValue(REPORT_A)).toBe(7));

    await outage(a, built, () => undefined);
    expect(built.hm.getValue(REPORT_A)).toBe(7);
    // The key press is an occurrence, not a state: nothing is told about it.
    expect(built.told).toEqual([
      'HmIP-RF RECONNECTING',
      'A1 REPORT unconfirmed',
      'HmIP-RF CONNECTED',
    ]);
    // Nothing failed: there is no way to read it.
    await expect(built.hm.refreshInterface('HmIP-RF')).resolves.toBe(true);
  });

  it('that are told as unconfirmed are confirmed once by an event that changes nothing', async () => {
    const a = await fakeInterface('A1');
    const built = rig({ ports: { [HMIP]: a.port } });
    await built.hm.start();
    await a.emitEvent('A1:1', 'REPORT', 7);
    await vi.waitFor(() => expect(built.hm.getValue(REPORT_A)).toBe(7));
    for (let round = 0; round < 2; round += 1) {
      await outage(a, built, () => undefined);
      built.told.length = 0;
      await a.emitEvent('A1:1', 'REPORT', 7);
      await a.emitEvent('A1:1', 'REPORT', 7);
      expect(built.told).toEqual(['A1 REPORT confirmed 7']);
    }
  });

  it('confirms before CONNECTED what an event brought during the recovery', async () => {
    const a = await fakeInterface('A1');
    const built = rig({ ports: { [HMIP]: a.port } });
    await built.hm.start();
    await a.emitEvent('A1:1', 'REPORT', 7);
    await vi.waitFor(() => expect(built.hm.getValue(REPORT_A)).toBe(7));
    await outage(a, built, () => undefined); // told as unconfirmed, no event since
    built.central.eventBus.subscribe({
      type: 'recoveryStageChanged',
      handler: async ({ stage }) => {
        if (stage === 'DATA_LOADING') await a.emitEvent('A1:1', 'REPORT', 7);
      },
    });
    await outage(a, built, () => undefined);
    expect(built.told).toEqual([
      'HmIP-RF RECONNECTING',
      'A1 REPORT confirmed 7',
      'HmIP-RF CONNECTED',
    ]);
  });

  it('are confirmed after a quiet read of an interface that was not lost', async () => {
    const a = await fakeInterface('A1');
    const built = rig({ ports: { [HMIP]: a.port } });
    await built.hm.start();
    await a.emitEvent('A1:1', 'REPORT', 7);
    await vi.waitFor(() => expect(built.hm.getValue(REPORT_A)).toBe(7));
    built.told.length = 0;
    await built.hm.refreshInterface('HmIP-RF');
    await built.hm.refreshInterface('HmIP-RF');
    await a.emitEvent('A1:1', 'REPORT', 7);
    expect(built.told).toEqual([
      'A1 REPORT unconfirmed',
      'A1 REPORT unconfirmed',
      'A1 REPORT confirmed 7',
    ]);
  });

  it('that could not be read are told as changed, not confirmed, once read as before', async () => {
    const a = await fakeInterface('A1');
    const built = rig({ ports: { [HMIP]: a.port } });
    await built.hm.start();
    a.setValueFault('A1:1', 'STATE', true);
    await built.hm.refreshInterface('HmIP-RF');
    a.setValueFault('A1:1', 'STATE', false);
    await built.hm.refreshInterface('HmIP-RF');
    expect(built.told).toEqual(['A1 STATE unread', 'A1 STATE=null', 'A1 STATE=false']);
  });

  it('keep what was pushed since the callback was registered, although the read failed', async () => {
    const a = await fakeInterface('A1');
    const built = rig({ ports: { [HMIP]: a.port } });
    await built.hm.start();
    a.setValueFault('A1:1', 'STATE', true);
    a.setValueFault('A1:1', 'LEVEL', true);
    built.central.eventBus.subscribe({
      type: 'recoveryStageChanged',
      handler: async ({ stage }) => {
        if (stage === 'DATA_LOADING') await a.emitEvent('A1:1', 'LEVEL', 5);
      },
    });
    await outage(a, built, () => undefined);
    expect(built.told).toContain('A1 LEVEL=5');
    expect(built.told).not.toContain('A1 LEVEL unread');
    expect(built.told).toContain('A1 STATE unread');
  });

  it('do not make it CONNECTED when it goes away again while they are read', async () => {
    const a = await fakeInterface('A1', 0, 2);
    const built = rig({ ports: { [HMIP]: a.port } });
    await built.hm.start();
    let losses = 0;
    a.onRead(() => {
      if (losses > 0) return;
      losses += 1;
      a.dropConnection();
    });
    // Back only once the bring-up was given up: the next attempt finds it.
    built.central.eventBus.subscribe({
      type: 'recoveryStageChanged',
      handler: ({ stage }) => {
        if (losses === 1 && stage === 'COOLDOWN') a.restore();
      },
    });
    await outage(a, built, () => a.setStoredValue('A1:1', 'STATE', true));
    expect(losses).toBe(1);
    expect(a.callCount('init')).toBeGreaterThan(3);
    expect(built.told).toEqual(['HmIP-RF RECONNECTING', 'A1 STATE=true', 'HmIP-RF CONNECTED']);
  });
});

describe('a device that is removed and added again', () => {
  async function removed(fake: FakeCcu, built: Rig): Promise<void> {
    built.told.length = 0;
    await fake.emitDevices('deleteDevices', ['A1', 'A1:1']);
    await vi.waitFor(() => expect(built.hm.devices()).toEqual([]));
  }

  /** Swap A1 for one with another state while the channel `at` is read. */
  function swapDuringRead(fake: FakeCcu, built: Rig, at: string): void {
    fake.delayRead(at, async () => {
      const added = new Promise<void>((resolve) => {
        built.central.eventBus.subscribe({ type: 'deviceAdded', handler: () => resolve() });
      });
      fake.setStoredValue('A1:1', 'STATE', true);
      await fake.emitDevices('readdedDevice', ['A1']);
      await added;
    });
  }

  it('is read like a new one, although the value was known before', async () => {
    const a = await fakeInterface('A1');
    const built = rig({ ports: { [HMIP]: a.port } });
    await built.hm.start();
    expect(built.hm.getValue(STATE_A)).toBe(false);
    await removed(a, built);
    a.setStoredValue('A1:1', 'STATE', true);
    await a.emitDevices('readdedDevice', ['A1']);
    await vi.waitFor(() => expect(built.told).toContain('A1 LEVEL=1'));
    expect(built.hm.getValue(STATE_A)).toBe(true);
    expect(built.told).toEqual(['added A1', 'A1 STATE=true', 'A1 LEVEL=1']);
  });

  it('is read again when the CCU only says that it was added again', async () => {
    const a = await fakeInterface('A1');
    const built = rig({ ports: { [HMIP]: a.port } });
    await built.hm.start();
    a.setStoredValue('A1:1', 'STATE', true);
    await a.emitDevices('readdedDevice', ['A1']);
    await vi.waitFor(() => expect(built.hm.getValue(STATE_A)).toBe(true));
  });

  it('knows nothing of a value the CCU only sends, and tells the next one as new', async () => {
    const a = await fakeInterface('A1');
    const built = rig({ ports: { [HMIP]: a.port } });
    await built.hm.start();
    await a.emitEvent('A1:1', 'REPORT', 7);
    await vi.waitFor(() => expect(built.hm.getValue(REPORT_A)).toBe(7));
    await built.hm.refreshInterface('HmIP-RF');
    expect(built.told).toContain('A1 REPORT unconfirmed');
    await removed(a, built);
    await a.emitDevices('readdedDevice', ['A1']);
    await vi.waitFor(() => expect(built.told).toContain('A1 LEVEL=1'));
    expect(built.hm.getValue(REPORT_A)).toBeNull();
    // Nothing held from before: there is nothing to put in doubt.
    built.told.length = 0;
    await built.hm.refreshInterface('HmIP-RF');
    expect(built.told).toEqual([]);
    await a.emitEvent('A1:1', 'REPORT', 7);
    expect(built.told).toEqual(['A1 REPORT=7']);
  });

  it('confirms nothing that was put in doubt before it was removed', async () => {
    const a = await fakeInterface('A1');
    const built = rig({ ports: { [HMIP]: a.port } });
    await built.hm.start();
    await a.emitEvent('A1:1', 'REPORT', 7);
    await vi.waitFor(() => expect(built.hm.getValue(REPORT_A)).toBe(7));
    await built.hm.refreshInterface('HmIP-RF');
    await removed(a, built);
    // The new one speaks before it is listed: that is what it starts with.
    await a.emitEvent('A1:1', 'REPORT', 7);
    await a.emitNewDevices([{ ADDRESS: 'A1', TYPE: 'TEST-LOCK' }]);
    await vi.waitFor(() => expect(built.told).toContain('A1 LEVEL=1'));
    expect(built.hm.getValue(REPORT_A)).toBe(7);
    built.told.length = 0;
    await a.emitEvent('A1:1', 'REPORT', 7);
    expect(built.told).toEqual([]);
  });

  it('is asked for when it was swapped during a recovery, after its values were read', async () => {
    const a = await fakeInterface('A1');
    pairDevice(a, 'B1');
    const built = rig({ ports: { [HMIP]: a.port }, rpcTimeoutMs: 5_000 });
    await built.hm.start();
    await outage(a, built, () => swapDuringRead(a, built, 'B1:1'));
    expect(built.central.unreadValues().map(({ parameter }) => parameter)).toEqual([
      'STATE',
      'LEVEL',
    ]);
    built.waits.pass();
    await vi.waitFor(() => expect(built.hm.getValue(STATE_A)).toBe(true));
  });

  it('is asked for when it was swapped during the first read, after its values were read', async () => {
    const a = await fakeInterface('A1');
    pairDevice(a, 'B1', 8);
    const built = rig({ ports: { [HMIP]: a.port }, rpcTimeoutMs: 5_000 });
    swapDuringRead(a, built, 'B1:8');
    await built.hm.start();
    expect(built.told).toContain('A1 STATE unread');
    built.waits.pass();
    await vi.waitFor(() => expect(built.hm.getValue(STATE_A)).toBe(true));
  });

  it('is not asked for what could not be read before it was removed', async () => {
    const a = await fakeInterface('A1');
    a.setValueFault('A1:1', 'STATE', true);
    const built = rig({ ports: { [HMIP]: a.port } });
    await built.hm.start();
    expect(built.central.unreadValues()).toHaveLength(2);
    await removed(a, built);
    expect(built.central.unreadValues()).toEqual([]);
  });
});

describe('reading the values of an interface', () => {
  it('takes one call per channel, and single reads only where that one faults', async () => {
    const a = await fakeInterface('A1', 0, 3);
    const { hm } = rig({ ports: { [HMIP]: a.port } });
    await hm.start();
    const paramsets = a.callCount('getParamset');
    await expect(hm.refreshInterface('HmIP-RF')).resolves.toBe(true);
    expect(a.callCount('getParamset') - paramsets).toBe(3);
    expect(a.callCount('getValue')).toBe(0);

    a.setValueFault('A1:2', 'STATE', true);
    a.setStoredValue('A1:2', 'LEVEL', 9);
    await expect(hm.refreshInterface('HmIP-RF')).resolves.toBe(false);
    expect(hm.getValue({ device: 'A1', channel: 2, parameter: 'STATE' })).toBeNull();
    expect(hm.getValue({ device: 'A1', channel: 2, parameter: 'LEVEL' })).toBe(9);
    expect(a.callCount('getValue')).toBe(2);
  });

  it('gives up a silent device after two channels, reads the others, and says CONNECTED', async () => {
    const a = await fakeInterface('A1', 0, 12);
    pairDevice(a, 'B1');
    const built = rig({ ports: { [HMIP]: a.port } });
    await built.hm.start();
    a.readLog.length = 0;
    await outage(a, built, () => {
      a.setDeviceSilent('A1', true);
      a.setStoredValue('B1:1', 'LEVEL', 7);
    });
    expect(a.readLog).toEqual(['A1:1', 'A1:2', 'B1:1']);
    expect(built.told.filter((line) => line === 'A1 STATE unread')).toHaveLength(12);
    expect(built.told).toContain('B1 LEVEL=7');
    expect(built.told.at(-1)).toBe('HmIP-RF CONNECTED');
    expect(built.hm.getValue({ device: 'B1', channel: 1, parameter: 'STATE' })).toBe(false);
    // Reads that are not answered do not close the way for commands.
    await built.hm.setValue({ device: 'B1', channel: 1, parameter: 'STATE' }, true);
  });

  it('at start gives up a silent device, too, and reads the others', async () => {
    const a = await fakeInterface('A1', 0, 20);
    pairDevice(a, 'B1');
    a.setDeviceSilent('A1', true);
    const { hm } = rig({ ports: { [HMIP]: a.port } });
    await hm.start();
    expect(a.readLog.length).toBeLessThan(20);
    expect(hm.getValue({ device: 'B1', channel: 1, parameter: 'STATE' })).toBe(false);
  });

  it('does not forget a value when the interface went away right after the last read', async () => {
    const a = await fakeInterface('A1');
    const built = rig({ ports: { [HMIP]: a.port } });
    await built.hm.start();
    a.setValueFault('A1:1', 'LEVEL', true);
    let reads = 0;
    // 1 the channel, 2 STATE, 3 LEVEL: the fault of the last one is its last answer.
    a.onRead(() => {
      reads += 1;
      if (reads === 3) a.dropConnection();
    });
    await expect(built.hm.refreshInterface('HmIP-RF')).resolves.toBe(false);
    expect(reads).toBe(3);
    expect(built.told).toEqual(['HmIP-RF RECONNECTING']);
    expect(built.hm.getValue({ ...STATE_A, parameter: 'LEVEL' })).toBe(1);
  });
});

describe('a value that could not be read', () => {
  it('is read again after a pause, until it answers', async () => {
    const a = await fakeInterface('A1');
    const built = rig({ ports: { [HMIP]: a.port } });
    await built.hm.start();
    await outage(a, built, () => a.setValueFault('A1:1', 'STATE', true));
    expect(built.hm.getValue(STATE_A)).toBeNull();

    built.told.length = 0;
    a.setValueFault('A1:1', 'STATE', false);
    built.waits.pass();
    await vi.waitFor(() => expect(built.told).toEqual(['A1 STATE=false']));
    const reads = a.callCount('getParamset') + a.callCount('getValue');
    await built.central.refreshUnread();
    expect(a.callCount('getParamset') + a.callCount('getValue')).toBe(reads);
  });

  it('is tried slowly, one at a time, after a bounded number of rounds', async () => {
    const a = await fakeInterface('A1', 0, 3);
    const built = rig({ ports: { [HMIP]: a.port } });
    await built.hm.start();
    await outage(a, built, () => {
      for (const n of [1, 2, 3]) a.setValueFault(`A1:${n}`, 'STATE', true);
    });
    await built.central.refreshUnread(); // the quick rounds are not over: left to them
    const before = a.callCount('getParamset');
    built.waits.pass();
    await vi.waitFor(() => expect(a.callCount('getParamset') - before).toBe(5 * 3));
    await vi.waitFor(async () => {
      const tried = a.callCount('getParamset');
      await built.central.refreshUnread();
      expect(a.callCount('getParamset') - tried).toBe(1);
    });

    for (const n of [1, 2, 3]) a.setValueFault(`A1:${n}`, 'STATE', false);
    built.told.length = 0;
    await built.central.refreshUnread(); // one that answers is followed by the next
    expect(built.told).toEqual(['A1 STATE=false', 'A1 STATE=false', 'A1 STATE=false']);
  });

  it('at start is tried again, too', async () => {
    const a = await fakeInterface('A1');
    a.setValueFault('A1:1', 'STATE', true);
    const { hm, waits, told } = rig({ ports: { [HMIP]: a.port } });
    await hm.start();
    expect(hm.getValue(STATE_A)).toBeNull();
    a.setValueFault('A1:1', 'STATE', false);
    waits.pass();
    await vi.waitFor(() => expect(hm.getValue(STATE_A)).toBe(false));
    // The paramset faulted as a whole: neither was known, which is told.
    expect([...told].sort()).toEqual([
      'A1 LEVEL unread',
      'A1 LEVEL=1',
      'A1 STATE unread',
      'A1 STATE=false',
    ]);
  });

  it('because the answer at start left it out is told and asked for by itself', async () => {
    const a = await fakeInterface('A1');
    a.omitValue('A1:1', 'STATE', true);
    a.omitValue('A1:1', 'LEVEL', true);
    const { hm, waits, told } = rig({ ports: { [HMIP]: a.port } });
    await hm.start();
    expect(told).toEqual(['A1 STATE unread', 'A1 LEVEL unread']);
    waits.pass();
    await vi.waitFor(() => expect(told).toContain('A1 LEVEL=1'));
    expect(told).toContain('A1 STATE=false');
  });

  it('ends a round when five channels in a row are refused, and goes on with the others', async () => {
    const a = await fakeInterface('A1', 0, 12);
    const built = rig({ ports: { [HMIP]: a.port } });
    for (let n = 1; n <= 12; n += 1) {
      a.setValueFault(`A1:${n}`, 'STATE', true);
      a.setValueFault(`A1:${n}`, 'LEVEL', true);
    }
    await built.hm.start();
    a.readLog.length = 0;
    built.waits.pass();
    await vi.waitFor(async () => {
      const tried = a.callCount('getParamset');
      await built.central.refreshUnread();
      expect(a.callCount('getParamset') - tried).toBe(1); // the quick rounds are over
    });
    const channels = a.readLog.filter((address, i) => address !== a.readLog[i - 1]);
    // Five rounds of five, and nobody is asked twice before all were asked once.
    expect(channels.length).toBeGreaterThanOrEqual(25);
    expect(new Set(channels.slice(0, 12)).size).toBe(12);
    expect(new Set(channels.slice(12, 24)).size).toBe(12);
    expect(channels.length).toBeLessThan(30);
  });
});

describe('a unit that is slow or restarts', () => {
  it('is not told as lost for a ping without an answer: it is asked again', async () => {
    const a = await fakeInterface('A1');
    const { hm, central, told } = rig({ ports: { [HMIP]: a.port } });
    await hm.start();
    a.ignoreNextPings(2);
    await central.connectionCheck();
    expect(told).toEqual([]);
    a.ignoreNextPings(3);
    void central.connectionCheck();
    await vi.waitFor(() => expect(told).toEqual(['HmIP-RF RECONNECTING']));
  });

  it('is not probed by a second check while the first one waits for an answer', async () => {
    const a = await fakeInterface('A1');
    const { hm, central, told } = rig({ ports: { [HMIP]: a.port } });
    await hm.start();
    a.setSilent(true);
    const requests = a.requestCount;
    void central.connectionCheck();
    await central.connectionCheck();
    await vi.waitFor(() => expect(told).toEqual(['HmIP-RF RECONNECTING']));
    expect(a.requestCount - requests).toBe(3);
  });

  /** Checks with time for the PONG to arrive. */
  async function check(built: Rig, times: number, waitMs = 30): Promise<void> {
    for (let i = 0; i < times; i += 1) {
      void built.central.connectionCheck();
      await new Promise((resolve) => setTimeout(resolve, waitMs));
    }
  }

  /** Checks at a steady pace, each looked at once it is over. */
  async function pace(
    built: Rig,
    clock: { ms: number },
    times: number,
    stepMs = CHECK_MS,
  ): Promise<void> {
    for (let i = 0; i < times; i += 1) {
      clock.ms += stepMs;
      await built.central.connectionCheck();
    }
  }

  /** An interface that is up, answers everything, and whose callbacks never arrive. */
  async function deaf(iface: Interface) {
    const clock = { ms: 1_000_000 };
    const fake = await fakeInterface('A1');
    fake.mutePongs(true);
    const built = rig({ ports: { [iface]: fake.port }, now: () => clock.ms });
    await built.hm.start();
    built.waits.pass();
    return { clock, fake, built };
  }

  it.each([HMIP, RF])('%s is lost when no PONG ever arrives, not even the first', async (iface) => {
    const { clock, fake, built } = await deaf(iface);
    fake.setStoredValue('A1:1', 'STATE', true);
    await pace(built, clock, 15);
    expect(built.told).toEqual([]);
    await pace(built, clock, 1);
    expect(built.told).toEqual([`${iface} RECONNECTING`, 'A1 STATE=true', `${iface} CONNECTED`]);
    expect(built.hm.getValue(STATE_A)).toBe(true);
  });

  it('is lost for that as well when its checks are far apart', async () => {
    const { clock, built } = await deaf(HMIP);
    await pace(built, clock, 15, 60_000);
    expect(built.told).toEqual([]);
    await pace(built, clock, 1, 60_000);
    expect(built.told).toEqual(['HmIP-RF RECONNECTING', 'HmIP-RF CONNECTED']);
  });

  it('is registered once per silence, not at every check, when it never delivers', async () => {
    const { clock, fake, built } = await deaf(HMIP);
    const reads = fake.callCount('getParamset');
    await pace(built, clock, 240); // an hour
    expect(fake.registrationCount).toBe(1 + 240 / 16);
    expect(fake.callCount('getParamset') - reads).toBe(240 / 16);
  });

  it('is not lost when it is healthy but its first PONGs come late', async () => {
    const { clock, fake, built } = await deaf(HMIP);
    await pace(built, clock, 14);
    fake.mutePongs(false);
    for (let i = 0; i < 226; i += 1) {
      clock.ms += CHECK_MS;
      await check(built, 1, 5);
    }
    expect(built.told).toEqual([]);
    expect(fake.registrationCount).toBe(1);
  });

  it('is registered and read again quietly when other interfaces never send a PONG', async () => {
    const { clock, fake, built } = await deaf(GROUPS);
    fake.setStoredValue('A1:1', 'STATE', true);
    const quarter = Math.ceil((15 * 60_000) / CHECK_MS);
    await pace(built, clock, quarter - 1);
    expect(fake.registrationCount).toBe(1);
    await pace(built, clock, 1);
    expect(fake.registrationCount).toBe(2);
    expect(built.told).toEqual(['A1 STATE=true']);
    await pace(built, clock, 3 * quarter);
    expect(fake.registrationCount).toBe(5);
    expect(built.told).toEqual(['A1 STATE=true']);
  });

  it('is left alone when such an interface sends its events', async () => {
    const { clock, fake, built } = await deaf(GROUPS);
    for (let i = 0; i < 20; i += 1) {
      await pace(built, clock, 10);
      await fake.emitEvent('A1:1', 'LEVEL', 1);
    }
    expect(fake.registrationCount).toBe(1);
    expect(built.told).toEqual([]);
  });

  it('is waited for at start as long as no interface answered', async () => {
    const a = await fakeInterface('A1');
    a.ignoreNextPings(2);
    const { hm } = rig({ ports: { [HMIP]: a.port } });
    await hm.start();
    expect(hm.devices()).toHaveLength(1);
  });

  it('joins later when another interface answers at start', async () => {
    const [a, b] = [await fakeInterface('A1'), await fakeInterface('B1')];
    b.ignoreNextPings(1);
    const { hm, waits, told } = rig({ ports: { [HMIP]: a.port, [RF]: b.port } });
    await hm.start();
    expect(told).toEqual(['BidCos-RF RECONNECTING']);
    waits.pass();
    await vi.waitFor(() => expect(told.at(-1)).toBe('BidCos-RF CONNECTED'));
  });

  it('is told as lost after three missing PONGs once one was seen', async () => {
    const a = await fakeInterface('A1');
    const built = rig({ ports: { [HMIP]: a.port } });
    await built.hm.start();
    await check(built, 1);
    a.forgetRegistration();
    await check(built, 3);
    expect(built.told).toEqual([]);
    await check(built, 1);
    expect(built.told).toEqual(['HmIP-RF RECONNECTING']);
  });

  it('is not when it never sent a PONG, or sends other events', async () => {
    const a = await fakeInterface('A1');
    const built = rig({ ports: { [HMIP]: a.port } });
    a.mutePongs(true);
    await built.hm.start();
    await check(built, 6);
    a.mutePongs(false);
    await check(built, 1);
    a.mutePongs(true);
    for (let i = 0; i < 3; i += 1) {
      await check(built, 2);
      await a.emitEvent('A1:1', 'LEVEL', 1);
    }
    expect(built.told).toEqual([]);
  });
});

describe('a stop', () => {
  it('takes the callback back while the values are being read again', async () => {
    const a = await fakeInterface('A1');
    const built = rig({ ports: { [HMIP]: a.port } });
    await built.hm.start();
    a.dropConnection();
    void built.central.connectionCheck();
    await vi.waitFor(() => expect(built.told).toEqual(['HmIP-RF RECONNECTING']));
    let stopped: Promise<void> | undefined;
    a.onRead(() => (stopped ??= built.hm.stop()));
    a.restore();
    built.waits.pass();
    await vi.waitFor(() => expect(stopped).toBeDefined());
    await stopped;
    expect(a.lastRegistration).toBeUndefined();
  });

  it('asks an interface that is away once to take the callback back', async () => {
    const a = await fakeInterface('A1');
    const { hm, central, told } = rig({ ports: { [HMIP]: a.port } });
    await hm.start();
    a.setSilent(true);
    void central.connectionCheck();
    await vi.waitFor(() => expect(told).toEqual(['HmIP-RF RECONNECTING']));
    const requests = a.requestCount;
    a.setSilent(false);
    await hm.stop();
    expect(a.requestCount - requests).toBe(1);
    expect(a.lastRegistration).toBeUndefined();
  });

  it('between taking the callback back and registering it again registers nothing', async () => {
    const a = await fakeInterface('A1');
    const { hm } = rig({ ports: { [HMIP]: a.port } });
    await hm.start();
    let stopped: Promise<void> | undefined;
    a.onDeinit(() => (stopped ??= hm.stop()));
    await expect(hm.refreshInterface('HmIP-RF')).resolves.toBe(false);
    await stopped;
    expect(a.registrationCount).toBe(1);
  });

  it('during the first ping registers nothing when that is answered', async () => {
    const a = await fakeInterface('A1');
    const { hm } = rig({ ports: { [HMIP]: a.port }, rpcTimeoutMs: 5_000 });
    a.holdNextPing();
    const starting = expect(hm.start()).rejects.toThrow(/stopped/);
    await vi.waitFor(() => expect(a.isPingHeld).toBe(true));
    const stopped = hm.stop();
    a.releasePing();
    await starting;
    await stopped;
    expect(a.registrationCount).toBe(0);
  });

  it('during the first ping leaves the callback of a newer start alone', async () => {
    const callbackPort = await freePort();
    const a = await fakeInterface('A1');
    const options = { ports: { [HMIP]: a.port }, callbackPort, rpcTimeoutMs: 5_000 };
    const old = rig(options);
    a.holdNextPing();
    const starting = expect(old.hm.start()).rejects.toThrow(/stopped/);
    await vi.waitFor(() => expect(a.isPingHeld).toBe(true));
    await old.hm.stop();

    const next = rig(options);
    await next.hm.start();
    a.releasePing();
    await starting;
    expect(a.registrationCount).toBe(1);
    expect(a.lastRegistration).toBeDefined();
  });

  it('while the callback is being registered waits for that and takes it back', async () => {
    const a = await fakeInterface('A1');
    const { hm } = rig({ ports: { [HMIP]: a.port } });
    a.holdInits();
    const starting = expect(hm.start()).rejects.toThrow(/stopped/);
    await vi.waitFor(() => expect(a.heldInits).toBe(1));
    const stopped = hm.stop();
    await new Promise((resolve) => setTimeout(resolve, 20));
    a.releaseInits();
    await stopped;
    expect(a.lastDeregistration).toBeDefined();
    expect(a.lastRegistration).toBeUndefined();
    await starting;
  });

  it('never unregisters a newer start on the same port, however late the old one ends', async () => {
    const callbackPort = await freePort();
    const a = await fakeInterface('A1');
    const options = { ports: { [HMIP]: a.port }, callbackPort, rpcTimeoutMs: 5_000 };
    const old = rig({ ...options, stopWaitMs: 20 });
    await old.hm.start();
    a.holdInits();
    const refreshed = old.hm.refreshInterface('HmIP-RF');
    await vi.waitFor(() => expect(a.heldInits).toBe(1));
    await old.hm.stop();

    const next = rig(options);
    const starting = next.hm.start();
    await vi.waitFor(() => expect(a.heldInits).toBe(2));
    a.releaseInits();
    await starting;
    await expect(refreshed).resolves.toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(a.lastRegistration).toBeDefined();
  });

  it('that is still under way is waited for by the next start', async () => {
    const a = await fakeInterface('A1');
    const { hm } = rig({ ports: { [HMIP]: a.port }, callbackPort: await freePort() });
    await hm.start();
    const stopped = hm.stop();
    await hm.start();
    await stopped;
    expect(hm.devices()).toHaveLength(1);
    expect(a.lastRegistration).toBeDefined();
  });
});

describe('a recovery step that throws', () => {
  it('is told and tried again', async () => {
    const a = await fakeInterface('A1');
    const { hm, central, waits, told } = rig({ ports: { [HMIP]: a.port } });
    await hm.start();
    a.dropConnection();
    const checked = central.connectionCheck();
    await vi.waitFor(() => expect(told).toHaveLength(1));
    a.failNextInits(2);
    a.restore();
    waits.pass();
    await checked;
    expect(told).toEqual(['HmIP-RF RECONNECTING', 'HmIP-RF CONNECTED']);
    expect(a.lastRegistration?.interfaceId).toBe('TestCCU-HmIP-RF');
  });

  it('is told as FAILED when it keeps throwing, and a later refresh tells CONNECTED', async () => {
    const a = await fakeInterface('A1');
    const { hm, central, waits, told } = rig({ ports: { [HMIP]: a.port } });
    await hm.start();
    a.dropConnection();
    const checked = central.connectionCheck();
    await vi.waitFor(() => expect(told).toHaveLength(1));
    a.failNextInits(1000);
    a.restore();
    waits.pass();
    await checked;
    expect(told).toEqual(['HmIP-RF RECONNECTING', 'HmIP-RF FAILED']);

    a.failNextInits(0);
    await expect(hm.refreshInterface('HmIP-RF')).resolves.toBe(true);
    expect(told).toEqual(['HmIP-RF RECONNECTING', 'HmIP-RF FAILED', 'HmIP-RF CONNECTED']);
  });
});

describe('refreshInterface', () => {
  it('registers the callback, reads the values, and shares one run between callers', async () => {
    const a = await fakeInterface('A1');
    const { hm, told } = rig({ ports: { [HMIP]: a.port } });
    await hm.start();
    a.setStoredValue('A1:1', 'STATE', true);
    a.restart(); // the CCU forgot the callback
    const pings = a.callCount('ping');
    const reads = a.callCount('getParamset');

    const answers = await Promise.all([1, 2, 3].map(() => hm.refreshInterface('HmIP-RF')));
    expect(answers).toEqual([true, true, true]);
    expect(a.callCount('ping') - pings).toBe(1);
    expect(a.callCount('getParamset') - reads).toBe(1);
    expect(a.lastRegistration?.interfaceId).toBe('TestCCU-HmIP-RF');
    expect(told).toEqual(['A1 STATE=true']);
  });

  it('is false when a value could not be read, and that value is unknown', async () => {
    const a = await fakeInterface('A1');
    const { hm, told } = rig({ ports: { [HMIP]: a.port } });
    await hm.start();
    a.setValueFault('A1:1', 'STATE', true);
    await expect(hm.refreshInterface('HmIP-RF')).resolves.toBe(false);
    expect(hm.getValue(STATE_A)).toBeNull();
    expect(told).toEqual(['A1 STATE unread', 'A1 STATE=null']);
  });

  it('is false when the interface is silent, which is then told and recovered', async () => {
    const a = await fakeInterface('A1');
    const { hm, waits, told } = rig({ ports: { [HMIP]: a.port } });
    await hm.start();
    a.setSilent(true);
    await expect(hm.refreshInterface('HmIP-RF')).resolves.toBe(false);
    expect(told).toEqual(['HmIP-RF RECONNECTING']);
    a.setSilent(false);
    waits.pass();
    await vi.waitFor(() => expect(told).toEqual(['HmIP-RF RECONNECTING', 'HmIP-RF CONNECTED']));
  });

  it('ends a recovery that is still waiting', async () => {
    const a = await fakeInterface('A1');
    const { hm, central, told } = rig({ ports: { [HMIP]: a.port } });
    await hm.start();
    a.dropConnection();
    const checked = central.connectionCheck();
    await vi.waitFor(() => expect(told).toHaveLength(1));
    a.restore();
    await expect(hm.refreshInterface('HmIP-RF')).resolves.toBe(true);
    await checked; // the wait is held: only the refresh can have ended it
    expect(told).toEqual(['HmIP-RF RECONNECTING', 'HmIP-RF CONNECTED']);
  });

  it('refuses a name that is not configured, and a call before start()', async () => {
    const a = await fakeInterface('A1');
    const { hm } = rig({ ports: { [HMIP]: a.port } });
    await expect(hm.refreshInterface('HmIP-RF')).rejects.toBeInstanceOf(ValidationError);
    await hm.start();
    await expect(hm.refreshInterface('BidCos-RF')).rejects.toBeInstanceOf(ValidationError);
    await expect(hm.refreshInterface('Bogus')).rejects.toBeInstanceOf(ValidationError);
  });
});
