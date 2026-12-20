import { TICKS_PER_BEAT, TargetType, Timeline, applySwing, removeSwing } from './timeline.js';
import { CLOCKS_PER_BEAT } from './Clock.js';
import { DawClock } from './DawClock.js';
import { SongView } from './songView.js';

const TICKS_PER_CLOCK = TICKS_PER_BEAT / CLOCKS_PER_BEAT;
const TICKS_PER_UPDATE = TICKS_PER_BEAT / 4;

const MIDI_CHANNELS = 16;
const CLOCK = 0xf8;
const START = 0xfa;
const STOP = 0xfc;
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

/** Who keeps time: the sequencer, sending its clock to the DAW, or the DAW, sending its clock here. */
export type ClockSource = 'sequencer' | 'daw';

export interface PlaybackStatus {
  status: 'stopped' | 'ready' | 'waiting_for_daw' | 'waiting_for_next_bar' | 'playing';
  targetType?: TargetType;
  targetId?: string;
  loop?: boolean;
  channels: { instrument: string; channel: number; muted: boolean }[];
  bpm: number;
  positionInBeats: number;
  clock: ClockSource;
  dawRunning: boolean; // as far as the DAW's clock shows
}

/** What the jam-along page needs to follow along. */
export interface JamPosition {
  status: PlaybackStatus['status'];
  running: boolean;
  bpm: number;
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
 * Plays a timeline, either leading or following the DAW. To lead, it sends MIDI
 * clock all the time, so the DAW knows the tempo, and start and stop messages
 * around the music. To follow, it sends only notes, and the DAW's transport
 * decides when they sound.
 */
export class ClockedPlayer {
  private running = false;
  private source: ClockSource = 'sequencer';
  private alone = false; // playing on its own clock although it follows the DAW, which isn't playing
  private position = 0; // song position of the next clock, in ticks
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
    private readonly bpm: () => number,
    private readonly swingAmount: () => number = () => 0,
    private readonly daw: DawClock = new DawClock()
  ) {
    daw.onClock = () => this.withDaw() && this.advance();
    daw.onStart = () => this.source === 'daw' && !this.alone && this.joinDaw();
    daw.onStop = () => this.source === 'daw' && !this.alone && this.stop();
  }

  /** Changes who keeps time. Stops first, as the two clocks don't line up. */
  setClock(source: ClockSource): void {
    if (source === this.source) return;
    this.stop();
    this.source = source;
    this.position = 0;
    this.onUpdate('song');
  }

  /** Takes over at the next bar if something is playing. Otherwise gets ready, for start() to play. */
  cue(request: PlayRequest): PlaybackStatus {
    this.assignChannels(request.timeline.notes.map((n) => n.instrument));
    if (this.running) {
      this.startAtNextBar(request);
    } else {
      this.current = { ...request, anchor: 0, cursor: 0 };
      this.next = null;
      this.rewind();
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

  /** How the written notes are altered as they are sent. */
  getFeel(): { muted: string[]; swing: number } {
    return { muted: [...this.muted], swing: this.swingAmount() };
  }

  /** The instruments in channel order, so Ableton's tracks still match after a restart. A free channel is ''. */
  getInstruments(): string[] {
    const names: string[] = [];
    for (const [name, channel] of this.channels) names[channel] = name;
    return Array.from(names, (name) => name ?? '');
  }

  restore(instruments: string[], muted: string[]): void {
    instruments.slice(0, MIDI_CHANNELS).forEach((name, channel) => {
      if (name) this.channels.set(instrumentKey(name), channel);
    });
    for (const name of muted) this.muted.add(instrumentKey(name));
  }

  /** An instrument's MIDI channel, from 1 to 16, if it has one. */
  getChannel(instrument: string): number | null {
    const channel = this.channels.get(instrumentKey(instrument));
    return channel === undefined ? null : channel + 1;
  }

  /** Gives an instrument the first free channel, unless it already has one. */
  reserveChannel(instrument: string): void {
    this.assignChannels([instrument]);
    this.onUpdate('song');
  }

  /** Moves an instrument to the MIDI channel, from 1 to 16, that the user's DAW has it on. */
  setChannel(instrument: string, channel: number): void {
    const key = instrumentKey(instrument);
    const holder = [...this.channels].find(([name, c]) => c === channel - 1 && name !== key)?.[0];
    if (holder) {
      throw new Error(`MIDI channel ${channel} already belongs to "${holder}". If that is the same instrument, use the name "${holder}" for its loops. Otherwise move "${holder}" to another channel first`);
    }
    const old = this.channels.get(key);
    if (old === channel - 1) return;
    if (old !== undefined) this.releaseNotes(old);
    this.channels.set(key, channel - 1);
    this.onUpdate('song');
  }

  /** Frees an instrument's channel, unless what is playing or ready needs it. */
  releaseChannel(instrument: string): void {
    const key = instrumentKey(instrument);
    const needed = [this.current, this.next].some((p) => p?.timeline.notes.some((n) => instrumentKey(n.instrument) === key));
    if (needed) return;
    this.channels.delete(key);
    this.onUpdate('song');
  }

  getJamPosition(): JamPosition {
    const { status, bpm } = this.getStatus();
    let tick: number | null = null;
    if (!this.running) tick = this.current ? 0 : null;
    else if (this.current && this.position >= this.current.anchor) {
      const { length } = this.current.timeline;
      const played = this.position - this.current.anchor;
      tick = this.current.loop ? played % length : Math.min(played, length);
    }
    return { status, running: this.running, bpm, tick };
  }

  /**
   * Plays what is ready from the top. The next clock is its first beat. Following the DAW, it
   * starts at the DAW's next bar, or if the DAW isn't playing, when it does.
   */
  start(): PlaybackStatus {
    if (!this.current || this.running) return this.getStatus();
    if (this.source === 'daw') {
      if (!this.daw.running) return this.getStatus();
      this.position = this.daw.position;
      this.startAtNextBar(this.current);
      this.current = null;
    } else {
      this.rewind();
    }
    this.running = true;
    this.lead([START]);
    this.onUpdate('song');
    return this.getStatus();
  }

  /** Starts for a recording, which needn't wait for anyone to press play in the DAW. */
  startRecording(): PlaybackStatus {
    if (this.source === 'sequencer' || this.daw.running) return this.start();
    this.rewind();
    this.alone = true;
    this.running = true;
    this.onUpdate('song');
    return this.getStatus();
  }

  /** Stops, leaving the song ready to play again from the top. */
  stop(): PlaybackStatus {
    const wasRunning = this.running;
    this.running = false;
    this.rewind();
    if (wasRunning) this.lead([STOP]);
    this.alone = false;
    this.onUpdate('song');
    return this.getStatus();
  }

  /** What would play next, to put back later. */
  getReady(): PlayRequest | null {
    return this.next ?? this.current;
  }

  /** Stops and forgets the song. */
  clear(): void {
    this.current = null;
    this.next = null;
    this.stop();
  }

  getStatus(): PlaybackStatus {
    const target = this.next ?? this.current;
    let status: PlaybackStatus['status'];
    if (!target) status = 'stopped';
    else if (!this.running) status = this.source === 'daw' && !this.daw.running ? 'waiting_for_daw' : 'ready';
    else if (this.next) status = 'waiting_for_next_bar';
    else status = 'playing';
    return {
      status,
      ...(target && { targetType: target.targetType, targetId: target.targetId, loop: target.loop }),
      channels: Array.from(this.channels, ([instrument, channel]) => ({
        instrument,
        channel: channel + 1,
        muted: this.muted.has(instrument)
      })).sort((a, b) => a.channel - b.channel),
      bpm: this.tempo(),
      positionInBeats: this.position / TICKS_PER_BEAT,
      clock: this.source,
      dawRunning: this.daw.running
    };
  }

  /** One beat of the sequencer's own MIDI clock. Called steadily, whether or not anything is playing. */
  tick(): void {
    this.lead([CLOCK]);
    if (this.source === 'sequencer' || this.alone) this.advance();
  }

  private withDaw(): boolean {
    return this.source === 'daw' && !this.alone && this.daw.running;
  }

  private tempo(): number {
    return (this.withDaw() && this.daw.bpm()) || this.bpm();
  }

  /** Sends a message that only whoever leads should send. */
  private lead(message: number[]): void {
    if (this.source === 'sequencer') this.send(message);
  }

  /** The DAW started, or jumped. Plays the same place in the song. */
  private joinDaw(): void {
    this.rewind();
    this.position = this.daw.position;
    if (this.current) {
      this.current.cursor = removeSwing(this.position, this.swingAmount());
      this.running = true;
    }
    this.onUpdate('song');
  }

  private startAtNextBar(request: PlayRequest): void {
    const bar = request.ticksPerBar;
    const nextBar = Math.ceil(this.position / bar) * bar;
    const anchor = Math.ceil(nextBar / TICKS_PER_CLOCK) * TICKS_PER_CLOCK;
    this.next = { ...request, anchor, cursor: 0 };
  }

  /** Moves on by one clock, whoever's it is. */
  private advance(): void {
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
    if (this.current && !this.current.loop && !this.next && from - this.current.anchor >= this.current.timeline.length) {
      this.stop(); // played to the end
      return;
    }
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

    const msPerTick = 60_000 / (this.tempo() * TICKS_PER_BEAT);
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

  private rewind(): void {
    this.releaseNotes();
    this.position = 0;
    this.current = this.next ?? this.current;
    this.next = null;
    if (this.current) {
      this.current.anchor = 0;
      this.current.cursor = 0;
    }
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

  private assignChannels(instruments: string[]): void {
    const added = new Set(instruments.map(instrumentKey).filter((i) => !this.channels.has(i)));
    if (this.channels.size + added.size > MIDI_CHANNELS) {
      const taken = [...this.channels.keys()].join(', ');
      throw new Error(`MIDI has 16 channels, so at most 16 different instruments can be used. Reuse one of these names, or delete the loops of one that is not needed: ${taken}`);
    }
    const used = new Set(this.channels.values());
    for (const instrument of added) {
      let channel = 0;
      while (used.has(channel)) channel++;
      used.add(channel);
      this.channels.set(instrument, channel);
    }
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
