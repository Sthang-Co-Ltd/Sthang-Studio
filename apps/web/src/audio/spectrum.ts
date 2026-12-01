const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));
const windowSize = 192;
const usefulBins = 72;

export function computeSpectrum(samples: Float32Array, columns = 320, bands = 28) {
  const result = new Float32Array(columns * bands);
  if (!columns || !bands) return { values: result, columns, bands };
  const hann = Float64Array.from({ length: windowSize }, (_, n) => 0.5 - 0.5 * Math.cos(2 * Math.PI * n / (windowSize - 1)));
  const kernels: Array<{ bin: number; startBand: number; endBand: number; cos: Float64Array; sin: Float64Array }> = [];
  for (let band = 0; band < bands; band += 1) {
    const bin = 1 + Math.floor(Math.pow(band / Math.max(1, bands - 1), 1.55) * (usefulBins - 1));
    // Consecutive display bands may sample the same DFT bin. Retain one
    // kernel and compute one magnitude per distinct bin, even on a tall grid.
    const previous = kernels.at(-1);
    if (previous?.bin === bin) {
      previous.endBand = band + 1;
      continue;
    }
    const cos = new Float64Array(windowSize), sin = new Float64Array(windowSize);
    for (let n = 0; n < windowSize; n += 1) {
      const angle = 2 * Math.PI * bin * n / windowSize;
      cos[n] = Math.cos(angle);
      sin[n] = Math.sin(angle);
    }
    kernels.push({ bin, startBand: band, endBand: band + 1, cos, sin });
  }
  const windowed = new Float64Array(windowSize);
  let maximum = 0;
  for (let x = 0; x < columns; x += 1) {
    const center = Math.floor((x + 0.5) / columns * samples.length);
    const start = clamp(center - Math.floor(windowSize / 2), 0, Math.max(0, samples.length - windowSize));
    for (let n = 0; n < windowSize; n += 1) windowed[n] = (samples[start + n] || 0) * hann[n];
    for (const { startBand, endBand, cos, sin } of kernels) {
      let re = 0;
      let im = 0;
      for (let n = 0; n < windowSize; n += 1) {
        re += windowed[n] * cos[n];
        im -= windowed[n] * sin[n];
      }
      const magnitude = Math.log1p(Math.sqrt(re * re + im * im));
      for (let band = startBand; band < endBand; band += 1) result[x * bands + band] = magnitude;
      maximum = Math.max(maximum, magnitude);
    }
  }
  if (maximum > 0) for (let i = 0; i < result.length; i += 1) result[i] /= maximum;
  return { values: result, columns, bands };
}
