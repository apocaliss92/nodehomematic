/**
 * Every interface of a CCU connects, is lost and comes back on its own, and no
 * value held from before a lost link reads as known until it was read again.
 */
import { createServer } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FakeCcu } from './fake-ccu/fake-ccu.js';
import { buildRig, freePort, startInterface, type Rig } from './helpers/recovery-rig.js';
import { Interface } from '../../src/support/constants.js';
import { ValidationError } from '../../src/support/errors.js';
import { InMemoryStorageBackend } from '../../src/central/store/storage-backend.js';

const HMIP = Interface.HMIP_RF;
const RF = Interface.BIDCOS_RF;
const GROUPS = Interface.VIRTUAL_DEVICES;
const STATE_A = { device: 'A1', channel: 1, parameter: 'STATE' };
const REPORT_A = { device: 'A1', channel: 1, parameter: 'REPORT' };

const fakes: FakeCcu[] = [];
const rigs: Rig[] = [];

async function fakeInterface(address: string, port?: number): Promise<FakeCcu> {
  const fake = await startInterface(address, port);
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

describe('a device the CCU lists as new although it is known', () => {
  it('keeps its values', async () => {
    const a = await fakeInterface('A1');
    const { hm, told } = rig({ ports: { [HMIP]: a.port } });
    await hm.start();
    await a.emitNewDevices([{ ADDRESS: 'A1', TYPE: 'TEST-LOCK' }]);
    await vi.waitFor(() => expect(told).toContain('added A1'));
    expect(hm.getValue(STATE_A)).toBe(false);
  });
});

describe('the values of an interface that was away', () => {
  /** Lose HmIP-RF, change the world, let it come back. */
  async function outage(fake: FakeCcu, built: Rig, meanwhile: () => void): Promise<void> {
    built.waits.hold();
    built.told.length = 0;
    fake.dropConnection();
    const checked = built.central.connectionCheck();
    await vi.waitFor(() => expect(built.told).toEqual(['HmIP-RF RECONNECTING']));
    meanwhile();
    fake.restore();
    built.waits.pass();
    await checked;
  }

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

  it('that only arrive as events are unknown until the next one', async () => {
    const a = await fakeInterface('A1');
    const built = rig({ ports: { [HMIP]: a.port } });
    await built.hm.start();
    await a.emitEvent('A1:1', 'REPORT', 7);
    await a.emitEvent('A1:1', 'PRESS_SHORT', true);
    await vi.waitFor(() => expect(built.hm.getValue(REPORT_A)).toBe(7));

    await outage(a, built, () => undefined);
    expect(built.hm.getValue(REPORT_A)).toBeNull();
    // The key press is an occurrence, not a state: nothing is told about it.
    expect(built.told).toEqual([
      'HmIP-RF RECONNECTING',
      'A1 REPORT unread',
      'A1 REPORT=null',
      'HmIP-RF CONNECTED',
    ]);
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
    const a = await fakeInterface('A1');
    const built = rig({ ports: { [HMIP]: a.port } });
    await built.hm.start();
    let losses = 0;
    a.onGetValue(() => {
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
    const reads = a.callCount('getValue');

    const answers = await Promise.all([1, 2, 3].map(() => hm.refreshInterface('HmIP-RF')));
    expect(answers).toEqual([true, true, true]);
    expect(a.callCount('ping') - pings).toBe(1);
    expect(a.callCount('getValue') - reads).toBe(2);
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
