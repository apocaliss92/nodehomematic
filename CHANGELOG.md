# Changelog

## [Unreleased]

## [0.12.0] - 2026-12-29

### Added

- `Homematic.refreshInterface(name)` checks one interface now: ping, register the callback again, re-read the values. Resolves `false` when any of it failed; calls made meanwhile share the run.
- `valueUnread` event: the interface answers again after a lost link, but whether this value is still true is not known. `kept: false`: it could not be read and is `null` now. `kept: true`: the CCU only sends it as an event, so `getValue()` still returns the old one.
- `valueConfirmed` event: a value told as `valueUnread` is known again and unchanged. Told once, before `CONNECTED` when it happens during a recovery. A value that differs is told as `valueChanged` alone.
- `HmLock.isKnown`: whether the CCU said locked or unlocked. The library always sets it; it is optional in the type, so code that builds an `HmLock` still compiles.

### Changed

- `start()` goes on with the interfaces that answer and rejects only when none does. It used to reject when one was silent. Each silent one is told as a `connection` event with a state other than `CONNECTED` before `start()` resolves (listen before you call it), and is tried until it answers; devices not known from the cache then arrive as `deviceAdded` and their values as `valueChanged`, before `CONNECTED`. So `start()` can resolve with devices missing from `devices()`.
- A value that could not be read back after a lost link reads `null`, told as `valueChanged` with `value: null` (and as `valueUnread`). It used to keep its old value silently. It is read again after 5, 10, 20, 40 and 80 s and then one channel a minute, until it answers; a value that could not be read at start, or that the answer left out, is told as `valueUnread` before `start()` resolves and tried again the same way.
- `HmLock.isLocked` of a classic RF lock is `false` while its state is unknown. It used to be `true`.
- An interface is lost when it leaves three pings in a row unanswered, which wait 10, 20 and 30 s: together as long as the one ping of 60 s before. A ping that fails at once is repeated at once. `start()` waits as long only while no interface has answered; one that is slow while another answers joins later.
- Values are read back with one `getParamset` per channel, like at start; `getValue` is used only for what that did not give.
- A `newDevices` push for devices already known is ignored: no `deviceAdded`, no descriptions fetched, no names re-read (use `refreshNames()`). The CCU sends one for every device after each registration. A new device is told once, and only its own descriptions are fetched.

### Fixed

- A `start()` that fails, or is stopped half-way, releases the callback port, timers and connections. The next `start()` failed with `EADDRINUSE`, and one on the same instance resolved without having started.
- Each interface is probed and recovered on its own. When several went away, only the first was told, and the others waited for its recovery.
- An error during a recovery (e.g. a refused callback registration) is a failed attempt and is retried. It used to end the recovery with the interface told as `RECONNECTING` for good.
- An interface that came back after `FAILED` is told as `CONNECTED`.
- An interface that goes away again while its values are read back is not told as `CONNECTED`.
- A CCU that restarted between two checks answers pings but has forgotten the callback. It is noticed after three checks without any event, about 45 s to 1 min, when it sent a PONG before; it used to take 3 to 4 minutes.
- Value reads without an answer no longer open the circuit breaker, which refused the reads after them: a ping tells whether the interface is gone or only this channel is silent. After two silent channels the rest of that device is not asked but tried again later, like any value that could not be read.
- A `stop()` during a registration waits for it (5 s at most) and takes the callback back; it asks a lost interface once, for 2 s. A `start()` waits for a `stop()` that is under way.
- An interface other than `HmIP-RF` and `BidCos-RF` that never sends a PONG is no longer lost for that, nor for being quiet. While it sends no events, its callback is registered and its values are read again every 15 minutes, without telling it as lost.
- A `stop()` before the first ping of a `start()` is answered leaves no callback behind on the CCU.
- The values of a device paired while connected are read at once.
- An outage of more than 3 minutes is not followed by a second, false one.
- An interface missing from the description cache is discovered at the next start.
- The value read at start no longer replaces a newer one pushed meanwhile, and a device the CCU lists again keeps its values.
- A device that is removed and added again is read like a new one. It used to keep the values from before without a word. This holds while the values are being read too, at start or after a lost link.

## [0.11.1] - 2026-12-28

### Fixed

- A value that changed while the link to the CCU was down is told as `valueChanged` once the link is back, before `CONNECTED`. The values read back after a lost link used to reach `getValue` only through the next push. A value pushed during the read-back is kept.

## [0.11.0] - 2026-12-06

### Added

- `deviceUpdated` event: after the CCU reports a changed device descriptor (`updateDevice`, e.g. a new `AVAILABLE_FIRMWARE` or `FIRMWARE_UPDATE_STATE`), the refreshed device is published as `{ device, snapshot, replaced: true }`. The device object is replaced, not mutated, so earlier `HmDevice` snapshots stay stale. `deviceAdded` is unchanged and is not published for a re-discovery. An `updateDevice` for an address that was not known before, or that the CCU no longer lists, publishes nothing (new devices arrive through `deviceAdded`).

## [0.10.0] - 2026-12-06

### Added

- `Homematic.inboxAddresses()` lists the devices in the CCU inbox (ReGa `ReadyConfig()` false) in one round-trip.
- `Homematic.confirmInboxDevice(address)` takes a device out of the CCU inbox like the WebUI "Done" (`ReadyConfig(true)` on the device and its channels) and resolves with the state read back.
- `Homematic.acknowledgeAlarm(nameOrId)` acknowledges a CCU alarm system variable (ReGa `AlReceipt()`, the WebUI "Acknowledge"); such variables are read-only for `setSystemVariable`.

## [0.9.3] - 2026-11-21

### Added

- `Homematic.keyProgramReferences(keyAddresses)` reads, in one ReGa scan of all programs, which CCU programs reference a key channel (`PRESS_SHORT` / `PRESS_LONG`), including programs written by hand on the CCU. It rejects when the CCU cannot be read.
- `Homematic.refreshNames()` re-reads device and channel names from the CCU WebUI, so a rename done on the CCU shows in `devices()`.

### Fixed

- A `newDevices` / re-added device is named from a fresh WebUI read, not the snapshot taken at `start()`, so a device named after pairing no longer shows without its name.

## [0.9.1] - 2026-11-16

### Fixed

- JSON-RPC logins are never locked out: a refused login backs off (1 s doubling, up to 5 min) and all callers share one login attempt; `LoginBackoffError` names the wait.
- The session heals after a CCU reboot: a call that fails on an expired session logs in again and retries once; a reconnect resets the backoff.
- A JSON-RPC call that a booting CCU answers with HTTP 5xx is retried after 0.5, 1 and 2 s, then fails with `BackendUnavailableError`.

## [0.9.0] - 2026-11-14

### Added

- `deleteProgram(programId)` deletes one CCU program by its ReGa id (digits only). A missing id, or an id that is not a program, returns `{ removed: false }` and deletes nothing. Needs WebUI credentials. The script deletes only an id listed by `ID_PROGRAMS.EnumUsedIDs()`, then `dom.DeleteObject` (`programs.fn` `DeleteProgram`).

### Fixed

- `ensureKeyEventProgram`, `getKeyEventProgram` and `removeKeyEventProgram` no longer follow the last program when several share a name. They throw `ValidationError` naming the program and its ids; `deleteProgram(id)` removes one of them.

## 0.8.1

### Fixed

- A key press (`PRESS_SHORT`, `PRESS_LONG`, any ACTION parameter) pushed by the CCU is emitted as `valueChanged` every time. Each press carries the same `true`, so the "value unchanged" check swallowed every press after the first until something reset the value. A value read back from a VALUES paramset (start-up seeding) is never emitted as a press.

## 0.8.0

### Added

- `diagnoseKeyEvents(deviceAddress)`: a read-only diagnosis of "why does a HmIP key not deliver `PRESS_SHORT`?". For the device's key channels it reads the central link counter, direct links, VALUES and MASTER over XML-RPC, the maintenance channel `:0` (`CONFIG_PENDING`, `UNREACH`, `RSSI_DEVICE`, `RSSI_PEER`, `UPDATE_PENDING`), the ReGa channel and `PRESS_*` data point objects (value, last update) and every program whose condition references them (needs WebUI credentials; otherwise `rega.available` is `false`), plus when this client last received an event per parameter and the interface's connection state. Each section fails on its own with `{ ok: false, error }`. ReGa properties are cited in `src/central/rega/key-diagnosis.ts`; unverified against a live CCU.

## 0.7.0

### Added

- Key event programs for HmIP: `ensureKeyEventProgram`, `getKeyEventProgram` and `removeKeyEventProgram`. A HmIP device sends key presses to the access point only while a CCU program uses the key; `ensureKeyEventProgram` creates (or rewrites, idempotent by name) a program whose conditions are `PRESS_SHORT` / `PRESS_LONG` on update of the given channels, with no destination. ReGa scripts modelled on eq-3/occu `WebUI/bin/hm_autoconf` and `rega/esp/{sico,programs}.fn`; unverified against a live CCU.

## 0.6.0

### Added

- Direct links: `addLink`, `removeLink` (both idempotent) and `listLinks`, which returns each link's name, description and resolved profile.
- Switch link profiles for `KEY_TRANSCEIVER` → `SWITCH_VIRTUAL_RECEIVER` links: `getLinkProfile` reads short and long press as `toggle | on | off | none`, or `custom` when the paramset matches no catalogue entry exactly; `setLinkProfile` writes exactly the catalogue values and never rewrites a `custom` link. The catalogue comes from eq-3/occu `WebUI/www/config/easymodes/SWITCH_VIRTUAL_RECEIVER/KEY_TRANSCEIVER.tcl`.
- Renames over ReGa: `renameDevice` (optionally every channel to `<name>:<channelIndex>`) and `renameChannel`; `devices()` reflects the new names.
- Rooms over ReGa: `listRooms`, `createRoom`, `renameRoom`, `deleteRoom`, `addChannelToRoom`, `removeChannelFromRoom`.

### Changed

- `getParamset` / `putParamset` on the interface client accept a peer channel address as the paramset key (link paramsets).
