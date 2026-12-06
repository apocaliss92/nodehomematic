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
  /** New converted value. */
  readonly value: HmValue;
  /** Previous converted value. */
  readonly prevValue: HmValue;
  /** Epoch-ms timestamp of the change. */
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
  readonly interfaceId: string;
  readonly state: string;
}

/** The typed map of public events to their payloads. */
export type HomematicEventMap = {
  valueChanged: ValueChangedEvent;
  deviceAdded: DeviceEvent;
  /** A known device was re-discovered; see {@link DeviceUpdatedEvent}. */
  deviceUpdated: DeviceUpdatedEvent;
  deviceRemoved: DeviceEvent;
  connection: ConnectionEvent;
  ready: void;
  error: Error;
};
