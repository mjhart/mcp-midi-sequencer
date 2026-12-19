import { loudness, spectra, toDb } from './dsp.js';
import { drawSpectrogram } from './spectrogram.js';

/** One bar of the song as it fell in the recording. Times are seconds from the start of the recording. */
export interface HeardBar {
  label: string;
  start: number;
  end: number;
}

export interface SentNote {
  time: number;
  end: number;
  pitch: number;
  drum: boolean;
}

/** One instrument playing alone. Samples are interleaved. */
export interface PartSound {
  instrument: string;
  channel: number | null;
  before: Float32Array; // just before it started
  during: Float32Array;
}

export interface Recording {
  samples: Float32Array; // interleaved
  channels: number;
  rate: number;
  bars: HeardBar[];
  notes: SentNote[]; // empty if the song could not be lined up with the recording
  parts?: PartSound[];
}

export interface Analysis {
  text: string;
  png: Buffer;
}

const BANDS: [name: string, low: number, high: number][] = [
  ['sub', 25, 60], ['bass', 60, 120], ['upper bass', 120, 250], ['low mids', 250, 500],
  ['mids', 500, 2000], ['upper mids', 2000, 5000], ['highs', 5000, 10000], ['air', 10000, 16000]
];
const NAMES = ['C', 'Db', 'D', 'Eb', 'E', 'F', 'Gb', 'G', 'Ab', 'A', 'Bb', 'B'];
const ONSET_HOP = 256;
const SILENT_DB = -65;
const RISE_DB = 3; // how far a part must rise above what was still ringing to count as heard

const signed = (n: number) => `${n >= 0 ? '+' : ''}${n.toFixed(1)}`;
const mean = (list: number[]) => (list.length ? list.reduce((a, b) => a + b, 0) / list.length : 0);

export function analyze({ samples, channels: count, rate, bars: sentBars, notes: sentNotes, parts = [] }: Recording): Analysis {
  const length = Math.floor(samples.length / count);
  const channels = Array.from({ length: count }, (_, c) => Float32Array.from({ length }, (_, i) => samples[i * count + c]));
  const seconds = length / rate;
  const lines: string[] = [`Heard ${seconds.toFixed(1)} seconds of Ableton's output.`];

  // Level
  let peak = 0;
  let clipped = 0;
  let sum = 0;
  for (const s of samples) {
    const level = Math.abs(s);
    if (level > peak) peak = level;
    if (level >= 0.999) clipped++;
    sum += s * s;
  }
  // Sound arrives a little after its notes are sent, so move the song by that much before measuring bars.
  const { delay, lines: timingLines } = timing(channels, rate, sentNotes);
  const bars = sentBars.map((b) => ({ ...b, start: b.start + delay, end: Math.min(b.end + delay, seconds) }));
  const notes = sentNotes.map((n) => ({ ...n, time: n.time + delay, end: n.end + delay }));
  const size = 4096;
  const hop = 1024;
  const frames = spectra(channels, size, hop);
  const png = drawSpectrogram(frames, rate / size, hop / rate, bars);
  const lufs = loudness(channels, rate);
  if (lufs === null) {
    lines.push('It was silent. Check that the tracks in Ableton are not muted. If it was audible, macOS may be blocking "MCP Sequencer capture" under Privacy & Security > Screen & System Audio Recording.');
    return { text: lines.join('\n'), png };
  }
  const rms = toDb(sum / samples.length);
  const peakDb = 20 * Math.log10(peak);
  lines.push('', 'LEVEL', `Loudness ${lufs.toFixed(1)} LUFS, peak ${peakDb.toFixed(1)} dBFS, peak-to-average ${(peakDb - rms).toFixed(1)} dB.`);
  lines.push(clipped ? `Clipping: ${clipped} samples at full scale.` : 'No clipping.');
  if (count === 2) {
    const [left, right] = channels;
    let lr = 0, ll = 0, rr = 0;
    for (let i = 0; i < length; i++) {
      lr += left[i] * right[i];
      ll += left[i] ** 2;
      rr += right[i] ** 2;
    }
    if (ll && rr) {
      lines.push(`Stereo correlation ${(lr / Math.sqrt(ll * rr)).toFixed(2)} (1 is mono, near 0 is wide, below 0 cancels in mono); left is ${signed(toDb(ll) - toDb(rr))} dB against right.`);
    }
  }

  if (parts.length) lines.push('', ...alone(parts, rate, count));

  // Balance, per octave, so an even spread of energy like pink noise reads as 0 in every band
  const balance = (from: number, to: number) => {
    const total = new Float64Array(size / 2);
    for (const frame of frames.slice(Math.round((from * rate) / hop), Math.round((to * rate) / hop))) {
      for (let k = 0; k < total.length; k++) total[k] += frame[k];
    }
    const bands = BANDS.map(([, low, high]) => {
      let energy = 0;
      for (let k = Math.ceil((low * size) / rate); k < Math.min((high * size) / rate, total.length); k++) energy += total[k];
      return toDb(energy / Math.max(1, frames.length) / Math.log2(high / low));
    });
    const average = mean(bands);
    return bands.map((b) => b - average);
  };
  const overall = balance(0, seconds);
  lines.push('', 'BALANCE (dB per octave against the average band; pink noise reads 0 throughout, and most mixes fall off in the highs)');
  BANDS.forEach(([name, low, high], i) => lines.push(`${name} ${low}-${high} Hz: ${signed(overall[i])}`));

  if (bars.length) {
    lines.push('', 'BY BAR (level in dBFS; low mids against the neighbouring bands, where a high number suggests mud)');
    for (const bar of bars) {
      const from = Math.max(0, Math.round(bar.start * rate));
      const to = Math.min(length, Math.round(bar.end * rate));
      let power = 0;
      for (const channel of channels) for (let i = from; i < to; i++) power += channel[i] ** 2;
      const b = balance(bar.start, bar.end);
      lines.push(`${bar.label}: level ${toDb(power / Math.max(1, (to - from) * count)).toFixed(1)}, low mids ${signed(b[3] - (b[2] + b[4]) / 2)}${harmony(channels, rate, bar, notes)}`);
    }
  }
  lines.push('', ...timingLines);
  lines.push('', `The image is a spectrogram: time runs left to right over ${seconds.toFixed(1)} seconds, frequency runs up from 30 Hz to 16 kHz on a log scale, and brighter is louder.${bars.length ? ' Vertical lines are bar lines.' : ''}`);
  return { text: lines.join('\n'), png };
}

/** Says how loud each instrument was on its own, and which made no sound. */
function alone(parts: PartSound[], rate: number, count: number): string[] {
  const block = Math.round(rate * 0.2) * count;
  const loudest = (samples: Float32Array) => {
    let most = 0;
    for (let start = 0; start === 0 || start + block <= samples.length; start += block / 4) {
      const piece = samples.subarray(start, start + block);
      if (piece.length) most = Math.max(most, piece.reduce((sum, s) => sum + s * s, 0) / piece.length);
    }
    return toDb(most);
  };
  const lines = parts.map(({ instrument, channel, before, during }) => {
    const name = `${instrument} (MIDI channel ${channel ?? '?'})`;
    const level = loudest(during);
    if (level < SILENT_DB) return `${name}: SILENT. Ableton made no sound for it. Its track may be muted or turned down, may not receive this channel, or its sound may not cover these notes.`;
    if (level < loudest(before) + RISE_DB) return `${name}: not heard above the part before it still ringing. Listen to one of its loops alone to check.`;
    return `${name}: ${level.toFixed(1)}`;
  });
  return ['EACH INSTRUMENT ALONE (its opening, played after the music; level of the loudest moment in dBFS)', ...lines];
}

/** Compares the pitches heard in a bar with the ones sent. */
function harmony(channels: Float32Array[], rate: number, bar: HeardBar, notes: SentNote[]): string {
  const sent = new Set(notes.filter((n) => !n.drum && n.time < bar.end - 0.05 && n.end > bar.start + 0.05).map((n) => n.pitch % 12));
  if (sent.size === 0) return '';
  const size = 16384;
  const from = Math.max(0, Math.round(bar.start * rate));
  const slice = channels.map((c) => c.subarray(from, Math.round(bar.end * rate)));
  const chroma = new Float64Array(12);
  for (const frame of spectra(slice, size, size / 2)) {
    for (let k = Math.ceil((60 * size) / rate); k < (1500 * size) / rate; k++) {
      // Only peaks count, which keeps drums and noise from filling every pitch.
      if (frame[k] <= frame[k - 1] || frame[k] < frame[k + 1]) continue;
      const pitch = 69 + 12 * Math.log2((k * rate) / size / 440);
      chroma[((Math.round(pitch) % 12) + 12) % 12] += Math.sqrt(frame[k]);
    }
  }
  const total = chroma.reduce((a, b) => a + b, 0);
  if (!total) return '';
  const strongest = [...chroma.keys()].sort((a, b) => chroma[b] - chroma[a]).slice(0, 5).map((p) => NAMES[p]);
  const matching = [...sent].reduce((s, p) => s + chroma[p], 0) / total;
  return `, strongest pitches ${strongest.join(' ')}, ${Math.round(matching * 100)}% of pitch energy on the ${sent.size} pitch classes sent`;
}

/** Checks that the notes sent can be heard starting, and how late they arrive. */
function timing(channels: Float32Array[], rate: number, notes: SentNote[]): { delay: number; lines: string[] } {
  const title = 'TIMING';
  const seconds = channels[0].length / rate;
  const starts = [...new Set(notes.map((n) => Math.round(n.time * 1000) / 1000))].filter((t) => t >= 0.05 && t < seconds - 0.5);
  if (starts.length < 4) {
    return { delay: 0, lines: [title, 'Not compared with the notes sent: there were too few, or the song was not playing steadily for the whole recording.'] };
  }
  const frames = spectra(channels, 1024, ONSET_HOP);
  const flux = frames.map((frame, i) => {
    if (i === 0) return 0;
    let rise = 0;
    for (let k = 1; k < frame.length; k++) rise += Math.max(0, Math.log1p(1e6 * frame[k]) - Math.log1p(1e6 * frames[i - 1][k]));
    return rise;
  });
  const at = (time: number, reach = 0) => {
    const centre = Math.round((time * rate) / ONSET_HOP);
    let best = 0;
    for (let i = centre - reach; i <= centre + reach; i++) best = Math.max(best, flux[i] ?? 0);
    return best;
  };
  // Ableton's buffers and instruments add a delay, so find the one that lines everything up.
  const lags: { lag: number; score: number }[] = [];
  for (let lag = -0.05; lag <= 0.4; lag += ONSET_HOP / rate) lags.push({ lag, score: mean(starts.map((t) => at(t + lag))) });
  // Evenly spaced notes fit almost as well one step later, so take the first peak that is close to the best.
  const best = Math.max(...lags.map((l) => l.score));
  const isPeak = (i: number) => lags[i].score >= (lags[i - 1]?.score ?? 0) && lags[i].score >= (lags[i + 1]?.score ?? 0);
  const delay = lags.find((l, i) => l.score >= best * 0.9 && isPeak(i))!.lag;
  const typical = [...flux].sort((a, b) => a - b)[Math.floor(flux.length * 0.6)];
  const heard = starts.filter((t) => at(t + delay, 4) > typical * 1.5).length;
  const summary = `${heard} of ${starts.length} note start times sent can be heard as an attack; soft or slow-attack notes often can't. This counts all instruments together, so it can't show that one is missing.`;
  // With few attacks to go on, the delay is a guess, so don't move anything by it.
  if (heard < starts.length / 3) return { delay: 0, lines: [title, `${summary} That is too few to measure the delay.`] };
  return { delay, lines: [title, `${summary} Sound arrives about ${Math.round(delay * 1000)} ms after the sequencer plays it, and the bars above allow for that.`] };
}
