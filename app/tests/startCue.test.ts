// Run with `bun test app/tests` (Bun's built-in runner; the app has no JS
// test runner of its own).
import { describe, expect, test } from 'bun:test';
import {
  type CueTimers,
  READY_CUE_MS,
  StartCue,
  type StartCueState,
} from '../src/lib/hooks/startCue';

/** A clock the test moves by hand; timers fire as it passes their time. */
class FakeClock implements CueTimers {
  private time = 0;
  private nextId = 1;
  private pending = new Map<number, { at: number; callback: () => void }>();

  now(): number {
    return this.time;
  }

  setTimeout(callback: () => void, ms: number): unknown {
    const id = this.nextId++;
    this.pending.set(id, { at: this.time + ms, callback });
    return id;
  }

  clearTimeout(handle: unknown): void {
    this.pending.delete(handle as number);
  }

  get pendingCount(): number {
    return this.pending.size;
  }

  advance(ms: number): void {
    const target = this.time + ms;
    for (;;) {
      let nextId: number | null = null;
      let nextAt = Number.POSITIVE_INFINITY;
      for (const [id, timer] of this.pending) {
        if (timer.at <= target && timer.at < nextAt) {
          nextId = id;
          nextAt = timer.at;
        }
      }
      if (nextId === null) break;
      const timer = this.pending.get(nextId);
      this.pending.delete(nextId);
      this.time = nextAt;
      timer?.callback();
    }
    this.time = target;
  }
}

function setup() {
  const clock = new FakeClock();
  const changes: Array<[StartCueState, number]> = [];
  const cue = new StartCue((state, since) => changes.push([state, since]), clock);
  return { clock, changes, cue };
}

describe('StartCue', () => {
  test('a cold start says "starting" at once, "ready" on the first sound, then nothing', () => {
    const { clock, changes, cue } = setup();
    cue.begin(false);
    expect(changes).toEqual([['starting', 0]]);
    clock.advance(350);
    expect(changes.length).toBe(1);
    cue.flowing();
    expect(changes[1]).toEqual(['ready', 350]);
    clock.advance(READY_CUE_MS - 1);
    expect(changes.length).toBe(2);
    clock.advance(1);
    expect(changes[2]).toEqual([null, 350 + READY_CUE_MS]);
    expect(clock.pendingCount).toBe(0);
  });

  test('a very quick cold start still says "ready"', () => {
    const { clock, changes, cue } = setup();
    cue.begin(false);
    clock.advance(20);
    cue.flowing();
    expect(changes.map(([state]) => state)).toEqual(['starting', 'ready']);
  });

  test('"ready" never shows before the first sound', () => {
    const { clock, changes, cue } = setup();
    cue.begin(false);
    clock.advance(10_000);
    expect(changes.map(([state]) => state)).toEqual(['starting']);
  });

  test('a warm microphone skips "starting" and says "ready" at once', () => {
    const { clock, changes, cue } = setup();
    cue.begin(true);
    expect(changes).toEqual([]);
    cue.flowing();
    expect(changes).toEqual([['ready', 0]]);
    clock.advance(READY_CUE_MS);
    expect(changes.map(([state]) => state)).toEqual(['ready', null]);
  });

  test('a second flowing call changes nothing', () => {
    const { clock, changes, cue } = setup();
    cue.begin(false);
    clock.advance(100);
    cue.flowing();
    cue.flowing();
    clock.advance(READY_CUE_MS);
    cue.flowing();
    expect(changes.map(([state]) => state)).toEqual(['starting', 'ready', null]);
  });

  test('reset while starting clears the cue; a late first sound shows nothing', () => {
    const { clock, changes, cue } = setup();
    cue.begin(false);
    clock.advance(200);
    cue.reset();
    cue.flowing();
    expect(changes.map(([state]) => state)).toEqual(['starting', null]);
    expect(clock.pendingCount).toBe(0);
  });

  test('a new begin during "ready" drops the old cue and starts over', () => {
    const { clock, changes, cue } = setup();
    cue.begin(false);
    clock.advance(300);
    cue.flowing();
    clock.advance(100);
    cue.begin(false);
    expect(changes.map(([state]) => state)).toEqual(['starting', 'ready', null, 'starting']);
    expect(changes[3]?.[1]).toBe(0);
    expect(clock.pendingCount).toBe(0);
  });

  test('flowing without a begin does nothing', () => {
    const { clock, changes, cue } = setup();
    cue.flowing();
    clock.advance(5000);
    expect(changes).toEqual([]);
  });
});
