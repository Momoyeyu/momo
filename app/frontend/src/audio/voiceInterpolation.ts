/** Blackman-windowed sinc for upsampling voice on the microphone clock.
 * Precompute the exact rational phases for common rates. Bound the table
 * size for third-party engines with unusual sample rates. */
export function voiceInterpolation(source: number, target: number) {
  if (source >= target || !Number.isSafeInteger(source) || source <= 0 || !Number.isSafeInteger(target)) return;
  let a = source, b = target;
  while (b) [a, b] = [b, a % b];
  const phases = Math.min(512, target / a);
  const taps = 48;
  const kernel = new Float32Array((phases + 1) * taps);
  for (let phase = 0; phase <= phases; phase++) {
    const offset = phase * taps;
    let total = 0;
    for (let i = 0; i < taps; i++) {
      const x = Math.PI * (i - taps / 2 + 1 - phase / phases);
      const window = .42 + .5 * Math.cos(2 * x / taps) + .08 * Math.cos(4 * x / taps);
      const weight = window * (x === 0 ? 1 : Math.sin(x) / x);
      kernel[offset + i] = weight;
      total += weight;
    }
    for (let i = 0; i < taps; i++) kernel[offset + i] /= total;
  }
  return {source, phases, taps, kernel};
}
