/**
 * What the pill says while a recording starts, so the user knows when to
 * begin speaking.
 *
 * A microphone that was closed (a cold start) takes from a fraction of a
 * second to over a second to deliver its first sound (``micCapture.ts`` logs
 * it as ``first sample at +N ms``), and what is said before it is lost. So
 * a cold start says "Starting…" from the key press, and "Ready to talk" the
 * moment the first sound arrives, for ``READY_CUE_MS``, then "Recording". A
 * warm microphone is recording already (with pre-roll): it says "Ready to
 * talk" at once. "Ready to talk" never shows before the first sound.
 */

/** ``starting``: waiting for the first sound. ``ready``: it has arrived. */
export type StartCueState = 'starting' | 'ready' | null;

/** How long "Ready to talk" stays before the pill goes back to "Recording". */
export const READY_CUE_MS = 1200;

export interface CueTimers {
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  now(): number;
}

const browserTimers: CueTimers = {
  setTimeout: (callback, ms) => window.setTimeout(callback, ms),
  clearTimeout: (handle) => window.clearTimeout(handle as number),
  now: () => performance.now(),
};

export class StartCue {
  private state: StartCueState = null;
  private readyTimer: unknown = null;
  private active = false;
  private requestedAt = 0;

  /**
   * ``onChange`` gets every change of the cue, with the time since the
   * recording was requested (for the dictation log).
   */
  constructor(
    private readonly onChange: (state: StartCueState, sinceRequestMs: number) => void,
    private readonly timers: CueTimers = browserTimers,
    private readonly readyMs: number = READY_CUE_MS,
  ) {}

  /**
   * A recording was requested. ``warm``: the microphone is expected to be
   * open already, so sound follows at once and "Starting…" is not shown.
   */
  begin(warm: boolean): void {
    this.reset();
    this.active = true;
    this.requestedAt = this.timers.now();
    if (!warm) this.set('starting');
  }

  /** The first sound arrived (at once for a warm microphone). */
  flowing(): void {
    if (!this.active) return;
    this.active = false;
    this.set('ready');
    this.readyTimer = this.timers.setTimeout(() => {
      this.readyTimer = null;
      this.set(null);
    }, this.readyMs);
  }

  /** The recording ended or was given up: clear the cue and its timer. */
  reset(): void {
    if (this.readyTimer !== null) this.timers.clearTimeout(this.readyTimer);
    this.readyTimer = null;
    this.active = false;
    this.set(null);
  }

  private set(state: StartCueState): void {
    if (state === this.state) return;
    this.state = state;
    this.onChange(state, Math.round(this.timers.now() - this.requestedAt));
  }
}
