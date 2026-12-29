/**
 * {@link InterfaceValues} — reads the VALUES of one interface and knows which of
 * them could not be read.
 *
 * Three occasions, one kind of read ({@link InterfaceValues.ask}): the first one
 * ({@link InterfaceValues.seedTasks}, {@link InterfaceValues.readNew}), after the
 * callback was registered again ({@link InterfaceValues.reread}), and later for
 * what neither got: a few rounds with growing pauses
 * ({@link InterfaceValues.retryUnread}), then one channel at a time from a slow
 * job ({@link InterfaceValues.tryUnread}).
 *
 * A read without an answer is judged by a ping, not by the circuit breaker: when
 * the ping is answered, only that channel is silent and the others are read on.
 */
import { ParameterType, ParamsetKey } from '../support/constants.js';
import { dpkToUniqueId, makeDpk, type DataPointKey } from '../support/dpk.js';
import { NoConnectionError, TimeoutError } from '../support/errors.js';
import type { InterfaceClient } from '../transport/interface-client.js';
import type { RecoverySleep } from './connection/recovery.js';
import type { DeviceRegistry } from './device-registry.js';
import type { EventBus } from './event-bus.js';
import type { ChannelNode } from './graph.js';
import type { CachedValue, ValueCache } from './store/value-cache.js';

/** Pauses before the quick rounds over the values that could not be read. */
const RETRY_PAUSES_MS = [5_000, 10_000, 20_000, 40_000, 80_000] as const;
/** Channels in a row that may be refused before a round ends: the CCU is not ready yet. */
const MAX_REFUSED_IN_A_ROW = 5;
/** Silent channels after which the rest of their device is not asked. */
const MAX_SILENT_PER_DEVICE = 2;
/** How long a read waits for its answer. */
const READ_TIMEOUT_MS = 30_000;
/** The same once {@link PATIENT_SILENT_READS} went unanswered: silence may not add up to hours. */
const SHORT_READ_TIMEOUT_MS = 5_000;
const PATIENT_SILENT_READS = 4;

export interface InterfaceValuesOptions {
  readonly interfaceId: string;
  readonly client: Pick<InterfaceClient, 'getParamset' | 'getValue'>;
  readonly registry: DeviceRegistry;
  readonly valueCache: ValueCache;
  readonly eventBus: EventBus;
  readonly now: () => number;
  readonly sleep: RecoverySleep;
  /** Whether the interface answers a ping. */
  readonly answers: () => Promise<boolean>;
}

/** The values to read from one channel. */
interface ChannelRead {
  readonly address: string;
  readonly values: readonly DataPointKey[];
}

/**
 * How a read call ended. `refused`: the CCU answered with a fault. `silent`: this
 * call got no answer although a ping does.
 */
type ReadOutcome<T> =
  | { readonly outcome: 'answered'; readonly value: T }
  | { readonly outcome: 'refused' | 'silent' };

/** The silence met in one pass over the channels: it shortens what follows. */
class Silence {
  private total = 0;
  private readonly byDevice = new Map<string, number>();

  public get timeoutMs(): number {
    return this.total < PATIENT_SILENT_READS ? READ_TIMEOUT_MS : SHORT_READ_TIMEOUT_MS;
  }

  public add(channelAddress: string): void {
    const device = deviceOf(channelAddress);
    this.total += 1;
    this.byDevice.set(device, (this.byDevice.get(device) ?? 0) + 1);
  }

  /** Enough channels of this device were silent: the rest is not asked. */
  public covers(channelAddress: string): boolean {
    return (this.byDevice.get(deviceOf(channelAddress)) ?? 0) >= MAX_SILENT_PER_DEVICE;
  }
}

function deviceOf(channelAddress: string): string {
  return channelAddress.split(':')[0] ?? channelAddress;
}

export class InterfaceValues {
  private readonly stopped = new AbortController();
  /** The values held when the callback was last registered: old until read again. */
  private heldBefore: ReadonlyMap<string, CachedValue> = new Map();
  /** What could not be read, by channel address, the next one to try first. */
  private readonly unread = new Map<string, ChannelRead>();
  /** Changes when the values are read anew, which ends the retries before it. */
  private round = 0;
  /** The quick rounds are over: {@link tryUnread} takes what is left. */
  private slow = false;
  private trying = false;
  /** How often each device was removed: an answer asked for before that is not of the present one. */
  private readonly removals = new Map<string, number>();

  public constructor(private readonly options: InterfaceValuesOptions) {}

  /** The callback is about to be registered: what is held now is old until read again. */
  public registering(): void {
    this.endRetries();
    this.heldBefore = new Map(this.options.valueCache.entries());
  }

  /** The interface is lost: nothing is tried until its values are read anew. */
  public endRetries(): void {
    this.round += 1;
    this.slow = false;
  }

  /** End every wait and retry for good. */
  public stop(): void {
    this.endRetries();
    this.stopped.abort();
  }

  /** The device is gone; one added at its address later is read like a new one. */
  public forgetDevice(deviceAddress: string): void {
    this.removals.set(deviceAddress, (this.removals.get(deviceAddress) ?? 0) + 1);
    this.options.valueCache.deleteDevice(this.options.interfaceId, deviceAddress);
    const prefix = `${this.options.interfaceId}:${deviceAddress}:`.toLowerCase();
    this.heldBefore = new Map([...this.heldBefore].filter(([id]) => !id.startsWith(prefix)));
    for (const address of [...this.unread.keys()]) {
      if (deviceOf(address) === deviceAddress) this.unread.delete(address);
    }
  }

  // --- first read -----------------------------------------------------------

  /**
   * The first read of every channel, of all devices or of `devices`, as tasks
   * that may run side by side. Each takes all its channel answers and resolves
   * how many values that was; none rejects. What was not given, a readable value
   * the answer leaves out included, is left to the retries.
   */
  public seedTasks(devices?: ReadonlySet<string>): Array<() => Promise<number>> {
    const silence = new Silence();
    let gone = false;
    return this.channels()
      .filter(({ address }) => devices === undefined || devices.has(deviceOf(address)))
      .filter((channel) => [...channel.parameters.values()].some((spec) => spec.VALUES))
      .map((channel) => async () => {
        let count = 0;
        if (!gone && !silence.covers(channel.address)) {
          try {
            count = await this.seedChannel(channel.address, silence);
          } catch {
            gone = true; // the interface does not even answer a ping
          }
        }
        this.queueMissing(channel.address);
        return count;
      });
  }

  private async seedChannel(address: string, silence: Silence): Promise<number> {
    const answer = await this.readParamset(address, silence);
    if (answer.outcome !== 'answered') return 0;
    let count = 0;
    for (const [parameter, value] of Object.entries(answer.value)) {
      const dpk = makeDpk(this.options.interfaceId, address, ParamsetKey.VALUES, parameter);
      // Only a push can have filled it since the start: it is newer than this answer.
      if (this.options.valueCache.get(dpk) !== undefined) continue;
      await this.take(dpk, value);
      count += 1;
    }
    return count;
  }

  /** Read devices that came while the interface is up, and tell what they did not give. */
  public async readNew(devices: ReadonlySet<string>): Promise<void> {
    for (const task of this.seedTasks(devices)) await task();
    for (const dpk of this.unreadValues()) {
      if (devices.has(deviceOf(dpk.channelAddress))) await this.publishUnread(dpk, false);
    }
    void this.retryUnread();
  }

  /** The values that could not be read and were not sent since. */
  public unreadValues(): DataPointKey[] {
    return [...this.unread.values()].flatMap(({ values }) => this.missing(values));
  }

  private missing(values: readonly DataPointKey[]): DataPointKey[] {
    return values.filter((dpk) => this.options.valueCache.get(dpk) === undefined);
  }

  /** Put a channel at the end of those to try again, or drop it when nothing is left or it is gone. */
  private queueMissing(address: string): void {
    this.unread.delete(address);
    const channel = this.options.registry.getChannel(address);
    if (channel === undefined) return;
    const values = this.missing(this.statesOf(channel, true));
    if (values.length > 0) this.unread.set(address, { address, values });
  }

  /**
   * Leave every value that is not held to the retries: what a read did not give, and
   * the device that was added again after a read had passed it.
   */
  public queueAllMissing(): void {
    for (const { address } of this.channels()) this.queueMissing(address);
  }

  // --- after a registration -------------------------------------------------

  /**
   * Re-read every state of the interface, one call at a time, and publish each
   * like the first read: the data points take it, and the facade tells only what
   * changed. What the CCU did not give is forgotten and told; what it only sends
   * as an event is told and kept. Resolves whether all that can be read was;
   * rejects, having forgotten nothing, when the interface does not answer a ping.
   */
  public async reread(assertRunning: () => void): Promise<boolean> {
    const silence = new Silence();
    const unread: ChannelRead[] = [];
    for (const read of this.stateReads()) {
      assertRunning();
      const values = silence.covers(read.address)
        ? read.values
        : await this.readChannel(read, silence);
      if (values.length > 0) unread.push({ address: read.address, values });
    }
    // A fault per value and an interface that is going down look the same from here.
    if (unread.length > 0 && !(await this.options.answers())) {
      throw new NoConnectionError(
        `${this.options.interfaceId} went away while its values were read`,
      );
    }
    assertRunning();
    for (const { values } of unread) {
      for (const dpk of values) await this.giveUp(dpk);
    }
    await this.tellUnconfirmed();
    this.queueAllMissing();
    return unread.length === 0 && this.unread.size === 0;
  }

  /** Forget a value that could not be read again, unless it was pushed since the registration. */
  private async giveUp(dpk: DataPointKey): Promise<void> {
    if (!this.isHeldFromBefore(dpk)) return;
    this.options.valueCache.delete(dpk);
    await this.publishUnread(dpk, false);
  }

  /** Values without a read: whether one held from before is still true is not known. */
  private async tellUnconfirmed(): Promise<void> {
    for (const channel of this.channels()) {
      for (const dpk of this.statesOf(channel, false)) {
        if (this.options.valueCache.get(dpk) === undefined || !this.isHeldFromBefore(dpk)) continue;
        await this.publishUnread(dpk, true);
      }
    }
  }

  private isHeldFromBefore(dpk: DataPointKey): boolean {
    return this.options.valueCache.get(dpk) === this.heldBefore.get(dpkToUniqueId(dpk));
  }

  private async publishUnread(dpk: DataPointKey, kept: boolean): Promise<void> {
    await this.options.eventBus.publish({
      type: 'valueUnread',
      dpk,
      kept,
      at: this.options.now(),
    });
  }

  // --- retries --------------------------------------------------------------

  /** Read what could not be read again, in a few rounds with growing pauses. */
  public async retryUnread(): Promise<void> {
    this.round += 1;
    const { round } = this;
    for (const pause of RETRY_PAUSES_MS) {
      if (this.unread.size === 0) return;
      await this.options.sleep(pause, this.stopped.signal);
      let refused = 0;
      for (const address of [...this.unread.keys()]) {
        if (round !== this.round) return;
        const result = await this.retryChannel(address);
        if (result === 'stop') break;
        refused = result === 'read' ? 0 : refused + 1;
        if (refused >= MAX_REFUSED_IN_A_ROW) break;
      }
      if (round !== this.round) return;
    }
    this.slow = true;
  }

  /** One slow try: one channel, and the next as long as they answer. */
  public async tryUnread(): Promise<void> {
    if (!this.slow || this.trying) return;
    this.trying = true;
    try {
      for (const address of [...this.unread.keys()]) {
        if (!this.slow || (await this.retryChannel(address)) !== 'read') return;
      }
    } finally {
      this.trying = false;
    }
  }

  /** `read`: at least one value was; `stop`: the interface does not answer, or is read anew. */
  private async retryChannel(address: string): Promise<'read' | 'unread' | 'stop'> {
    const read = this.unread.get(address);
    if (read === undefined) return 'read';
    const { round } = this;
    // A value the CCU sent meanwhile needs no read.
    const missing = this.missing(read.values);
    let values: readonly DataPointKey[];
    try {
      values =
        missing.length === 0
          ? []
          : await this.readChannel({ address, values: missing }, new Silence());
    } catch {
      return 'stop';
    }
    if (round !== this.round) return 'stop';
    this.queueMissing(address);
    return values.length === 0 || values.length < missing.length ? 'read' : 'unread';
  }

  // --- reading --------------------------------------------------------------

  /**
   * Read values of one channel: its paramset, and one by one what that did not
   * give. Resolves those the CCU did not answer, which is all of them when the device
   * is removed meanwhile; rejects when the interface does not answer a ping.
   */
  private async readChannel(read: ChannelRead, silence: Silence): Promise<DataPointKey[]> {
    const { client, valueCache } = this.options;
    const device = deviceOf(read.address);
    const removals = this.removals.get(device);
    const isRemoved = (): boolean => this.removals.get(device) !== removals;
    const before = new Map(read.values.map((dpk) => [dpk, valueCache.get(dpk)]));
    const paramset = await this.readParamset(read.address, silence);
    if (paramset.outcome === 'silent') return [...read.values];

    const given = paramset.outcome === 'answered' ? paramset.value : {};
    const unread: DataPointKey[] = [];
    let silent = false;
    for (const dpk of read.values) {
      let value = given[dpk.parameter];
      if (!Object.hasOwn(given, dpk.parameter)) {
        const single: ReadOutcome<unknown> = silent
          ? { outcome: 'silent' }
          : await this.ask(read.address, silence, (timeoutMs) =>
              client.getValue(dpk.channelAddress, dpk.parameter, { probeMs: timeoutMs }),
            );
        if (single.outcome !== 'answered') {
          silent = single.outcome === 'silent';
          unread.push(dpk);
          continue;
        }
        value = single.value;
      }
      if (isRemoved()) break;
      // The CCU pushed this value while it was being read: the push is newer.
      if (valueCache.get(dpk) === before.get(dpk)) await this.take(dpk, value);
    }
    return isRemoved() ? [...read.values] : unread;
  }

  private readParamset(
    address: string,
    silence: Silence,
  ): Promise<ReadOutcome<Record<string, unknown>>> {
    return this.ask(address, silence, (timeoutMs) =>
      this.options.client.getParamset(address, ParamsetKey.VALUES, { probeMs: timeoutMs }),
    );
  }

  /**
   * One read call; rejects only when the interface does not answer a ping either.
   * An answer for a device removed meanwhile counts as `refused`.
   */
  private async ask<T>(
    address: string,
    silence: Silence,
    call: (timeoutMs: number) => Promise<T>,
  ): Promise<ReadOutcome<T>> {
    const removals = this.removals.get(deviceOf(address));
    try {
      const value = await call(silence.timeoutMs);
      if (this.removals.get(deviceOf(address)) !== removals) return { outcome: 'refused' };
      return { outcome: 'answered', value };
    } catch (error: unknown) {
      if (!(error instanceof NoConnectionError || error instanceof TimeoutError)) {
        return { outcome: 'refused' };
      }
      silence.add(address);
      if (!(await this.options.answers())) throw error;
      return { outcome: 'silent' };
    }
  }

  private async take(dpk: DataPointKey, value: unknown): Promise<void> {
    // Stopped while it was read: a later start must not find it.
    if (this.stopped.signal.aborted) return;
    const receivedAt = this.options.now();
    this.options.valueCache.add(dpk, value, receivedAt);
    await this.options.eventBus.publish({
      type: 'valueReceived',
      dpk,
      value,
      receivedAt,
      origin: 'seed',
    });
  }

  private channels(): ChannelNode[] {
    return this.options.registry
      .getAll()
      .filter((node) => node.interfaceId === this.options.interfaceId)
      .flatMap((node) => node.channels);
  }

  /** Every channel with a state that can be read. */
  private stateReads(): ChannelRead[] {
    return this.channels()
      .map((channel) => ({ address: channel.address, values: this.statesOf(channel, true) }))
      .filter(({ values }) => values.length > 0);
  }

  /** The VALUES parameters of a channel that are a state; a key press (ACTION) is none. */
  private statesOf(channel: ChannelNode, readable: boolean): DataPointKey[] {
    const states: DataPointKey[] = [];
    for (const [parameter, { VALUES: spec }] of channel.parameters) {
      if (spec === undefined || spec.type === ParameterType.ACTION) continue;
      if (spec.readable !== readable) continue;
      states.push(
        makeDpk(this.options.interfaceId, channel.address, ParamsetKey.VALUES, parameter),
      );
    }
    return states;
  }
}
