import { CLOCKS_PER_BEAT } from './Clock.js';
import { TICKS_PER_BEAT } from './timeline.js';

const TICKS_PER_CLOCK = TICKS_PER_BEAT / CLOCKS_PER_BEAT;
const TIMEOUT_MS = 1000;
const STEADY_CLOCKS = 4 * CLOCKS_PER_BEAT; // how much to average over for a tempo worth keeping

/** Follows the MIDI clock and transport that a DAW sends. */
export class DawClock {
  running = false;
  position = 0; // song position of the next clock, in ticks
  private times: number[] = [];
  private lastMessage = -Infinity;

  onStart: () => void = () => {}; // also when it jumps while playing
  onStop: () => void = () => {};
  onClock: () => void = () => {}; // only while playing, before the position moves on

  constructor(private readonly now: () => number = () => performance.now()) {}

  receive(message: number[]): void {
    this.lastMessage = this.now();
    switch (message[0]) {
      case 0xf8: // clock
        this.onTime();
        break;
      case 0xfa: // start
        this.begin(0);
        break;
      case 0xfb: // continue
        this.begin(this.position);
        break;
      case 0xfc: // stop
        this.end();
        break;
      case 0xf2: // song position, in sixteenth notes as two 7-bit values
        this.position = ((message[2] << 7) | message[1]) * (TICKS_PER_BEAT / 4);
        if (this.running) this.onStart();
        break;
    }
  }

  /** Notices if the DAW goes away without saying it stopped. Any message counts, as a start comes just before its first clock. */
  check(): void {
    if (this.running && this.now() - this.lastMessage >= TIMEOUT_MS) this.end();
  }

  /** The tempo over the last beat, or null before there is one. */
  bpm(): number | null {
    const bpm = this.average(CLOCKS_PER_BEAT);
    return bpm && Math.round(bpm * 10) / 10;
  }

  /** The tempo over several beats, as the DAW most likely shows it. */
  steadyBpm(): number | null {
    const bpm = this.average(STEADY_CLOCKS);
    if (!bpm) return null;
    const whole = Math.round(bpm);
    return Math.abs(bpm - whole) < 0.15 ? whole : Math.round(bpm * 10) / 10;
  }

  private average(clocks: number): number | null {
    const times = this.times.slice(-clocks - 1);
    if (times.length < CLOCKS_PER_BEAT / 4) return null;
    return (60_000 * (times.length - 1)) / ((times[times.length - 1] - times[0]) * CLOCKS_PER_BEAT);
  }

  private onTime(): void {
    const time = this.now();
    if (time - (this.times.at(-1) ?? time) > TIMEOUT_MS) this.times = [];
    this.times.push(time);
    if (this.times.length > STEADY_CLOCKS + 1) this.times.shift();
    if (!this.running) return;
    this.onClock();
    this.position += TICKS_PER_CLOCK;
  }

  private begin(position: number): void {
    this.running = true;
    this.position = position;
    this.onStart();
  }

  private end(): void {
    if (!this.running) return;
    this.running = false;
    this.onStop();
    this.times = [];
  }
}
