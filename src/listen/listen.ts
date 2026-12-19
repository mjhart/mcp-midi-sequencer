import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { SongView } from '../services/songView.js';
import { Timeline, applySwing } from '../services/timeline.js';
import type { Analysis, HeardBar, Recording, SentNote } from './analyze.js';

const APP = fileURLToPath(new URL('../../native/build/MCP Sequencer capture.app', import.meta.url));
const ABLETON = 'com.ableton.live';
const MAX_SECONDS = 45; // MCP clients commonly give up on a tool after a minute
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

let busy = false;

/** Records Ableton for a while and describes what it sounds like. */
export async function listen(seconds: number, getPlaying: () => Playing | null, getPoints: () => PositionPoint[]): Promise<Analysis> {
  if (process.platform !== 'darwin') throw new Error('Listening only works on macOS');
  if (!existsSync(APP)) throw new Error('The capture app is not built yet. Run "npm run build:native" in the project folder');
  if (busy) throw new Error('Already listening. Wait for that to finish');
  busy = true;
  const folder = await mkdtemp(path.join(tmpdir(), 'mcp-sequencer-'));
  try {
    const playing = getPlaying();
    const recorded = await capture(Math.min(seconds, MAX_SECONDS), folder);
    const bytes = await readFile(path.join(folder, 'audio'));
    const samples = new Float32Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
    const { bars, notes, until } = lineUp(playing, getPoints(), recorded.startedAt, recorded.frames / recorded.sampleRate);
    const heard = samples.slice(0, Math.round(until * recorded.sampleRate) * recorded.channels);
    return await analyzeInWorker({ samples: heard, channels: recorded.channels, rate: recorded.sampleRate, bars, notes });
  } finally {
    busy = false;
    await rm(folder, { recursive: true, force: true });
  }
}

async function capture(seconds: number, folder: string) {
  const [out, log, errors] = ['audio', 'log', 'errors'].map((name) => path.join(folder, name));
  // Opened as an app, rather than run directly, so macOS gives it its own audio permission.
  const args = ['-W', '-n', '-g', '--stdout', log, '--stderr', errors, APP, '--args', '--bundle', ABLETON, '--seconds', String(seconds), '--out', out];
  await new Promise<void>((resolve, reject) => {
    execFile('/usr/bin/open', args, { timeout: Math.ceil((seconds + 20) * 1000) }, (error) => (error ? reject(new Error('Could not run the capture app')) : resolve()));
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
 * Works out which bars and notes fell in the recording, and when the song stopped if that was before the end.
 * There are no bars or notes if the song wasn't playing at the start, or jumped about.
 */
export function lineUp(
  playing: Playing | null, points: PositionPoint[], startedAt: number, recordedSeconds: number
): { bars: HeardBar[]; notes: SentNote[]; until: number } {
  const none = { bars: [], notes: [], until: recordedSeconds };
  if (!playing) return none;
  const { timeline, view, muted, swing } = playing;
  let during = points.filter((p) => p.at >= startedAt - 1000 && p.at <= startedAt + recordedSeconds * 1000 + 1000);
  const same = (p: PositionPoint) => p.running && p.tick !== null && p.song?.targetId === view.targetId;
  const end = during.findIndex((p) => !same(p));
  const seconds = end < 0 ? recordedSeconds : Math.min(recordedSeconds, (during[end].at - startedAt) / 1000);
  if (end >= 0) during = during.slice(0, end);
  if (during.length < 4 || seconds < 1) return none;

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
    track.push({ time: (at - startedAt) / 1000, tick: unrolled });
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
  const lastLap = Math.floor(track[track.length - 1].tick / view.length);
  for (let lap = firstLap; lap <= lastLap; lap++) {
    const offset = lap * view.length;
    for (const section of view.sections) {
      for (let b = 0; b * view.ticksPerBar < section.length; b++) {
        const from = section.start + b * view.ticksPerBar;
        const start = timeOf(offset + from);
        const end = timeOf(offset + Math.min(from + view.ticksPerBar, section.start + section.length));
        // Skip slivers of bars at either end.
        if (end > seconds + 0.1 || start < -0.1) continue;
        const chords = section.chords.filter((c) => c.start >= from && c.start < from + view.ticksPerBar).map((c) => c.symbol);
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
  return { bars, notes, until: seconds };
}

function analyzeInWorker(recording: Recording): Promise<Analysis> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./worker.js', import.meta.url), { workerData: recording, transferList: [recording.samples.buffer as ArrayBuffer] });
    worker.once('message', ({ text, png }) => resolve({ text, png: Buffer.from(png) }));
    worker.once('error', reject);
  });
}
