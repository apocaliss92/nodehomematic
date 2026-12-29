/**
 * Rock-solid connection recovery.
 *
 * Drives a deterministic stage machine to bring an interface back online after
 * a loss, emitting `recoveryStageChanged` on the {@link EventBus} at every
 * transition. Two paths exist:
 *
 *  - **runtime** (an existing client is present):
 *    COOLDOWN → TCP_CHECKING → RPC_CHECKING → WARMING_UP → STABILITY_CHECK →
 *    RECONNECTING → DATA_LOADING → RECOVERED.
 *  - **startup** (no client yet): TCP_CHECKING → RECONNECTING → DATA_LOADING →
 *    RECOVERED.
 *
 * An attempt that fails or throws waits {@link ConnectionRecovery.nextRetryDelay}
 * and retries from the top; after `maxAttempts` the interface enters FAILED and a
 * heartbeat keeps starting new rounds every `heartbeatMs` until success.
 * Concurrent `recover()` calls for the *same* interface are deduplicated.
 *
 * Interfaces recover independently. A semaphore caps only the part that loads the
 * CCU ({@link ConnectionRecovery.bringUp}: registration and value read-back, one
 * call at a time each); an interface that waits or is probed holds no slot, so
 * one that stays away never holds up another.
 *
 * Every wait goes through the injected `sleep`, and the heartbeat uses an
 * injectable timer, so the whole machine is deterministic under tests.
 */

import { NoConnectionError } from '../../support/errors.js';
import type { EventBus } from '../event-bus.js';

/** Ordered recovery stages emitted as `recoveryStageChanged`. */
export enum RecoveryStage {
  IDLE = 'IDLE',
  COOLDOWN = 'COOLDOWN',
  TCP_CHECKING = 'TCP_CHECKING',
  RPC_CHECKING = 'RPC_CHECKING',
  WARMING_UP = 'WARMING_UP',
  STABILITY_CHECK = 'STABILITY_CHECK',
  RECONNECTING = 'RECONNECTING',
  DATA_LOADING = 'DATA_LOADING',
  RECOVERED = 'RECOVERED',
  FAILED = 'FAILED',
}

/** Injectable side effects the recovery machine drives. */
export interface RecoveryHooks {
  /** Probe a raw TCP connection to the interface (resolves to reachability). */
  tcpCheck(interfaceId: string): Promise<boolean>;
  /** Probe RPC health (e.g. `system.listMethods`). */
  rpcCheck(interfaceId: string): Promise<boolean>;
  /** Re-initialise the client (deinit+init, resets the breaker). */
  doReconnect(interfaceId: string): Promise<void>;
  /**
   * Re-sync values after a successful reconnect. Resolves whether every value
   * was read; rejects when the interface went away meanwhile.
   */
  reloadData(interfaceId: string): Promise<boolean>;
  /** Whether a live client already exists (runtime path) or not (startup). */
  hasExistingClient(interfaceId: string): boolean;
  /** The interface is up: callback registered, values read. */
  restored?(interfaceId: string): void;
  /** `maxAttempts` attempts failed; the heartbeat goes on trying. */
  gaveUp?(interfaceId: string): void;
  /** A step of an attempt threw; the next attempt follows. */
  attemptFailed?(interfaceId: string, error: unknown): void;
}

/** Opaque timer handle returned by {@link RecoveryOptions.setTimer}. */
export type TimerHandle = ReturnType<typeof setTimeout>;

/** A wait that may be cut short through `signal`. */
export type RecoverySleep = (ms: number, signal: AbortSignal) => Promise<void>;

/** One recovery under way: how it is told that the interface is up, and how it ends. */
interface RunningRecovery {
  readonly up: AbortController;
  readonly outcome: Promise<boolean>;
}

/** Constructor options for {@link ConnectionRecovery}. */
export interface RecoveryOptions {
  readonly eventBus: EventBus;
  /**
   * Injectable delay primitive; tests pass an immediate/recording stub. `signal`
   * is aborted when the wait is no longer needed.
   */
  readonly sleep: RecoverySleep;
  readonly now?: () => number;
  readonly cooldownMs?: number;
  readonly warmupMs?: number;
  readonly tcpCheckTimeoutMs?: number;
  readonly baseRetryMs?: number;
  readonly maxRetryMs?: number;
  readonly maxAttempts?: number;
  readonly heartbeatMs?: number;
  /** Max interfaces registering and reading their values at the same time. */
  readonly maxConcurrent?: number;
  readonly hooks: RecoveryHooks;
  /** Injectable timer scheduler (defaults to `setTimeout`). */
  readonly setTimer?: (cb: () => void, ms: number) => TimerHandle;
  /** Injectable timer canceller (defaults to `clearTimeout`). */
  readonly clearTimer?: (handle: TimerHandle) => void;
}

const DEFAULTS = {
  cooldownMs: 30_000,
  warmupMs: 15_000,
  tcpCheckTimeoutMs: 2_000,
  baseRetryMs: 5_000,
  maxRetryMs: 60_000,
  maxAttempts: 8,
  heartbeatMs: 60_000,
  maxConcurrent: 4,
} as const;

export class ConnectionRecovery {
  private readonly eventBus: EventBus;
  private readonly sleep: RecoverySleep;
  private readonly cooldownMs: number;
  private readonly warmupMs: number;
  private readonly tcpCheckTimeoutMs: number;
  private readonly baseRetryMs: number;
  private readonly maxRetryMs: number;
  private readonly maxAttempts: number;
  private readonly heartbeatMs: number;
  private readonly maxConcurrent: number;
  private readonly hooks: RecoveryHooks;
  private readonly setTimer: (cb: () => void, ms: number) => TimerHandle;
  private readonly clearTimer: (handle: TimerHandle) => void;

  /** Recoveries under way keyed by interface (per-interface dedup). */
  private readonly running = new Map<string, RunningRecovery>();
  /** Bring-ups under way keyed by interface (per-interface dedup). */
  private readonly bringUps = new Map<string, Promise<boolean>>();
  /** Active heartbeat timers keyed by interface. */
  private readonly heartbeats = new Map<string, TimerHandle>();
  /** Set once {@link stop} is called; aborts loops and blocks new work. */
  private stopped = false;

  /** Concurrency semaphore state. */
  private active = 0;
  private readonly waiters: Array<() => void> = [];

  public constructor(options: RecoveryOptions) {
    this.eventBus = options.eventBus;
    this.sleep = options.sleep;
    this.cooldownMs = options.cooldownMs ?? DEFAULTS.cooldownMs;
    this.warmupMs = options.warmupMs ?? DEFAULTS.warmupMs;
    this.tcpCheckTimeoutMs = options.tcpCheckTimeoutMs ?? DEFAULTS.tcpCheckTimeoutMs;
    this.baseRetryMs = options.baseRetryMs ?? DEFAULTS.baseRetryMs;
    this.maxRetryMs = options.maxRetryMs ?? DEFAULTS.maxRetryMs;
    this.maxAttempts = options.maxAttempts ?? DEFAULTS.maxAttempts;
    this.heartbeatMs = options.heartbeatMs ?? DEFAULTS.heartbeatMs;
    this.maxConcurrent = options.maxConcurrent ?? DEFAULTS.maxConcurrent;
    this.hooks = options.hooks;
    this.setTimer = options.setTimer ?? ((cb, ms) => setTimeout(cb, ms));
    this.clearTimer = options.clearTimer ?? ((h) => clearTimeout(h));
  }

  /**
   * Exponential backoff for the given (1-based) consecutive failure count:
   * `min(baseRetryMs * 2^(failures-1), maxRetryMs)`.
   */
  public nextRetryDelay(consecutiveFailures: number): number {
    const exp = Math.max(0, consecutiveFailures - 1);
    return Math.min(this.baseRetryMs * 2 ** exp, this.maxRetryMs);
  }

  /**
   * Whether an interface is being recovered: an attempt is under way or waits
   * for its turn, or the heartbeat will start the next one.
   */
  public isRecovering(interfaceId: string): boolean {
    return this.running.has(interfaceId) || this.heartbeats.has(interfaceId);
  }

  /**
   * Recover an interface. Concurrent calls for the same interface return the
   * same in-flight promise. Resolves true once RECOVERED, false once FAILED
   * (after which a heartbeat loop continues retrying in the background) or
   * stopped. Never rejects: a step that throws is a failed attempt.
   */
  public recover(interfaceId: string): Promise<boolean> {
    const existing = this.running.get(interfaceId);
    if (existing) return existing.outcome;

    this.cancelHeartbeat(interfaceId);
    const up = new AbortController();
    const outcome = this.runRecovery(interfaceId, up.signal).finally(() => {
      this.running.delete(interfaceId);
    });
    this.running.set(interfaceId, { up, outcome });
    return outcome;
  }

  /**
   * Register the callback again and re-read the values, once, now. The ONE way
   * an interface comes (back) up: each recovery attempt ends in it, and a caller
   * that knows the interface answers may ask for it directly. Concurrent calls
   * for the same interface share one run, and a success ends its recovery.
   *
   * Resolves whether every value was read; rejects when the interface is not up.
   */
  public bringUp(interfaceId: string): Promise<boolean> {
    const existing = this.bringUps.get(interfaceId);
    if (existing) return existing;

    const run = this.runBringUp(interfaceId).finally(() => {
      this.bringUps.delete(interfaceId);
    });
    this.bringUps.set(interfaceId, run);
    return run;
  }

  /** Cancel heartbeat timers and waits, and stop scheduling further work. */
  public stop(): void {
    this.stopped = true;
    for (const interfaceId of [...this.heartbeats.keys()]) this.cancelHeartbeat(interfaceId);
    for (const { up } of this.running.values()) up.abort();
    // Release anything blocked on the semaphore so promises settle.
    for (const next of this.waiters.splice(0)) next();
  }

  /** `up` is aborted, ending every wait, once the interface is up or on {@link stop}. */
  private async runRecovery(interfaceId: string, up: AbortSignal): Promise<boolean> {
    for (let failures = 1; !this.stopped; failures++) {
      try {
        await this.attempt(interfaceId, up);
      } catch (error: unknown) {
        this.hooks.attemptFailed?.(interfaceId, error);
      }
      if (this.stopped) return false;
      if (!up.aborted && failures >= this.maxAttempts) {
        await this.emit(interfaceId, RecoveryStage.FAILED);
        // Nothing may come between this look and telling it: a bring-up could.
        if (!up.aborted) {
          this.hooks.gaveUp?.(interfaceId);
          this.scheduleHeartbeat(interfaceId);
          return false;
        }
      }
      if (!up.aborted) await this.pause(this.nextRetryDelay(failures), up);
      if (up.aborted && !this.stopped) {
        await this.emit(interfaceId, RecoveryStage.RECOVERED);
        return true;
      }
    }
    return false;
  }

  /** Run a single recovery attempt; it succeeded when it aborted `up`. */
  private async attempt(interfaceId: string, up: AbortSignal): Promise<void> {
    const runtime = this.hooks.hasExistingClient(interfaceId);

    if (runtime) {
      await this.emit(interfaceId, RecoveryStage.COOLDOWN);
      await this.pause(this.cooldownMs, up);
      if (up.aborted) return;
    }

    await this.emit(interfaceId, RecoveryStage.TCP_CHECKING);
    if (!(await this.hooks.tcpCheck(interfaceId))) return;

    if (runtime) {
      await this.emit(interfaceId, RecoveryStage.RPC_CHECKING);
      if (!(await this.hooks.rpcCheck(interfaceId))) return;

      await this.emit(interfaceId, RecoveryStage.WARMING_UP);
      await this.pause(this.warmupMs, up);
      if (up.aborted) return;

      await this.emit(interfaceId, RecoveryStage.STABILITY_CHECK);
      if (!(await this.hooks.rpcCheck(interfaceId))) return;
    }
    if (up.aborted) return;

    await this.bringUp(interfaceId);
  }

  private async runBringUp(interfaceId: string): Promise<boolean> {
    await this.acquire();
    try {
      this.assertRunning();
      await this.emit(interfaceId, RecoveryStage.RECONNECTING);
      await this.hooks.doReconnect(interfaceId);
      this.assertRunning();

      await this.emit(interfaceId, RecoveryStage.DATA_LOADING);
      const complete = await this.hooks.reloadData(interfaceId);
      this.assertRunning();

      this.cancelHeartbeat(interfaceId);
      this.hooks.restored?.(interfaceId);
      this.running.get(interfaceId)?.up.abort();
      return complete;
    } finally {
      this.release();
    }
  }

  private assertRunning(): void {
    if (this.stopped) throw new NoConnectionError('the connection recovery was stopped');
  }

  /** Wait `ms`, or less when the interface comes up or the recovery is stopped. */
  private async pause(ms: number, up: AbortSignal): Promise<void> {
    if (up.aborted) return;
    let wake = (): void => undefined;
    const woken = new Promise<void>((resolve) => {
      wake = resolve;
    });
    up.addEventListener('abort', wake, { once: true });
    await Promise.race([this.sleep(ms, up), woken]);
    up.removeEventListener('abort', wake);
  }

  /** Schedule (or reschedule) the next round of attempts for an interface. */
  private scheduleHeartbeat(interfaceId: string): void {
    if (this.stopped) return;
    this.cancelHeartbeat(interfaceId);
    const handle = this.setTimer(() => {
      this.heartbeats.delete(interfaceId);
      if (!this.stopped) void this.recover(interfaceId);
    }, this.heartbeatMs);
    this.heartbeats.set(interfaceId, handle);
  }

  private cancelHeartbeat(interfaceId: string): void {
    const handle = this.heartbeats.get(interfaceId);
    if (handle !== undefined) this.clearTimer(handle);
    this.heartbeats.delete(interfaceId);
  }

  private async emit(interfaceId: string, stage: RecoveryStage): Promise<void> {
    await this.eventBus.publish({ type: 'recoveryStageChanged', interfaceId, stage });
  }

  /** Acquire a semaphore slot, waiting if the concurrency cap is reached. */
  private async acquire(): Promise<void> {
    if (this.active < this.maxConcurrent) {
      this.active++;
      return;
    }
    // The releasing run hands its slot over, so `active` stays as it is.
    await new Promise<void>((resolve) => {
      this.waiters.push(resolve);
    });
  }

  /** Release a semaphore slot: to the next waiter if any. */
  private release(): void {
    const next = this.waiters.shift();
    if (next) next();
    else this.active--;
  }
}
