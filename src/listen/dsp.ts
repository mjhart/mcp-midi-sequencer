/** In-place radix-2 FFT. The length must be a power of two. */
export function fft(re: Float64Array, im: Float64Array): void {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  for (let size = 2; size <= n; size <<= 1) {
    const half = size >> 1;
    const stepRe = Math.cos((-2 * Math.PI) / size);
    const stepIm = Math.sin((-2 * Math.PI) / size);
    for (let start = 0; start < n; start += size) {
      let wRe = 1;
      let wIm = 0;
      for (let k = start; k < start + half; k++) {
        const m = k + half;
        const tRe = re[m] * wRe - im[m] * wIm;
        const tIm = re[m] * wIm + im[m] * wRe;
        re[m] = re[k] - tRe;
        im[m] = im[k] - tIm;
        re[k] += tRe;
        im[k] += tIm;
        [wRe, wIm] = [wRe * stepRe - wIm * stepIm, wRe * stepIm + wIm * stepRe];
      }
    }
  }
}

/** Power spectra of overlapping windows, averaged across channels. Frame i is centred on i * hop. */
export function spectra(channels: Float32Array[], size: number, hop: number): Float32Array[] {
  const window = Float64Array.from({ length: size }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / size));
  const gain = window.reduce((sum, w) => sum + w * w, 0) * size;
  const frames: Float32Array[] = [];
  const re = new Float64Array(size);
  const im = new Float64Array(size);
  for (let centre = 0; centre < channels[0].length; centre += hop) {
    const power = new Float32Array(size / 2);
    for (const channel of channels) {
      im.fill(0);
      for (let i = 0; i < size; i++) re[i] = (channel[centre - size / 2 + i] ?? 0) * window[i];
      fft(re, im);
      for (let k = 0; k < size / 2; k++) power[k] += (2 * (re[k] ** 2 + im[k] ** 2)) / gain / channels.length;
    }
    frames.push(power);
  }
  return frames;
}

export const toDb = (power: number) => 10 * Math.log10(Math.max(power, 1e-12));

/** Integrated loudness in LUFS, following ITU-R BS.1770. Null when there is nothing but silence. */
export function loudness(channels: Float32Array[], rate: number): number | null {
  const weighted = channels.map((channel) => {
    let k = Math.tan((Math.PI * 1681.974450955533) / rate);
    let q = 0.7071752369554196;
    const high = 10 ** (3.999843853973347 / 20);
    const band = high ** 0.4996667741545416;
    let a0 = 1 + k / q + k * k;
    const shelf = [
      (high + (band * k) / q + k * k) / a0, (2 * (k * k - high)) / a0, (high - (band * k) / q + k * k) / a0,
      (2 * (k * k - 1)) / a0, (1 - k / q + k * k) / a0
    ];
    k = Math.tan((Math.PI * 38.13547087602444) / rate);
    q = 0.5003270373238773;
    a0 = 1 + k / q + k * k;
    const highPass = [1, -2, 1, (2 * (k * k - 1)) / a0, (1 - k / q + k * k) / a0];
    return biquad(biquad(channel, shelf), highPass);
  });
  const block = Math.round(rate * 0.4);
  const powers: number[] = [];
  for (let start = 0; start + block <= channels[0].length; start += Math.round(rate * 0.1)) {
    let sum = 0;
    for (const channel of weighted) for (let i = start; i < start + block; i++) sum += channel[i] ** 2;
    powers.push(sum / block);
  }
  const lufs = (power: number) => -0.691 + 10 * Math.log10(power);
  const mean = (list: number[]) => list.reduce((a, b) => a + b, 0) / list.length;
  const audible = powers.filter((p) => p > 0 && lufs(p) > -70);
  if (audible.length === 0) return null;
  const gate = lufs(mean(audible)) - 10;
  return lufs(mean(audible.filter((p) => lufs(p) > gate)));
}

function biquad(input: Float32Array | Float64Array, [b0, b1, b2, a1, a2]: number[]): Float64Array {
  const output = new Float64Array(input.length);
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  for (let i = 0; i < input.length; i++) {
    const x = input[i];
    const y = b0 * x + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
    x2 = x1; x1 = x; y2 = y1; y1 = y;
    output[i] = y;
  }
  return output;
}
