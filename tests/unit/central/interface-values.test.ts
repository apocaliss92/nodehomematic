import { describe, expect, it } from 'vitest';
import { DeviceRegistry } from '../../../src/central/device-registry.js';
import { EventBus } from '../../../src/central/event-bus.js';
import { parameterSpecFromData, type DeviceNode } from '../../../src/central/graph.js';
import { InterfaceValues } from '../../../src/central/interface-values.js';
import { ValueCache } from '../../../src/central/store/value-cache.js';
import { NoConnectionError } from '../../../src/support/errors.js';

const INTERFACE_ID = 'TestCCU-HmIP-RF';

function device(address: string, channels: number): DeviceNode {
  const spec = parameterSpecFromData({ TYPE: 'BOOL', OPERATIONS: 5, FLAGS: 1 });
  return {
    address,
    type: 'TEST',
    interfaceId: INTERFACE_ID,
    raw: { ADDRESS: address, TYPE: 'TEST' },
    channels: Array.from({ length: channels }, (_, index) => ({
      address: `${address}:${index + 1}`,
      index: index + 1,
      parameters: new Map([['STATE', { VALUES: spec }]]),
    })),
  };
}

describe('InterfaceValues on an interface whose devices are silent', () => {
  it('waits long for the first silent reads, then short, and asks two channels per device', async () => {
    const registry = new DeviceRegistry();
    for (const address of ['A', 'B', 'C', 'D']) registry.upsert(device(address, 10));
    const asked: Array<readonly [string, number | undefined]> = [];
    const values = new InterfaceValues({
      interfaceId: INTERFACE_ID,
      client: {
        getParamset: (address, _key, options) => {
          asked.push([address, options?.probeMs]);
          return Promise.reject(new NoConnectionError('timeout'));
        },
        getValue: () => Promise.reject(new Error('not expected')),
      },
      registry,
      valueCache: new ValueCache(),
      eventBus: new EventBus(),
      now: () => 0,
      sleep: () => Promise.resolve(),
      answers: () => Promise.resolve(true),
    });
    await expect(values.reread(() => undefined)).resolves.toBe(false);
    expect(asked).toEqual([
      ['A:1', 30_000],
      ['A:2', 30_000],
      ['B:1', 30_000],
      ['B:2', 30_000],
      ['C:1', 5_000],
      ['C:2', 5_000],
      ['D:1', 5_000],
      ['D:2', 5_000],
    ]);
    expect(values.unreadValues()).toHaveLength(40);
  });
});

describe('InterfaceValues trying again slowly', () => {
  /** Channels with a value that answers later and one that never does. */
  function halfRead(address: string, channels: number): DeviceNode {
    const node = device(address, channels);
    const spec = parameterSpecFromData({ TYPE: 'BOOL', OPERATIONS: 5, FLAGS: 1 });
    return {
      ...node,
      channels: node.channels.map((channel) => ({
        ...channel,
        parameters: new Map([
          ['STATE', { VALUES: spec }],
          ['BROKEN', { VALUES: spec }],
        ]),
      })),
    };
  }

  it('goes on after a channel that gave some of its values but not all', async () => {
    const registry = new DeviceRegistry();
    registry.upsert(halfRead('A', 40));
    registry.upsert(device('LOCK', 1));
    const valueCache = new ValueCache();
    let answering = false;
    const refuse = () => Promise.reject(new Error('fault'));
    const values = new InterfaceValues({
      interfaceId: INTERFACE_ID,
      client: {
        getParamset: () => (answering ? Promise.resolve({ STATE: true }) : refuse()),
        getValue: refuse,
      },
      registry,
      valueCache,
      eventBus: new EventBus(),
      now: () => 0,
      sleep: () => Promise.resolve(),
      answers: () => Promise.resolve(true),
    });
    await values.reread(() => undefined);
    await values.retryUnread();
    expect(values.unreadValues()).toHaveLength(81);

    answering = true;
    await values.tryUnread();
    expect(values.unreadValues()).toHaveLength(40);
    expect(values.unreadValues().every(({ parameter }) => parameter === 'BROKEN')).toBe(true);
  });
});

describe('InterfaceValues of a device that is removed while it is read', () => {
  it.each(['removed', 'added again'])('drops the late answer (%s)', async (then) => {
    const registry = new DeviceRegistry();
    registry.upsert(device('A', 1));
    const valueCache = new ValueCache();
    const answers: Array<(value: Record<string, unknown>) => void> = [];
    const values = new InterfaceValues({
      interfaceId: INTERFACE_ID,
      client: {
        getParamset: () => new Promise((resolve) => answers.push(resolve)),
        getValue: () => Promise.reject(new Error('not expected')),
      },
      registry,
      valueCache,
      eventBus: new EventBus(),
      now: () => 0,
      sleep: () => new Promise(() => undefined),
      answers: () => Promise.resolve(true),
    });
    const held = () => [...valueCache.entries()].map(([, { value }]) => value);
    const early = Promise.all(values.seedTasks().map((task) => task()));
    registry.removeDevice('A');
    values.forgetDevice('A');
    if (then === 'added again') registry.upsert(device('A', 1));
    answers[0]?.({ STATE: false });
    await early;
    expect(held()).toEqual([]);
    expect(values.unreadValues()).toHaveLength(then === 'removed' ? 0 : 1);
    if (then === 'removed') return;
    const late = values.readNew(new Set(['A']));
    answers[1]?.({ STATE: true });
    await late;
    expect(held()).toEqual([true]);
    expect(values.unreadValues()).toEqual([]);
  });
});

describe('InterfaceValues of a device added again while the interface is registered', () => {
  it('goes on asking for what the new one did not give', async () => {
    const registry = new DeviceRegistry();
    registry.upsert(device('A', 1));
    let refusing = false;
    const refuse = () => Promise.reject(new Error('fault'));
    const values = new InterfaceValues({
      interfaceId: INTERFACE_ID,
      client: {
        getParamset: () => (refusing ? refuse() : Promise.resolve({ STATE: false })),
        getValue: refuse,
      },
      registry,
      valueCache: new ValueCache(),
      eventBus: new EventBus(),
      now: () => 0,
      sleep: () => Promise.resolve(),
      answers: () => Promise.resolve(true),
    });
    for (const task of values.seedTasks()) await task();
    values.registering();
    registry.removeDevice('A');
    values.forgetDevice('A');
    registry.upsert(device('A', 1));
    refusing = true;
    await values.reread(() => undefined);
    expect(values.unreadValues()).toHaveLength(1);
  });
});

describe('InterfaceValues of a device that is swapped', () => {
  interface Client {
    getParamset: (address: string) => Promise<Record<string, unknown>>;
    getValue: (address: string, parameter: string) => Promise<unknown>;
  }

  const spec = parameterSpecFromData({ TYPE: 'BOOL', OPERATIONS: 5, FLAGS: 1 });

  /** A device with a STATE, and an X its paramset never gives. */
  function twoStates(address: string): DeviceNode {
    const node = device(address, 1);
    const parameters = new Map([
      ['STATE', { VALUES: spec }],
      ['X', { VALUES: spec }],
    ]);
    return { ...node, channels: node.channels.map((channel) => ({ ...channel, parameters })) };
  }

  function setup(nodes: readonly DeviceNode[]) {
    const registry = new DeviceRegistry();
    for (const node of nodes) registry.upsert(node);
    const valueCache = new ValueCache();
    const passed: Array<() => void> = [];
    const refuse = (): Promise<never> => Promise.reject(new Error('fault'));
    const client: Client = {
      getParamset: () => Promise.resolve({ STATE: false }),
      getValue: refuse,
    };
    const eventBus = new EventBus();
    const told: string[] = [];
    eventBus.subscribe({
      type: 'valueUnread',
      handler: ({ dpk }) => void told.push(dpk.parameter),
    });
    const values = new InterfaceValues({
      interfaceId: INTERFACE_ID,
      client: {
        getParamset: (address) => client.getParamset(address),
        getValue: (address, parameter) => client.getValue(address, parameter),
      },
      registry,
      valueCache,
      eventBus,
      now: () => 0,
      sleep: () => new Promise((resolve) => passed.push(resolve)),
      answers: () => Promise.resolve(true),
    });
    const swap = (node: DeviceNode): void => {
      registry.removeDevice(node.address);
      values.forgetDevice(node.address);
      registry.upsert(node);
    };
    const held = () => [...valueCache.entries()].map(([id]) => id.split(':').at(-1));
    const unread = () =>
      values.unreadValues().map((dpk) => `${dpk.channelAddress} ${dpk.parameter}`);
    return { client, values, swap, held, unread, refuse, passed, told };
  }

  it('keeps nothing the paramset of the old one gave', async () => {
    const node = twoStates('A');
    const { client, values, swap, held, unread } = setup([
      {
        ...node,
        channels: node.channels.map((c) => ({
          ...c,
          parameters: new Map([...c.parameters].reverse()),
        })),
      },
    ]);
    // X is asked first, alone; the paramset already gave STATE.
    client.getValue = () => {
      swap(node);
      return Promise.resolve(true);
    };
    await expect(values.reread(() => undefined)).resolves.toBe(false);
    expect(held()).toEqual([]);
    expect(unread()).toEqual(['A:1 STATE', 'A:1 X']);
  });

  it('tells as unread also what the old one gave before it went', async () => {
    const node = twoStates('A');
    const { client, values, swap, held, told, refuse } = setup([node]);
    client.getValue = () => {
      swap(node);
      return refuse();
    };
    await values.reread(() => undefined);
    expect(held()).toEqual([]);
    expect(told).toEqual(['STATE', 'X']);
  });

  it('goes on asking for what the new one could not give during the read', async () => {
    const [a, b] = [device('A', 1), device('B', 1)];
    const { client, values, swap, unread, refuse } = setup([a, b]);
    client.getParamset = async (address) => {
      if (address !== 'B:1') return { STATE: false };
      swap(a);
      client.getParamset = refuse;
      await values.readNew(new Set(['A']));
      return { STATE: false };
    };
    await expect(values.reread(() => undefined)).resolves.toBe(false);
    expect(unread()).toEqual(['A:1 STATE']);
  });

  it('asks for the new one when the read had passed it', async () => {
    const [a, b] = [device('A', 1), device('B', 1)];
    const { client, values, swap, unread } = setup([a, b]);
    client.getParamset = (address) => {
      if (address === 'B:1') swap(a);
      return Promise.resolve({ STATE: false });
    };
    await expect(values.reread(() => undefined)).resolves.toBe(false);
    expect(unread()).toEqual(['A:1 STATE']);
  });

  it('goes on asking for all of the new one when a retry for the old one ends late', async () => {
    const node = twoStates('A');
    const { client, values, swap, unread, refuse, passed } = setup([node]);
    await values.reread(() => undefined);
    expect(unread()).toEqual(['A:1 X']);
    let late = (): void => undefined;
    client.getValue = () =>
      new Promise((_resolve, reject) => (late = () => reject(new Error('fault'))));
    void values.retryUnread();
    passed[0]?.();
    await new Promise((resolve) => setTimeout(resolve, 0));
    swap(node);
    client.getParamset = refuse;
    for (const task of values.seedTasks(new Set(['A']))) await task();
    expect(unread()).toEqual(['A:1 STATE', 'A:1 X']);
    late();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(unread()).toEqual(['A:1 STATE', 'A:1 X']);
  });
});
