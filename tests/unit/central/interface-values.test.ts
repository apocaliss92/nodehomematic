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
