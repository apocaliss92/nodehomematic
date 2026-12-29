/**
 * {@link InterfaceValues} — reads the VALUES of one interface and knows which of
 * them could not be read.
 *
 * Three occasions, one read ({@link InterfaceValues.readChannel}): at start
 * ({@link InterfaceValues.seedChannel}), after the callback was registered again
 * ({@link InterfaceValues.reread}), and later for what neither got: a few rounds
 * with growing pauses ({@link InterfaceValues.retryUnread}), then one channel at
 * a time from a slow job ({@link InterfaceValues.tryUnread}).
 *
 * A value the CCU did not give is forgotten; one it was never asked for, because
 * our own circuit breaker refused the call, is not: that fails the whole re-read.
 */
import { ParameterType, ParamsetKey } from '../support/constants.js';
import { dpkToUniqueId, makeDpk, type DataPointKey } from '../support/dpk.js';
import { CircuitBreakerOpenError, NoConnectionError, TimeoutError } from '../support/errors.js';
import type { InterfaceClient } from '../transport/interface-client.js';
import type { RecoverySleep } from './connection/recovery.js';
import type { DeviceRegistry } from './device-registry.js';
import type { EventBus } from './event-bus.js';
import type { ChannelNode } from './graph.js';
import type { CachedValue, ValueCache } from './store/value-cache.js';

/** Pauses before the quick rounds over the values that could not be read. */
const RETRY_PAUSES_MS = [5_000, 10_000, 20_000, 40_000, 80_000] as const;
/** Waits for the open circuit breaker without any answer in between, before a re-read fails. */
const MAX_VAIN_WAITS = 3;

export interface InterfaceValuesOptions {
  readonly interfaceId: string;
  readonly client: Pick<InterfaceClient, 'getParamset' | 'getValue' | 'breakerOpenForMs'>;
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
  readonly values: readonly WantedValue[];
}

interface WantedValue {
  readonly dpk: DataPointKey;
  /** It was known once, so the channel leaving it out of its answer is not enough. */
  readonly wasKnown: boolean;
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
  private vainWaits = 0;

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

  // --- start ----------------------------------------------------------------

  /** Addresses of the channels that advertise at least one VALUES parameter. */
  public channelAddresses(): string[] {
    return this.channels()
      .filter((channel) => [...channel.parameters.values()].some((spec) => spec.VALUES))
      .map((channel) => channel.address);
  }

  /**
   * First read of a channel: takes all it answers and resolves how many values
   * that was. Never rejects; a channel that faults is left to the retries.
   */
  public async seedChannel(address: string): Promise<number> {
    const { client, interfaceId, valueCache } = this.options;
    let answer: Record<string, unknown>;
    try {
      answer = await client.getParamset(address, ParamsetKey.VALUES);
    } catch {
      const read = this.stateReads().find((candidate) => candidate.address === address);
      if (read !== undefined) this.unread.set(address, read);
      return 0;
    }
    let count = 0;
    for (const [parameter, value] of Object.entries(answer)) {
      const dpk = makeDpk(interfaceId, address, ParamsetKey.VALUES, parameter);
      // Only a push can have filled it since the start: it is newer than this answer.
      if (valueCache.get(dpk) !== undefined) continue;
      await this.take(dpk, value);
      count += 1;
    }
    return count;
  }

  // --- after a registration -------------------------------------------------

  /**
   * Re-read every state of the interface, one call at a time, and publish each
   * like the read at start: the data points take it, and the facade tells only
   * what changed. What the CCU did not give is forgotten and told; what it only
   * sends as an event is told and kept. Resolves whether all that can be read
   * was; rejects, having forgotten nothing, when the interface went away or the
   * circuit breaker let no read through.
   */
  public async reread(assertRunning: () => void): Promise<boolean> {
    this.vainWaits = 0;
    const unread: ChannelRead[] = [];
    for (const read of this.stateReads()) {
      assertRunning();
      const values = await this.readChannel(read, true);
      if (values.length > 0) unread.push({ address: read.address, values });
    }
    // A fault per value and an interface that is going down look the same from here.
    if (unread.length > 0 && !(await this.options.answers())) {
      throw new NoConnectionError(
        `${this.options.interfaceId} went away while its values were read`,
      );
    }
    assertRunning();
    this.unread.clear();
    for (const read of unread) {
      this.unread.set(read.address, read);
      for (const { dpk } of read.values) await this.giveUp(dpk);
    }
    await this.tellUnconfirmed();
    return unread.length === 0;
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
      for (const { dpk } of this.statesOf(channel, false)) {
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
      for (const address of [...this.unread.keys()]) {
        if (round !== this.round) return;
        if ((await this.retryChannel(address)) === 'stop') break;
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

  /** `stop`: nothing can be read right now, not even another channel. */
  private async retryChannel(address: string): Promise<'read' | 'unread' | 'stop'> {
    const read = this.unread.get(address);
    if (read === undefined) return 'read';
    const { round } = this;
    let values: readonly WantedValue[];
    try {
      // A value the CCU sent meanwhile needs no read.
      const missing = read.values.filter(
        ({ dpk }) => this.options.valueCache.get(dpk) === undefined,
      );
      values = missing.length === 0 ? [] : await this.readChannel({ address, values: missing });
    } catch {
      return 'stop';
    }
    if (round !== this.round) return 'stop';
    this.unread.delete(address);
    if (values.length === 0) return 'read';
    this.unread.set(address, { address, values });
    return 'unread';
  }

  // --- reading --------------------------------------------------------------

  /**
   * Read values of one channel: its paramset, and one by one what that did not
   * give. Resolves those the CCU did not answer. Rejects when the interface is
   * gone, or when the circuit breaker refuses (`patient`: after waiting for it).
   */
  private async readChannel(read: ChannelRead, patient = false): Promise<WantedValue[]> {
    const { client, valueCache } = this.options;
    const before = new Map(read.values.map(({ dpk }) => [dpk, valueCache.get(dpk)]));
    const paramset = await this.ask(
      () => client.getParamset(read.address, ParamsetKey.VALUES),
      patient,
    );
    if (paramset.outcome === 'silent') return [...read.values];

    const unread: WantedValue[] = [];
    for (const wanted of read.values) {
      const { dpk, wasKnown } = wanted;
      let value: unknown;
      if (paramset.outcome === 'answered' && Object.hasOwn(paramset.value, dpk.parameter)) {
        value = paramset.value[dpk.parameter];
      } else {
        // The CCU holds none, and none was ever known.
        if (paramset.outcome === 'answered' && !wasKnown) continue;
        const single = await this.ask(
          () => client.getValue(dpk.channelAddress, dpk.parameter),
          patient,
        );
        if (single.outcome !== 'answered') {
          unread.push(wanted);
          continue;
        }
        value = single.value;
      }
      // The CCU pushed this value while it was being read: the push is newer.
      if (valueCache.get(dpk) === before.get(dpk)) await this.take(dpk, value);
    }
    return unread;
  }

  /**
   * One read call. `refused`: the CCU answered with a fault. `silent`: this call
   * got no answer although a ping does.
   */
  private async ask<T>(
    call: () => Promise<T>,
    patient: boolean,
  ): Promise<
    { readonly outcome: 'answered'; readonly value: T } | { readonly outcome: 'refused' | 'silent' }
  > {
    for (;;) {
      try {
        const value = await call();
        this.vainWaits = 0;
        return { outcome: 'answered', value };
      } catch (error: unknown) {
        if (error instanceof CircuitBreakerOpenError) {
          if (!patient || this.vainWaits >= MAX_VAIN_WAITS || this.stopped.signal.aborted) {
            throw error;
          }
          this.vainWaits += 1;
          await this.options.sleep(this.options.client.breakerOpenForMs, this.stopped.signal);
          continue;
        }
        if (!(error instanceof NoConnectionError || error instanceof TimeoutError)) {
          this.vainWaits = 0;
          return { outcome: 'refused' };
        }
        if (!(await this.options.answers())) throw error;
        return { outcome: 'silent' };
      }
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
  private statesOf(channel: ChannelNode, readable: boolean): WantedValue[] {
    const missed = this.unread.get(channel.address)?.values.filter(({ wasKnown }) => wasKnown);
    const states: WantedValue[] = [];
    for (const [parameter, { VALUES: spec }] of channel.parameters) {
      if (spec === undefined || spec.type === ParameterType.ACTION) continue;
      if (spec.readable !== readable) continue;
      const dpk = makeDpk(this.options.interfaceId, channel.address, ParamsetKey.VALUES, parameter);
      const wasKnown =
        this.options.valueCache.get(dpk) !== undefined ||
        missed?.some((value) => value.dpk.parameter === parameter) === true;
      states.push({ dpk, wasKnown });
    }
    return states;
  }
}
