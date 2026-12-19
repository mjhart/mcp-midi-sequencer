import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { setTimeout as pause } from 'node:timers/promises';
import { ClockedPlayer, PlayRequest } from '../services/ClockedPlayer.js';
import { SongView } from '../services/songView.js';
import { TICKS_PER_BEAT, Timeline, applySwing } from '../services/timeline.js';
import type { Analysis, HeardBar, PartSound, Recording, SentNote } from './analyze.js';

const APP = fileURLToPath(new URL('../../native/build/MCP Sequencer capture.app', import.meta.url));
const ABLETON = 'com.ableton.live';
const MAX_SECONDS = 45; // MCP clients commonly give up on a tool after a minute
const LEAD_SECONDS = 2; // for the capture app to open before the music starts
const TAIL_SECONDS = 1; // for the last notes to ring out
// After the music, each instrument plays its opening alone, so that a silent one can't hide behind the others.
const SOLO_GAP_SECONDS = 1.3; // longer than the tail, so no solo is heard as part of the music
const SOLO_PLAY_SECONDS = 1.2;
const SOLO_SECONDS = 2; // with time to ring out
const SOLO_BEFORE_SECONDS = 0.25; // what was still ringing just before
const CANCELLED = 'Listening was cancelled';
const DRUMS = /drum|perc|kit|kick|snare|hat|clap|cymbal/i;

/** Where the song was at a moment in time, as reported by the player. */
export interface PositionPoint {
  at: number; // milliseconds since 1970
  tick: number | null;
  running: boolean;
  song: SongView | null;
}

export interface Playing {
  timeline: Timeline;
  view: SongView;
  muted: string[];
  swing: number;
}

/** What the web page shows while Claude is listening. */
export interface Take {
  stage: 'recording' | 'analysing';
  song: SongView;
}

/** The first part of a song, played once. */
export function firstBars<T extends { timeline: Timeline; view: SongView }>(song: T, length: number): T & { loop: boolean } {
  const { timeline, view } = song;
  return {
    ...song,
    loop: false,
    timeline: {
      length,
      notes: timeline.notes.filter((n) => n.start < length).map((n) => ({ ...n, end: Math.min(n.end, length) }))
    },
    view: {
      ...view,
      loop: false,
      length,
      sections: view.sections.filter((s) => s.start < length).map((s) => ({
        ...s,
        length: Math.min(s.length, length - s.start),
        chords: s.chords.filter((c) => c.start < length)
      }))
    }
  };
}

const sameName = (name: string) => name.trim().toLowerCase();

/** The unmuted instruments in a timeline, in order of appearance. */
const instrumentsIn = (timeline: Timeline, muted: string[]) =>
  [...new Set(timeline.notes.map((n) => sameName(n.instrument)))].filter((name) => !muted.includes(name));

export interface Solo {
  instrument: string;
  start: number; // ticks
}

/** Adds the opening of each unmuted instrument, alone, after the end of a timeline. */
export function addSolos(timeline: Timeline, muted: string[], ticksPerSecond: number): { timeline: Timeline; solos: Solo[] } {
  // Positions are reported every quarter of a beat, so solos start on one of those.
  const step = TICKS_PER_BEAT / 4;
  const ticks = (seconds: number) => Math.ceil((seconds * ticksPerSecond) / step) * step;
  const notes = [...timeline.notes];
  let at = Math.ceil(timeline.length / step) * step + ticks(SOLO_GAP_SECONDS);
  const solos = instrumentsIn(timeline, muted).map((instrument) => {
    const own = timeline.notes.filter((n) => sameName(n.instrument) === instrument);
    const from = Math.floor(own[0].start / step) * step;
    const until = from + ticks(SOLO_PLAY_SECONDS);
    const start = at;
    for (const n of own) {
      if (n.start < until) notes.push({ ...n, start: n.start - from + start, end: Math.min(n.end, until) - from + start });
    }
    at += ticks(SOLO_SECONDS);
    return { instrument, start };
  });
  return { timeline: { length: solos.length ? at : timeline.length, notes }, solos };
}

/** Plays part of a song once, records Ableton while it does, and describes what it sounds like. */
export class Listener {
  private take: Take | null = null;
  private controller: AbortController | null = null;

  constructor(
    private readonly player: ClockedPlayer,
    private readonly getPoints: () => PositionPoint[],
    private readonly onChange: () => void
  ) {}

  getTake(): Take | null {
    return this.take;
  }

  /** True while the player is needed for a recording. */
  isPlaying(): boolean {
    return this.take?.stage === 'recording';
  }

  cancel(): void {
    this.controller?.abort();
  }

  async listen(song: PlayRequest & { view: SongView }, bars: number, clientGone: AbortSignal): Promise<Analysis> {
    if (process.platform !== 'darwin') throw new Error('Listening only works on macOS');
    if (!existsSync(APP)) throw new Error('The capture app is not built yet. Run "npm run build:native" in the project folder');
    if (this.take) throw new Error('Already listening. Wait for that to finish');
    this.controller = new AbortController();
    const signal = AbortSignal.any([this.controller.signal, clientGone]);
    const { bpm } = this.player.getStatus();
    const ticksPerSecond = (bpm * TICKS_PER_BEAT) / 60;
    const { muted } = this.player.getFeel();
    const wanted = firstBars(song, bars * song.ticksPerBar);
    const soloSeconds = SOLO_GAP_SECONDS + SOLO_SECONDS * instrumentsIn(wanted.timeline, muted).length;
    const mostBars = Math.max(1, Math.floor(((MAX_SECONDS - soloSeconds) * ticksPerSecond) / song.ticksPerBar));
    const part = firstBars(song, Math.min(Math.min(bars, mostBars) * song.ticksPerBar, song.timeline.length));
    this.setTake({ stage: 'recording', song: part.view });
    const folder = await mkdtemp(path.join(tmpdir(), 'mcp-sequencer-'));
    try {
      const { timeline, solos } = addSolos(part.timeline, muted, ticksPerSecond);
      const recorded = await this.record({ ...part, timeline }, timeline.length / ticksPerSecond, folder, signal);
      const playing = { timeline: part.timeline, view: part.view, ...this.player.getFeel() };
      this.setTake({ stage: 'analysing', song: part.view });
      const bytes = await readFile(path.join(folder, 'audio'));
      const samples = new Float32Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
      const { sampleRate: rate, channels } = recorded;
      const { bars: heardBars, notes, from, until } = lineUp(playing, this.getPoints(), recorded.startedAt, recorded.frames / rate);
      if (until - from < 1) throw new Error('The recording missed the music. Try again');
      const heard = samples.slice(Math.round(from * rate) * channels, Math.round(until * rate) * channels);
      const parts: PartSound[] = solos.flatMap(({ instrument, start }) => {
        const point = this.getPoints().find((p) => p.running && p.song === part.view && p.tick !== null && p.tick >= start);
        if (!point) return [];
        const second = (point.at - recorded.startedAt) / 1000;
        const cut = (a: number, b: number) => samples.slice(Math.max(0, Math.round(a * rate)) * channels, Math.round(b * rate) * channels);
        return [{
          instrument,
          channel: this.player.getChannel(instrument),
          before: cut(second - SOLO_BEFORE_SECONDS, second),
          during: cut(second, second + SOLO_SECONDS)
        }];
      });
      return await analyzeInWorker({ samples: heard, channels, rate, bars: heardBars, notes, parts });
    } finally {
      this.setTake(null);
      await rm(folder, { recursive: true, force: true });
    }
  }

  private async record(part: PlayRequest & { view: SongView }, seconds: number, folder: string, signal: AbortSignal) {
    const ready = this.player.getReady();
    this.player.clear(); // nothing but the part being recorded should sound
    try {
      const recording = capture(LEAD_SECONDS + seconds + TAIL_SECONDS, folder, signal);
      // If the recording can't start, don't play.
      await Promise.race([pause(LEAD_SECONDS * 1000), recording]);
      this.player.cue(part);
      this.player.start(); // it stops itself at the end
      return await recording;
    } finally {
      this.player.clear();
      if (ready) this.player.cue(ready);
    }
  }

  private setTake(take: Take | null): void {
    this.take = take;
    this.onChange();
  }
}
async function capture(seconds: number, folder: string, signal: AbortSignal) {
  const [out, log, errors] = ['audio', 'log', 'errors'].map((name) => path.join(folder, name));
  // Opened as an app, rather than run directly, so macOS gives it its own audio permission.
  const args = ['-W', '-n', '-g', '--stdout', log, '--stderr', errors, APP, '--args', '--bundle', ABLETON, '--seconds', String(seconds), '--out', out];
  await new Promise<void>((resolve, reject) => {
    // Ending "open" would leave the app recording, so cancelling ends both. The folder's name is unique to this recording.
    const cancel = () => {
      execFile('/usr/bin/pkill', ['-f', folder]);
      reject(new Error(CANCELLED));
    };
    signal.addEventListener('abort', cancel, { once: true });
    execFile('/usr/bin/open', args, { timeout: Math.ceil((seconds + 20) * 1000) }, (error) => {
      signal.removeEventListener('abort', cancel);
      if (error) reject(new Error('Could not run the capture app'));
      else resolve();
    });
  });
  const read = (file: string) => readFile(file, 'utf8').catch(() => '');
  const result = (await read(log)).trim();
  if (!result) {
    const reason = (await read(errors)).trim() || 'The capture app stopped early';
    throw new Error(reason.startsWith('App not found') ? 'Ableton Live is not running, or its audio is off' : reason);
  }
  return JSON.parse(result) as { sampleRate: number; channels: number; frames: number; startedAt: number };
}

/**
 * Finds the song in the recording, as seconds "from" and "until", and the bars and notes within it, timed from its start.
 * "until" is 0 if it never played. There are no bars or notes if the song jumped about.
 */
export function lineUp(
  playing: Playing, points: PositionPoint[], startedAt: number, recordedSeconds: number
): { bars: HeardBar[]; notes: SentNote[]; from: number; until: number } {
  const { timeline, view, muted, swing } = playing;
  let during = points.filter((p) => p.at >= startedAt - 1000 && p.at <= startedAt + recordedSeconds * 1000 + 1000);
  // The very same view, as the song may also have been playing just before it was started for this recording.
  const same = (p: PositionPoint) => p.running && p.tick !== null && p.song === view;
  const begin = during.findIndex(same);
  if (begin < 0) return { bars: [], notes: [], from: 0, until: 0 };
  during = during.slice(begin);
  const from = Math.max(0, (during[0].at - startedAt) / 1000);
  let until = recordedSeconds;
  const end = during.findIndex((p) => !same(p));
  if (end >= 0) {
    until = Math.min(until, (during[end].at - startedAt) / 1000);
    during = during.slice(0, end);
  }
  // If it played to the end, keep a moment for the last notes to ring out.
  const finished = view.loop ? undefined : during.find((p) => p.tick! >= view.length);
  if (finished) until = Math.min(recordedSeconds, (finished.at - startedAt) / 1000 + TAIL_SECONDS);
  const none = { bars: [], notes: [], from, until };
  const seconds = until - from;
  if (during.length < 4 || seconds < 1) return none;
  const origin = startedAt + from * 1000;

  // Unroll the loop, so ticks only ever go up.
  let laps = 0;
  const track: { time: number; tick: number }[] = [];
  for (const { at, tick } of during) {
    const last = track.at(-1);
    let unrolled = tick! + laps * view.length;
    if (last && unrolled < last.tick) {
      if (!view.loop || last.tick - unrolled < view.length / 2) return none; // moved back by hand
      laps++;
      unrolled += view.length;
    }
    if (last && unrolled - last.tick > 96) return none; // jumped ahead
    if (last && unrolled === last.tick) continue;
    track.push({ time: (at - origin) / 1000, tick: unrolled });
  }
  if (track.length < 4) return none;

  const timeOf = (tick: number) => {
    let i = track.findIndex((p) => p.tick >= tick);
    if (i < 0) i = track.length - 1;
    i = Math.max(1, i);
    const [a, b] = [track[i - 1], track[i]];
    return a.time + ((tick - a.tick) * (b.time - a.time)) / (b.tick - a.tick);
  };

  const bars: HeardBar[] = [];
  const notes: SentNote[] = [];
  const firstLap = Math.floor(track[0].tick / view.length);
  const lastLap = view.loop ? Math.floor(track[track.length - 1].tick / view.length) : 0;
  for (let lap = firstLap; lap <= lastLap; lap++) {
    const offset = lap * view.length;
    for (const section of view.sections) {
      for (let b = 0; b * view.ticksPerBar < section.length; b++) {
        const first = section.start + b * view.ticksPerBar;
        const start = timeOf(offset + first);
        const end = timeOf(offset + Math.min(first + view.ticksPerBar, section.start + section.length));
        // Skip slivers of bars at either end.
        if (end > seconds + 0.1 || start < -0.1) continue;
        const chords = section.chords.filter((c) => c.start >= first && c.start < first + view.ticksPerBar).map((c) => c.symbol);
        bars.push({ label: `${section.name} bar ${b + 1}${chords.length ? ` (${chords.join(', ')})` : ''}`, start, end });
      }
    }
    for (const note of timeline.notes) {
      if (muted.includes(note.instrument.trim().toLowerCase())) continue;
      const time = timeOf(offset + applySwing(note.start, swing));
      const end = timeOf(offset + applySwing(note.end, swing));
      if (end > 0 && time < seconds) notes.push({ time, end, pitch: note.pitch, drum: DRUMS.test(note.instrument) });
    }
  }
  return { bars, notes, from, until };
}

function analyzeInWorker(recording: Recording): Promise<Analysis> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./worker.js', import.meta.url), { workerData: recording, transferList: [recording.samples.buffer as ArrayBuffer] });
    worker.once('message', ({ text, png }) => resolve({ text, png: Buffer.from(png) }));
    worker.once('error', reject);
  });
}
