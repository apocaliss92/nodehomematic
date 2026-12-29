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
