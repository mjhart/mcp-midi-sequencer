import { TICKS_PER_BEAT, TargetType, Timeline, applySwing, removeSwing } from './timeline.js';
import { SongView } from './songView.js';

// MIDI clock runs at 24 pulses per quarter note; the sequencer uses 96 ticks.
const CLOCKS_PER_BEAT = 24;
const TICKS_PER_CLOCK = TICKS_PER_BEAT / CLOCKS_PER_BEAT;
const CLOCK_TIMEOUT_MS = 1000;
const TICKS_PER_UPDATE = TICKS_PER_BEAT / 4;

const CLOCK = 0xf8;
const START = 0xfa;
const CONTINUE = 0xfb;
const STOP = 0xfc;
const SONG_POSITION = 0xf2;
const NOTE_ON = 0x90;
const NOTE_OFF = 0x80;

export interface PlayRequest {
  targetType: TargetType;
  targetId: string;
  timeline: Timeline;
  loop: boolean;
  ticksPerBar: number;
  view?: SongView;
}

export interface PlaybackStatus {
  status: 'stopped' | 'waiting_for_clock' | 'waiting_for_transport' | 'waiting_for_next_bar' | 'playing' | 'finished';
  targetType?: TargetType;
  targetId?: string;
  loop?: boolean;
  channels: { instrument: string; channel: number; muted: boolean }[];
  clock: { receiving: boolean; transportRunning: boolean; bpm: number | null; positionInBeats: number };
}

/** What the jam-along page needs to follow along. */
export interface JamPosition {
  status: PlaybackStatus['status'];
  running: boolean;
  bpm: number | null;
  tick: number | null; // position in the current song, or null before it starts
}

interface Playing extends PlayRequest {
  anchor: number; // song position, in ticks, where the timeline starts
  cursor: number; // written position, relative to the anchor, already played up to
}

interface ActiveNote {
  channel: number;
  pitch: number;
  end: number; // written position relative to the anchor
}

/**
 * Plays a timeline in step with incoming MIDI clock. The clock source owns the
 * transport: notes only sound while it is running, at its tempo and position.
 */
export class ClockedPlayer {
  private running = false;
  private position = 0; // song position of the next clock, in ticks
  private clockTimes: number[] = [];
  private lastMessageTime = -Infinity;
  private current: Playing | null = null;
  private next: Playing | null = null;
  private active: ActiveNote[] = [];
  private pending: { timer: NodeJS.Timeout; message: number[] }[] = [];
  private channels = new Map<string, number>();
  private muted = new Set<string>();

  /** Called with 'song' when what is playing changes, and 'position' as it moves. */
  onUpdate: (kind: 'song' | 'position') => void = () => {};

  constructor(
    private readonly send: (message: number[]) => void,
    private readonly swingAmount: () => number = () => 0,
    private readonly now: () => number = () => performance.now()
  ) {}

  /** Plays from the next bar if the transport is running, otherwise when it starts. */
  play(request: PlayRequest): PlaybackStatus {
    this.assignChannels(request.timeline);
    if (this.running) {
      const bar = request.ticksPerBar;
      const nextBar = Math.ceil(this.position / bar) * bar;
      const anchor = Math.ceil(nextBar / TICKS_PER_CLOCK) * TICKS_PER_CLOCK;
      this.next = { ...request, anchor, cursor: 0 };
    } else {
      this.current = { ...request, anchor: 0, cursor: 0 };
      this.next = null;
      this.seek(this.position);
    }
    this.onUpdate('song');
    return this.getStatus();
  }

  /** Silences one instrument, so someone can play that part themselves. */
  setMuted(instrument: string, muted: boolean): void {
    const key = instrumentKey(instrument);
    if (muted) {
      this.muted.add(key);
      const channel = this.channels.get(key);
      if (channel !== undefined) this.releaseNotes(channel);
    } else {
      this.muted.delete(key);
    }
    this.onUpdate('song');
  }

  getSongs(): { current: SongView | null; next: SongView | null } {
    return { current: this.current?.view ?? null, next: this.next?.view ?? null };
  }

  /** What is sounding: the notes, their song, and which instruments are muted. */
  getCurrent(): { timeline: Timeline; view: SongView; muted: string[]; swing: number } | null {
    if (!this.current?.view) return null;
    return { timeline: this.current.timeline, view: this.current.view, muted: [...this.muted], swing: this.swingAmount() };
  }

  getJamPosition(): JamPosition {
    const { status, clock } = this.getStatus();
    let tick: number | null = null;
    if (this.current && this.position >= this.current.anchor) {
      const { length } = this.current.timeline;
      const played = this.position - this.current.anchor;
      tick = this.current.loop ? played % length : Math.min(played, length);
    }
    return { status, running: this.running, bpm: clock.bpm, tick };
  }

  /** Stops playback. The clock source's own transport is not affected. */
  stop(): PlaybackStatus {
    this.current = null;
    this.next = null;
    this.releaseNotes();
    this.onUpdate('song');
    return this.getStatus();
  }

  /** Handles a message from the clock source. */
  receive(message: number[]): void {
    this.lastMessageTime = this.now();
    switch (message[0]) {
      case CLOCK:
        this.onClock();
        break;
      case START:
        this.running = true;
        this.seek(0);
        break;
      case CONTINUE:
        this.running = true;
        this.seek(this.position);
        break;
      case STOP:
        this.running = false;
        this.releaseNotes();
        this.onUpdate('position');
        break;
      case SONG_POSITION:
        // Counted in sixteenth notes, as two 7-bit values.
        this.seek(((message[2] << 7) | message[1]) * (TICKS_PER_BEAT / 4));
        break;
    }
  }

  /** Silences notes if the clock disappears without a stop message. */
  checkClock(): void {
    // Any message counts: a start arrives just before the first clock that follows it.
    if (this.running && this.now() - this.lastMessageTime >= CLOCK_TIMEOUT_MS) {
      this.running = false;
      this.releaseNotes();
      this.onUpdate('position');
    }
  }

  getStatus(): PlaybackStatus {
    const target = this.next ?? this.current;
    const receiving = this.isReceivingClock();
    const interval = this.clockInterval();
    let status: PlaybackStatus['status'];
    if (!target) status = 'stopped';
    else if (!receiving) status = 'waiting_for_clock';
    else if (!this.running) status = 'waiting_for_transport';
    else if (this.next) status = 'waiting_for_next_bar';
    else if (!target.loop && target.cursor >= target.timeline.length) status = 'finished';
    else status = 'playing';
    return {
      status,
      ...(target && { targetType: target.targetType, targetId: target.targetId, loop: target.loop }),
      channels: Array.from(this.channels, ([instrument, channel]) => ({
        instrument,
        channel: channel + 1,
        muted: this.muted.has(instrument)
      })),
      clock: {
        receiving,
        transportRunning: this.running,
        bpm: receiving && interval ? Math.round((60_000 / (interval * CLOCKS_PER_BEAT)) * 10) / 10 : null,
        positionInBeats: this.position / TICKS_PER_BEAT
      }
    };
  }

  private onClock(): void {
    const time = this.now();
    const last = this.clockTimes.at(-1);
    if (last !== undefined && time - last > CLOCK_TIMEOUT_MS) this.clockTimes = [];
    this.clockTimes.push(time);
    if (this.clockTimes.length > CLOCKS_PER_BEAT + 1) this.clockTimes.shift();
    if (!this.running) return;

    this.flushPending();
    if (this.next && this.position >= this.next.anchor) {
      this.releaseNotes();
      this.current = this.next;
      this.next = null;
      this.onUpdate('song');
    }
    const from = this.position;
    if (from % TICKS_PER_UPDATE === 0) this.onUpdate('position');
    this.position += TICKS_PER_CLOCK;
    if (this.current && from >= this.current.anchor) this.playWindow(this.current, from - this.current.anchor);
  }

  /** Plays everything between this clock and the next, spacing notes out in between. */
  private playWindow(playing: Playing, from: number): void {
    const swing = this.swingAmount();
    const windowEnd = removeSwing(from + TICKS_PER_CLOCK, swing);
    const events: { at: number; message: number[] }[] = [];

    const release = (note: ActiveNote, at: number) =>
      events.push({ at, message: [NOTE_OFF | note.channel, note.pitch, 0] });

    for (const { note, start } of notesBetween(playing, playing.cursor, windowEnd)) {
      const key = instrumentKey(note.instrument);
      if (this.muted.has(key)) continue;
      const channel = this.channels.get(key)!;
      // A repeated pitch cuts off the one already sounding.
      this.active = this.active.filter((other) => {
        if (other.channel !== channel || other.pitch !== note.pitch) return true;
        release(other, Math.min(other.end, start));
        return false;
      });
      events.push({ at: start, message: [NOTE_ON | channel, note.pitch, note.velocity] });
      this.active.push({ channel, pitch: note.pitch, end: start + (note.end - note.start) });
    }
    this.active = this.active.filter((note) => {
      if (note.end >= windowEnd) return true;
      release(note, note.end);
      return false;
    });
    playing.cursor = Math.max(playing.cursor, windowEnd);

    // At the same moment, note-offs go before note-ons.
    const isOn = (message: number[]) => ((message[0] & 0xf0) === NOTE_ON ? 1 : 0);
    events.sort((a, b) => a.at - b.at || isOn(a.message) - isOn(b.message));

    const msPerTick = (this.clockInterval() ?? 0) / TICKS_PER_CLOCK;
    for (const { at, message } of events) {
      const delay = (applySwing(at, swing) - from) * msPerTick;
      if (delay < 1 && this.pending.length === 0) this.send(message);
      else this.sendLater(message, delay);
    }
  }

  private sendLater(message: number[], delay: number): void {
    const entry = {
      message,
      timer: setTimeout(() => {
        // Send anything queued earlier too, so order always holds.
        const index = this.pending.indexOf(entry);
        for (const due of this.pending.splice(0, index + 1)) {
          clearTimeout(due.timer);
          this.send(due.message);
        }
      }, delay)
    };
    this.pending.push(entry);
  }

  private flushPending(): void {
    for (const { timer, message } of this.pending.splice(0)) {
      clearTimeout(timer);
      this.send(message);
    }
  }

  private seek(position: number): void {
    this.releaseNotes();
    this.position = position;
    if (this.next) {
      this.current = this.next;
      this.next = null;
    }
    if (this.current) {
      // Moving back before the launch point plays the target from the top of the song.
      if (position < this.current.anchor) this.current.anchor = 0;
      this.current.cursor = removeSwing(position - this.current.anchor, this.swingAmount());
    }
    this.onUpdate('song');
  }

  /** Ends every note, or only those on one channel. */
  private releaseNotes(channel?: number): void {
    const included = (c: number) => channel === undefined || c === channel;
    // Notes waiting to start are dropped; notes waiting to end are ended now.
    this.pending = this.pending.filter(({ timer, message }) => {
      if (!included(message[0] & 0x0f)) return true;
      clearTimeout(timer);
      if ((message[0] & 0xf0) === NOTE_OFF) this.send(message);
      return false;
    });
    this.active = this.active.filter((note) => {
      if (!included(note.channel)) return true;
      this.send([NOTE_OFF | note.channel, note.pitch, 0]);
      return false;
    });
  }

  private assignChannels(timeline: Timeline): void {
    const added = new Set(timeline.notes.map((n) => instrumentKey(n.instrument)).filter((i) => !this.channels.has(i)));
    if (this.channels.size + added.size > 16) {
      throw new Error('MIDI has 16 channels, so at most 16 different instruments can be played');
    }
    for (const instrument of added) this.channels.set(instrument, this.channels.size);
  }

  private isReceivingClock(): boolean {
    const last = this.clockTimes.at(-1);
    return last !== undefined && this.now() - last < CLOCK_TIMEOUT_MS;
  }

  /** Average milliseconds between clocks over the last beat. */
  private clockInterval(): number | null {
    const times = this.clockTimes;
    return times.length < 2 ? null : (times[times.length - 1] - times[0]) / (times.length - 1);
  }
}

const instrumentKey = (instrument: string) => instrument.trim().toLowerCase();

function* notesBetween({ timeline, loop }: PlayRequest, from: number, to: number) {
  const { notes, length } = timeline;
  for (let cycle = Math.floor(from / length); cycle * length < to; cycle++) {
    if (!loop && cycle > 0) return;
    const offset = cycle * length;
    // Binary search for the first note at or after `from`.
    let low = 0;
    let high = notes.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (offset + notes[middle].start < from) low = middle + 1;
      else high = middle;
    }
    for (let i = low; i < notes.length && offset + notes[i].start < to; i++) {
      yield { note: notes[i], start: offset + notes[i].start };
    }
  }
}
