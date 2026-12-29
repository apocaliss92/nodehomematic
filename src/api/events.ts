/**
 * The public event map emitted by the {@link TypedEventEmitter} on the facade.
 *
 * Each key is an event name; its value type is the payload delivered to
 * listeners. `ready` has no payload (`void`) — see {@link TypedEventEmitter}
 * for the ergonomic `emit('ready')`-with-no-argument handling.
 */

import type { HmValue } from '../model/converter.js';
import type { HmDevice } from './types.js';

/** Payload of a global `valueChanged` event. */
export interface ValueChangedEvent {
  /** Stable data-point id (dpk encoded). */
  readonly dpId: string;
  /** Device address, e.g. `VCU0000001`. */
  readonly device: string;
  /** Channel address, e.g. `VCU0000001:1`. */
  readonly channel: string;
  /** Parameter name, e.g. `STATE`. */
  readonly parameter: string;
  /** New converted value; `null` when it is no longer known (see {@link ValueUnreadEvent}). */
  readonly value: HmValue;
  /** Previous converted value. */
  readonly prevValue: HmValue;
  /** Epoch-ms timestamp of the change. */
  readonly ts: number;
}

/**
 * Payload of `valueUnread`: after a lost link (or in `refreshInterface()`) the
 * interface answers again, but whether this value is still true is not known.
 *
 * - `kept: false`: it could not be read. It reads `null` until the CCU sends or
 *   answers it (the library goes on asking); when it was known before, a
 *   `valueChanged` with `value: null` follows.
 * - `kept: true`: the CCU never lets it be read, only sends it as an event.
 *   `getValue()` returns the old value until the next event, which is told as
 *   `valueChanged` when it differs, else as {@link ValueConfirmedEvent}. Whether
 *   to trust it until then is up to you.
 */
export interface ValueUnreadEvent {
  /** Stable data-point id (dpk encoded). */
  readonly dpId: string;
  /** Device address, e.g. `VCU0000001`. */
  readonly device: string;
  /** Channel address, e.g. `VCU0000001:1`. */
  readonly channel: string;
  /** Parameter name, e.g. `STATE`. */
  readonly parameter: string;
  /** The value that is no longer known to be true; `null` when none was. */
  readonly prevValue: HmValue;
  /** Whether `getValue()` still returns `prevValue`. */
  readonly kept: boolean;
  /** Epoch-ms timestamp. */
  readonly ts: number;
}

/**
 * Payload of `valueConfirmed`: a value told as `valueUnread` is known again, by an
 * event or a read, and is what it was. A value that differs, or that was `null`
 * meanwhile (`kept: false`), is told as `valueChanged` alone.
 *
 * Told once, however often the value was told as unread since it was last known.
 * An interface that comes back is told as `CONNECTED` after the `valueUnread`,
 * `valueChanged` and `valueConfirmed` of its recovery; a value that becomes known
 * later is told then. Without a lost link (`refreshInterface()`, a quiet
 * registration) there is no `connection` event, only these.
 */
export interface ValueConfirmedEvent {
  /** Stable data-point id (dpk encoded). */
  readonly dpId: string;
  /** Device address, e.g. `VCU0000001`. */
  readonly device: string;
  /** Channel address, e.g. `VCU0000001:1`. */
  readonly channel: string;
  /** Parameter name, e.g. `STATE`. */
  readonly parameter: string;
  /** The value, unchanged. */
  readonly value: HmValue;
  /** Epoch-ms timestamp of the event or read. */
  readonly ts: number;
}

/** Payload of a device add/remove event. */
export interface DeviceEvent {
  readonly device: string;
}

/**
 * Payload of `deviceUpdated`: a known device, still listed by the CCU, was re-discovered after it
 * reported a changed descriptor (firmware version, available firmware, firmware
 * update state, ...).
 *
 * The device object is REPLACED, not mutated: `HmDevice` snapshots obtained
 * earlier (`devices()`, an earlier `deviceUpdated`) keep their old values, so a
 * consumer swaps them for `snapshot`. `replaced` is always `true`; it is there
 * so the contract is visible in the payload.
 */
export interface DeviceUpdatedEvent extends DeviceEvent {
  /** The refreshed device; supersedes every earlier snapshot of `device`. */
  readonly snapshot: HmDevice;
  /** The previous device object was replaced, not mutated. */
  readonly replaced: true;
}

/** Payload of an interface connection-state change. */
export interface ConnectionEvent {
  /** `<centralName>-<interface>`, e.g. `nodehomematic-HmIP-RF`. */
  readonly interfaceId: string;
  /**
   * `CONNECTED`: the callback is registered and the values were read again; those
   * that could not be were told as `valueUnread` before. Any
   * other state (`RECONNECTING`; `FAILED` after several attempts, which go on):
   * the interface does not answer, and its values are those from before.
   */
  readonly state: string;
}

/** The typed map of public events to their payloads. */
export type HomematicEventMap = {
  valueChanged: ValueChangedEvent;
  /** A value could not be read after a lost link; see {@link ValueUnreadEvent}. */
  valueUnread: ValueUnreadEvent;
  /** A value told as unread is known again and unchanged; see {@link ValueConfirmedEvent}. */
  valueConfirmed: ValueConfirmedEvent;
  deviceAdded: DeviceEvent;
  /** A known device was re-discovered; see {@link DeviceUpdatedEvent}. */
  deviceUpdated: DeviceUpdatedEvent;
  deviceRemoved: DeviceEvent;
  connection: ConnectionEvent;
  ready: void;
  error: Error;
};
