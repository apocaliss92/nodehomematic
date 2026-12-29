import { describe, it, expect } from 'vitest';
import { PingPongTracker } from '../../../../src/central/connection/ping-pong.js';

describe('central/connection/PingPongTracker', () => {
  it('sending N pings then receiving their pongs reconciles to pendingCount 0', () => {
    const t = new PingPongTracker();
    for (let i = 0; i < 5; i++) t.handleSendPing(`tok-${i}`);
    expect(t.pendingCount).toBe(5);
    for (let i = 0; i < 5; i++) t.handleReceivedPong(`tok-${i}`);
    expect(t.pendingCount).toBe(0);
    expect(t.unknownCount).toBe(0);
    expect(t.isMismatch()).toBe(false);
  });

  it('pending exceeding the mismatch threshold flips isMismatch true', () => {
    const t = new PingPongTracker({ mismatchThreshold: 3 });
    for (let i = 0; i < 3; i++) t.handleSendPing(`p-${i}`);
    expect(t.isMismatch()).toBe(false);
    t.handleSendPing('p-3');
    expect(t.pendingCount).toBe(4);
    expect(t.isMismatch()).toBe(true);
  });

  it('unknown pongs exceeding threshold also flip isMismatch true', () => {
    const t = new PingPongTracker({ mismatchThreshold: 2 });
    t.handleReceivedPong('u1');
    t.handleReceivedPong('u2');
    expect(t.isMismatch()).toBe(false);
    t.handleReceivedPong('u3');
    expect(t.unknownCount).toBe(3);
    expect(t.isMismatch()).toBe(true);
  });

  it('an unknown pong is reconciled when a matching ping arrives later', () => {
    const t = new PingPongTracker();
    t.handleReceivedPong('late');
    expect(t.unknownCount).toBe(1);
    t.handleSendPing('late');
    // The later ping cancels the queued unknown pong rather than re-queuing.
    expect(t.unknownCount).toBe(0);
    expect(t.pendingCount).toBe(0);
  });

  it('prune drops pending and unknown entries older than ttl by injected clock', () => {
    let now = 1000;
    const t = new PingPongTracker({ ttlMs: 5000, now: () => now });
    t.handleSendPing('old-ping');
    t.handleReceivedPong('old-unknown');
    now = 1000 + 5001;
    t.handleSendPing('fresh-ping');
    t.prune();
    expect(t.pendingCount).toBe(1);
    expect(t.unknownCount).toBe(0);
  });

  it('getters prune lazily so stale entries are not counted', () => {
    let now = 0;
    const t = new PingPongTracker({ ttlMs: 100, now: () => now });
    t.handleSendPing('a');
    t.handleReceivedPong('b');
    now = 200;
    expect(t.pendingCount).toBe(0);
    expect(t.unknownCount).toBe(0);
  });

  it('enforces maxSize by dropping the oldest entries', () => {
    let now = 0;
    const t = new PingPongTracker({ maxSize: 3, now: () => now });
    for (let i = 0; i < 5; i++) {
      now = i;
      t.handleSendPing(`k-${i}`);
    }
    expect(t.pendingCount).toBe(3);
  });

  it('reset clears all state', () => {
    const t = new PingPongTracker();
    t.handleSendPing('a');
    t.handleReceivedPong('b');
    t.reset();
    expect(t.pendingCount).toBe(0);
    expect(t.unknownCount).toBe(0);
  });
});

describe('central/connection/PingPongTracker unheard checks', () => {
  /** One check the CCU answers, whose PONG never comes. */
  const unanswered = (t: PingPongTracker, times: number): void => {
    for (let i = 0; i < times; i++) {
      t.beginCheck();
      t.handleSendPing(`lost-${i}`);
      t.handleCheckAnswered();
    }
  };

  it('counts only once a PONG was seen, and starts anew with a registration', () => {
    const t = new PingPongTracker();
    unanswered(t, 5);
    expect(t.isUnheard()).toBe(false);
    t.handleEvent();
    t.handleReceivedPong('lost-0');
    unanswered(t, 2);
    expect(t.isUnheard()).toBe(false);
    unanswered(t, 1);
    expect(t.isUnheard()).toBe(true);
    t.reset();
    unanswered(t, 5);
    expect(t.isUnheard()).toBe(false);
  });

  it('does not count a check whose PONG came before the ping was answered', () => {
    const t = new PingPongTracker();
    for (let i = 0; i < 5; i++) {
      t.beginCheck();
      t.handleSendPing(`p-${i}`);
      t.handleEvent();
      t.handleReceivedPong(`p-${i}`);
      t.handleCheckAnswered();
    }
    unanswered(t, 2);
    expect(t.isUnheard()).toBe(false);
  });

  it('is silent after more checks without any event than PONGs may be missing', () => {
    const t = new PingPongTracker({ mismatchThreshold: 4 });
    unanswered(t, 4);
    expect(t.isSilent()).toBe(false);
    unanswered(t, 1);
    expect(t.isSilent()).toBe(true);
    t.handleEvent();
    expect(t.isSilent()).toBe(false);
    unanswered(t, 5);
    t.reset();
    expect(t.isSilent()).toBe(false);
  });
});
