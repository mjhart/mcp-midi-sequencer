export const CLOCKS_PER_BEAT = 24; // MIDI clock's fixed rate
const MAX_LAG_MS = 250;

/** Ticks steadily at the song's tempo, measured against absolute time so it never drifts. */
export class Clock {
  private next = 0;
  private timer: NodeJS.Timeout | null = null;

  constructor(private readonly bpm: () => number, private readonly onTick: () => void) {}

  start(): void {
    this.next = performance.now();
    this.run();
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private run(): void {
    // After the computer sleeps, carry on from now rather than rushing to catch up.
    if (performance.now() - this.next > MAX_LAG_MS) this.next = performance.now();
    while (performance.now() >= this.next) {
      this.onTick();
      this.next += 60_000 / (this.bpm() * CLOCKS_PER_BEAT);
    }
    this.timer = setTimeout(() => this.run(), Math.max(0, this.next - performance.now()));
  }
}
