import { crc32, deflateSync } from 'node:zlib';
import { toDb } from './dsp.js';

const WIDTH = 1100;
const HEIGHT = 440;
const LOW = 30;
const HIGH = 16000;
const RANGE_DB = 70;
const COLORS = [[8, 6, 24], [58, 20, 92], [150, 38, 106], [226, 84, 60], [252, 168, 44], [252, 246, 180]];
// 3x5 digits, plus k for thousands. Each number is a row of three pixels.
const GLYPHS: Record<string, number[]> = {
  0: [7, 5, 5, 5, 7], 1: [2, 6, 2, 2, 7], 2: [7, 1, 7, 4, 7], 3: [7, 1, 7, 1, 7], 4: [5, 5, 7, 1, 1], 5: [7, 4, 7, 1, 7],
  6: [7, 4, 7, 5, 7], 7: [7, 1, 2, 2, 2], 8: [7, 5, 7, 5, 7], 9: [7, 5, 7, 1, 7], k: [4, 5, 6, 5, 5]
};

/** Draws power spectra as a PNG with a log frequency axis. */
export function drawSpectrogram(frames: Float32Array[], hzPerBin: number, secondsPerFrame: number, bars: { start: number }[]): Buffer {
  const pixels = Buffer.alloc(WIDTH * HEIGHT * 3);
  const set = (x: number, y: number, [r, g, b]: number[], mix = 1) => {
    if (x < 0 || y < 0 || x >= WIDTH || y >= HEIGHT) return;
    const i = (y * WIDTH + x) * 3;
    [r, g, b].forEach((value, c) => (pixels[i + c] = pixels[i + c] * (1 - mix) + value * mix));
  };
  const frequency = (y: number) => HIGH * (LOW / HIGH) ** (y / HEIGHT);

  const image = new Float32Array(WIDTH * HEIGHT);
  let top = -Infinity;
  for (let y = 0; y < HEIGHT; y++) {
    const from = Math.floor(frequency(y + 1) / hzPerBin);
    const to = Math.max(from + 1, Math.ceil(frequency(y) / hzPerBin));
    const lift = 10 * Math.log10(frequency(y) / 1000); // offsets the natural fall-off, so highs stay visible
    for (let x = 0; x < WIDTH; x++) {
      const frame = frames[Math.floor((x / WIDTH) * frames.length)];
      let power = 0;
      for (let k = from; k < to; k++) power = Math.max(power, frame[k] ?? 0);
      const level = toDb(power) + lift;
      image[y * WIDTH + x] = level;
      if (level > top) top = level;
    }
  }
  for (let i = 0; i < image.length; i++) {
    const position = Math.min(1, Math.max(0, 1 + (image[i] - top) / RANGE_DB)) * (COLORS.length - 1);
    const low = Math.min(COLORS.length - 2, Math.floor(position));
    for (let c = 0; c < 3; c++) pixels[i * 3 + c] = COLORS[low][c] + (COLORS[low + 1][c] - COLORS[low][c]) * (position - low);
  }

  const white = [255, 255, 255];
  const write = (text: string, left: number, up: number) => {
    const scale = 3;
    for (let y = -2; y < 5 * scale + 2; y++) for (let x = -2; x < text.length * 4 * scale; x++) set(left + x, up + y, [0, 0, 0], 0.7);
    [...text].forEach((character, n) => GLYPHS[character].forEach((row, y) => {
      for (let x = 0; x < 3; x++) {
        if (!(row & (4 >> x))) continue;
        for (let dy = 0; dy < scale; dy++) for (let dx = 0; dx < scale; dx++) set(left + (n * 4 + x) * scale + dx, up + y * scale + dy, white);
      }
    }));
  };
  for (const bar of bars) {
    const x = Math.round((bar.start / (frames.length * secondsPerFrame)) * WIDTH);
    for (let y = 0; y < HEIGHT; y++) set(x, y, white, 0.45);
  }
  for (const hz of [50, 100, 200, 500, 1000, 2000, 5000, 10000]) {
    const y = Math.round((HEIGHT * Math.log(hz / HIGH)) / Math.log(LOW / HIGH));
    for (let x = 0; x < WIDTH; x += 6) set(x, y, white, 0.4);
    write(hz >= 1000 ? `${hz / 1000}k` : String(hz), 6, y - 7);
  }
  return encodePng(pixels);
}

function encodePng(pixels: Buffer): Buffer {
  const rows = Buffer.alloc((WIDTH * 3 + 1) * HEIGHT); // each row starts with a zero: no filter
  for (let y = 0; y < HEIGHT; y++) pixels.copy(rows, y * (WIDTH * 3 + 1) + 1, y * WIDTH * 3, (y + 1) * WIDTH * 3);
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body), body.length + 4);
    return out;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(WIDTH, 0);
  header.writeUInt32BE(HEIGHT, 4);
  header.set([8, 2, 0, 0, 0], 8); // 8-bit RGB
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header), chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))
  ]);
}
