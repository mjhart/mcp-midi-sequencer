import { test } from 'node:test';
import assert from 'node:assert/strict';
import { analyze } from './analyze.js';
import { fft, loudness, spectra } from './dsp.js';
import { PositionPoint, Playing, addSolos, firstBars, lineUp } from './listen.js';
import { buildSongView } from '../services/songView.js';
import { buildTimeline } from '../services/timeline.js';
import { MusicSequencerService } from '../services/MusicSequencerService.js';

const RATE = 44100;
const sine = (hz: number, seconds: number, gain: number) =>
  Float32Array.from({ length: seconds * RATE }, (_, i) => gain * Math.sin((2 * Math.PI * hz * i) / RATE));
const stereo = (mono: Float32Array) => Float32Array.from({ length: mono.length * 2 }, (_, i) => mono[i >> 1]);
const line = (text: string, start: string) => text.split('\n').find((l) => l.startsWith(start)) ?? '';

test('the FFT finds a tone, and its power is right', () => {
  const re = Float64Array.from({ length: 8 }, (_, i) => Math.cos((2 * Math.PI * 2 * i) / 8));
  const im = new Float64Array(8);
  fft(re, im);
  assert.deepEqual([...re].map((x) => Math.round(x * 1e6) / 1e6 + 0), [0, 0, 4, 0, 0, 0, 4, 0]);
  const frame = spectra([sine(1000, 1, 0.5)], 4096, 4096)[4];
  assert.ok(Math.abs(frame.reduce((a, b) => a + b, 0) - 0.125) < 0.001);
});

test('loudness matches the broadcast reference level', () => {
  // EBU Tech 3341: a stereo 1 kHz tone at -23 dBFS reads -23 LUFS.
  const tone = sine(1000, 5, 10 ** (-23 / 20));
  assert.ok(Math.abs(loudness([tone, tone], RATE)! + 23) < 0.1);
  assert.equal(loudness([new Float32Array(RATE)], RATE), null);
});

test('reports silence, clipping and where the energy is', () => {
  const run = (mono: Float32Array) => analyze({ samples: stereo(mono), channels: 2, rate: RATE, bars: [], notes: [] }).text;
  assert.match(run(new Float32Array(RATE)), /It was silent/);
  assert.match(run(sine(300, 1, 1.5).map((x) => Math.max(-1, Math.min(1, x)))), /Clipping: \d+ samples/);
  const text = run(sine(350, 2, 0.3));
  assert.match(text, /No clipping/);
  const levels = text.split('\n').filter((l) => / Hz: /.test(l)).map((l) => [l.split(' Hz')[0], Number(l.split(': ')[1])] as const);
  assert.equal([...levels].sort((a, b) => b[1] - a[1])[0][0], 'low mids 250-500');
});

/** A two-bar song at 120 bpm, its position log from two beats in, and the sound it should make. */
function makeSong(delay: number) {
  const service = new MusicSequencerService();
  const notes = [60, 63, 67, 72, 60, 63, 67, 72].map((pitch, i) => ({ pitch, velocity: 100, startTime: i * 96, duration: 60 }));
  const { loopId } = service.createLoop({ instrument: 'piano', length: 768, notes });
  const { sceneId } = service.createScene({ name: 'A', loopIds: [loopId], chords: [{ startTime: 0, symbol: 'Cm' }] });
  const state = service.getFullState();
  const playing: Playing = {
    timeline: buildTimeline(state, 'scene', sceneId), view: buildSongView(state, 'scene', sceneId, true), muted: [], swing: 0
  };
  const points: PositionPoint[] = Array.from({ length: 60 }, (_, i) => ({
    at: 10_000 + i * 125, tick: (192 + i * 24) % 768, running: true, song: playing.view
  }));
  const lined = lineUp(playing, points, 10_000, 7);
  const mono = new Float32Array(7 * RATE);
  for (const note of lined.notes) {
    const hz = 440 * 2 ** ((note.pitch - 69) / 12);
    const from = Math.round((note.time + delay) * RATE);
    for (let i = 0; i < 0.3 * RATE; i++) {
      if (from + i >= 0 && from + i < mono.length) mono[from + i] += 0.3 * Math.exp(-i / (0.1 * RATE)) * Math.sin((2 * Math.PI * hz * i) / RATE);
    }
  }
  return { playing, points, lined, mono };
}

test('lines the song up with the recording, round the loop', () => {
  const { playing, points, lined } = makeSong(0);
  assert.deepEqual(lined.bars.map((b) => [b.label, Math.round(b.start * 1000), Math.round(b.end * 1000)]), [
    ['A bar 2', 1000, 3000], ['A bar 1 (Cm)', 3000, 5000], ['A bar 2', 5000, 7000]
  ]);
  const second = lined.notes.filter((n) => Math.abs(n.time - 3) < 0.001);
  assert.deepEqual(second.map((n) => n.pitch), [60]);
  assert.deepEqual(lineUp({ ...playing, muted: ['piano'] }, points, 10_000, 7).notes, []);
  const stoppedAt = (index: number) => lineUp(playing, points.map((p, i) => (i >= index ? { ...p, running: false } : p)), 10_000, 7);
  // Stopped 5.25 seconds in: the two bars that finished still count, and nothing after the stop does.
  const early = stoppedAt(42);
  assert.deepEqual([early.until, early.bars.map((b) => b.label)], [5.25, ['A bar 2', 'A bar 1 (Cm)']]);
  assert.ok(early.notes.every((n) => n.time < 5.25));
  assert.deepEqual(stoppedAt(0), { bars: [], notes: [], from: 0, until: 0 });
});

test('finds a part played once within a longer recording', () => {
  const { playing } = makeSong(0);
  const part = { ...playing, ...firstBars(playing, 384) };
  assert.deepEqual([part.timeline.notes.length, part.view.sections[0].length, part.view.loop], [4, 384, false]);
  // Two seconds of nothing, one bar of music, then it stops and goes back to the top.
  const points: PositionPoint[] = Array.from({ length: 60 }, (_, i) => ({
    at: 10_000 + i * 125, running: i >= 16 && i <= 32, tick: i < 16 ? null : i <= 32 ? (i - 16) * 24 : 0, song: i < 16 ? null : part.view
  }));
  // The same scene was playing normally until just before.
  points.unshift({ at: 9_500, running: true, tick: 96, song: { ...part.view, loop: true } }, { at: 9_600, running: true, tick: null, song: null });
  const { from, until, bars, notes } = lineUp(part, points, 10_000, 7);
  assert.deepEqual([from, until], [2, 5]);
  assert.deepEqual(bars.map((b) => [b.label, b.start, b.end]), [['A bar 1 (Cm)', 0, 2]]);
  assert.deepEqual(notes.map((n) => n.time), [0, 0.5, 1, 1.5]);
});

test('moves the bars by the measured delay', () => {
  // A loud first bar and a near-silent second: without the shift, the second bar would catch the first one's tail.
  const clicks = new Float32Array(4 * RATE);
  const times = [0.1, 0.27, 0.36, 0.6, 0.71, 0.97, 1.05, 1.28, 1.45, 1.52, 1.75]; // uneven, so only one delay fits
  const notes = times.map((time) => ({ time, end: time + 0.1, pitch: 60, drum: true }));
  for (const { time } of notes) for (let i = 0; i < 2000; i++) clicks[Math.round((time + 0.2) * RATE) + i] = 0.5 * Math.exp(-i / 400) * Math.sin(i);
  const bars = [{ label: 'loud', start: 0, end: 2 }, { label: 'quiet', start: 2, end: 3.5 }];
  const { text } = analyze({ samples: stereo(clicks), channels: 2, rate: RATE, bars, notes });
  assert.match(text, /about (19|20|21)\d ms/);
  assert.ok(Number(/quiet: level (-?[\d.]+)/.exec(text)![1]) < -100, text);
});

test('hears the notes that were sent, and how late they arrive', () => {
  const { lined, mono } = makeSong(0.08);
  const { text, png } = analyze({ samples: stereo(mono), channels: 2, rate: RATE, ...lined });
  const [, heard, sent] = /(\d+) of (\d+) note start/.exec(text)!;
  assert.equal(heard, sent);
  const delay = Number(/about (-?\d+) ms/.exec(text)![1]);
  assert.ok(Math.abs(delay - 80) <= 12, `delay ${delay}`);
  // Short notes blur into neighbouring pitches, so this never reaches 100%.
  assert.ok(Number(/(\d+)% of pitch energy/.exec(line(text, 'A bar 1'))![1]) > 75, line(text, 'A bar 1'));
  assert.equal(png.subarray(1, 4).toString(), 'PNG');
});

test('plays each unmuted instrument alone after the music', () => {
  const service = new MusicSequencerService();
  const note = (pitch: number, startTime: number, duration: number) => ({ pitch, velocity: 100, startTime, duration });
  const loop = (instrument: string, notes: ReturnType<typeof note>[]) => service.createLoop({ instrument, length: 384, notes }).loopId;
  const loopIds = [loop('Piano', [note(60, 0, 384)]), loop('bass', [note(36, 100, 48), note(38, 336, 48)]), loop('pad', [note(48, 0, 384)])];
  const { sceneId } = service.createScene({ name: 'A', loopIds });
  const main = buildTimeline(service.getFullState(), 'scene', sceneId);
  const { timeline, solos } = addSolos(main, ['pad'], 192); // 120 bpm
  assert.deepEqual(solos, [{ instrument: 'piano', start: 648 }, { instrument: 'bass', start: 1032 }]);
  assert.equal(timeline.length, 1416);
  assert.deepEqual(timeline.notes.slice(main.notes.length).map((n) => [n.pitch, n.start, n.end]), [[60, 648, 888], [36, 1036, 1084]]);
  assert.equal(main.notes.length, 4);
});

test('says which instruments were silent on their own', () => {
  const parts = [
    { instrument: 'piano', channel: 1, before: stereo(new Float32Array(RATE / 4)), during: stereo(sine(440, 2, 0.1)) },
    { instrument: 'bass', channel: 2, before: stereo(sine(440, 0.25, 0.01)), during: stereo(sine(440, 2, 0.01)) },
    { instrument: 'pad', channel: 3, before: stereo(new Float32Array(RATE / 4)), during: stereo(new Float32Array(2 * RATE)) }
  ];
  const { text } = analyze({ samples: stereo(sine(440, 1, 0.1)), channels: 2, rate: RATE, bars: [], notes: [], parts });
  assert.equal(line(text, 'piano'), 'piano (MIDI channel 1): -23.0');
  assert.match(line(text, 'bass'), /not heard above/);
  assert.match(line(text, 'pad'), /SILENT/);
});
