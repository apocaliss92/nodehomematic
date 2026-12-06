/** Inbox membership, confirming a device out of the inbox and acknowledging an alarm, over a fake ReGa runner. */
import { describe, it, expect } from 'vitest';
import {
  CcuTopology,
  type RegaScriptRunner,
} from '../../../../src/central/management/ccu-topology.js';
import {
  ACKNOWLEDGE_ALARM,
  CONFIRM_INBOX_DEVICE,
  LIST_INBOX_DEVICES,
} from '../../../../src/central/rega/scripts.js';
import { runScript, type RegaPostClient } from '../../../../src/central/rega/rega-runner.js';
import { ValidationError } from '../../../../src/support/errors.js';

interface Call {
  readonly script: string;
  readonly params: Record<string, string | number> | undefined;
}

function fake(answer: unknown): { topology: CcuTopology; calls: Call[] } {
  const calls: Call[] = [];
  const runner: RegaScriptRunner = (_label, script, params) => {
    calls.push({ script, params });
    return Promise.resolve(answer);
  };
  return { topology: new CcuTopology(runner), calls };
}

describe('inbox', () => {
  it('lists the addresses ReGa reported as not ready-config', async () => {
    const { topology, calls } = fake(['000A1B2C3D4E5F', '', 7]);
    expect(await topology.inboxAddresses()).toEqual(['000A1B2C3D4E5F']);
    expect(calls[0]?.script).toBe(LIST_INBOX_DEVICES);
  });

  it('reads an unusable answer as an empty inbox', async () => {
    expect(await fake({ oops: true }).topology.inboxAddresses()).toEqual([]);
  });

  it('the confirm script sets ReadyConfig(true) on the device and every channel', () => {
    expect(CONFIRM_INBOX_DEVICE).toContain('oDev.ReadyConfig(true, false)');
    expect(CONFIRM_INBOX_DEVICE).toContain('oChn.ReadyConfig(true, false)');
  });

  it('confirms by address and returns the state read back', async () => {
    const { topology, calls } = fake({ ok: true, readyConfig: 'true' });
    expect(await topology.confirmInboxDevice('000A1B2C3D4E5F')).toEqual({
      address: '000A1B2C3D4E5F',
      readyConfig: true,
    });
    expect(calls[0]?.script).toBe(CONFIRM_INBOX_DEVICE);
    expect(calls[0]?.params).toEqual({ address: '000A1B2C3D4E5F' });
  });

  it('reports a device the CCU still holds in the inbox', async () => {
    const { topology } = fake({ ok: true, readyConfig: 'false' });
    expect((await topology.confirmInboxDevice('000A1B2C3D4E5F')).readyConfig).toBe(false);
  });

  it('refuses an unknown device and a malformed address', async () => {
    await expect(fake({ ok: false }).topology.confirmInboxDevice('NOPE')).rejects.toBeInstanceOf(
      ValidationError,
    );
    const { topology, calls } = fake({ ok: true });
    await expect(topology.confirmInboxDevice('a"; b')).rejects.toBeInstanceOf(ValidationError);
    expect(calls).toHaveLength(0);
  });
});

describe('acknowledgeAlarm', () => {
  it('runs AlReceipt on the named variable and reads the alarm state back', async () => {
    expect(ACKNOWLEDGE_ALARM).toContain('AlReceipt()');
    const { topology, calls } = fake({
      ok: true,
      name: 'WatchDog%3A%20hb-rf-eth-connection',
      alState: 'false',
      value: 'false',
    });
    expect(await topology.acknowledgeAlarm('WatchDog: hb-rf-eth-connection')).toEqual({
      name: 'WatchDog: hb-rf-eth-connection',
      alState: 'false',
      value: false,
    });
    expect(calls[0]?.script).toBe(ACKNOWLEDGE_ALARM);
    expect(calls[0]?.params).toEqual({ name: 'WatchDog: hb-rf-eth-connection' });
  });

  it('refuses an unknown variable', async () => {
    await expect(fake({ ok: false }).topology.acknowledgeAlarm('nope')).rejects.toBeInstanceOf(
      ValidationError,
    );
  });
});

describe('acknowledgeAlarm guards and escaping', () => {
  it('sets a binary alarm back to false after the receipt, and checks the object type first', () => {
    expect(ACKNOWLEDGE_ALARM).toContain('IsTypeOf(OT_VARDP)');
    expect(ACKNOWLEDGE_ALARM).toContain('IsTypeOf(OT_ALARMDP)');
    expect(ACKNOWLEDGE_ALARM.indexOf('AlReceipt()')).toBeLessThan(
      ACKNOWLEDGE_ALARM.indexOf('State(false)'),
    );
  });

  it('names a wrong-type object as such, not as unknown', async () => {
    await expect(
      fake({ ok: false, error: 'type' }).topology.acknowledgeAlarm('Some device'),
    ).rejects.toThrow(/not a system variable or alarm/);
  });

  it('emits a name with a quote and a backslash escaped in the ReGa literal', async () => {
    const scripts: string[] = [];
    const client: RegaPostClient = {
      post: (_method, params) => {
        scripts.push(String(params?.['script']));
        return Promise.resolve('{"ok":true,"name":"x","alState":"false","value":"false"}');
      },
    };
    const topology = new CcuTopology((_label, script, params) =>
      runScript(client, 'sid', script, params),
    );
    await topology.acknowledgeAlarm('A "b" \\ c');
    expect(scripts[0]).toContain('string sRef = "A \\"b\\" \\\\ c";');
  });

  it('refuses a device address with a quote before any script runs', async () => {
    const { topology, calls } = fake({ ok: true });
    await expect(topology.confirmInboxDevice('AB"CD')).rejects.toBeInstanceOf(ValidationError);
    expect(calls).toHaveLength(0);
  });
});
