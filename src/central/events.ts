/**
 * Typed central events. {@link CentralEvent} is a discriminated union keyed on
 * the `type` field; the {@link EventBus} dispatches by that discriminant. Each
 * event has a "natural routing key" (see {@link eventKey}) used by key-specific
 * subscribers.
 */

import { dpkToUniqueId, type DataPointKey } from '../support/dpk.js';

/** A value was received for a data point. */
export interface ValueReceivedEvent {
  readonly type: 'valueReceived';
  readonly dpk: DataPointKey;
  readonly value: unknown;
  /** Monotonic/epoch millis when the value was received. */
  readonly receivedAt: number;
  /**
   * `event`: the CCU pushed it through the XML-RPC callback (a live change or
   * a key press). `seed`: read back from a VALUES paramset (start-up seeding).
   * Absent is treated like `seed` for ACTION parameters: only a pushed event
   * may count as a key press.
   */
  readonly origin?: 'event' | 'seed';
}

/** Whether a value held from before a lost link (or a refresh) is still true is not known. */
export interface ValueUnreadEvent {
  readonly type: 'valueUnread';
  readonly dpk: DataPointKey;
  /**
   * `false`: it could not be read and is forgotten. `true`: the CCU only sends it
   * as an event, so the old value stays until the next one.
   */
  readonly kept: boolean;
  /** Epoch millis when that was found out. */
  readonly at: number;
}

/** A device was added to the registry. */
export interface DeviceAddedEvent {
  readonly type: 'deviceAdded';
  readonly address: string;
}

/**
 * A known device, still listed by the CCU, was re-discovered after an
 * `updateDevice` callback: its descriptor (firmware, availability, ...) was
 * refreshed in the registry. Not an addition (`deviceAdded` is not published),
 * and never published for an address that was unknown before or is no longer listed.
 */
export interface DeviceUpdatedEvent {
  readonly type: 'deviceUpdated';
  readonly address: string;
}

/** A device was removed from the registry. */
export interface DeviceRemovedEvent {
  readonly type: 'deviceRemoved';
  readonly address: string;
}

/** A batch of devices was created (e.g. after `newDevices`). */
export interface DevicesCreatedEvent {
  readonly type: 'devicesCreated';
  readonly addresses: string[];
}

/** An interface connection state transition. */
export interface ConnectionStateChangedEvent {
  readonly type: 'connectionStateChanged';
  readonly interfaceId: string;
  readonly state: string;
  readonly reason?: string;
}

/** A recovery stage transition for an interface. */
export interface RecoveryStageChangedEvent {
  readonly type: 'recoveryStageChanged';
  readonly interfaceId: string;
  readonly stage: string;
}

/** The backend reported a system-level error for an interface. */
export interface SystemErrorEvent {
  readonly type: 'systemError';
  readonly interfaceId: string;
  readonly code: number;
  readonly message: string;
}

/** The central finished its initial startup. */
export interface ReadyEvent {
  readonly type: 'ready';
}

/** Discriminated union of all central events. */
export type CentralEvent =
  | ValueReceivedEvent
  | ValueUnreadEvent
  | DeviceAddedEvent
  | DeviceUpdatedEvent
  | DeviceRemovedEvent
  | DevicesCreatedEvent
  | ConnectionStateChangedEvent
  | RecoveryStageChangedEvent
  | SystemErrorEvent
  | ReadyEvent;

/** All valid event type discriminants. */
export type CentralEventType = CentralEvent['type'];

/**
 * The natural routing key for an event, used by key-specific subscribers:
 * - `valueReceived` / `valueUnread` → the dpk unique id
 * - `deviceAdded` / `deviceUpdated` / `deviceRemoved` → the device address
 * - `connectionStateChanged` / `recoveryStageChanged` / `systemError` → interfaceId
 * - `devicesCreated` / `ready` → `undefined` (no natural key)
 */
export function eventKey(event: CentralEvent): string | undefined {
  switch (event.type) {
    case 'valueReceived':
    case 'valueUnread':
      return dpkToUniqueId(event.dpk);
    case 'deviceAdded':
    case 'deviceUpdated':
    case 'deviceRemoved':
      return event.address;
    case 'connectionStateChanged':
    case 'recoveryStageChanged':
    case 'systemError':
      return event.interfaceId;
    case 'devicesCreated':
    case 'ready':
      return undefined;
  }
}
