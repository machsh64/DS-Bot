// The least distance between two labels, and what a digit and the space after it take, in pixels.
const LABEL_GAP = 32;
const DIGIT = 6.5;
const SPACE = 12;
// The largest power of ten whose steps are still numbers, for a plot zoomed out past them.
const MAX_POWER = 307;
// As many decimals as the step needs, so neighbouring labels always differ.
function axisLabel(value, step) {
  const decimals = Math.min(100, Math.max(0, -Math.floor(Math.log10(step))));
  return String(Number(value.toFixed(decimals)));
}
// Both axes share one scale, so they share one step: the smallest 1/2/5 step whose labels fit.
// It comes from the scale on screen, not from the bounds asked for: the plot widens an axis to
// keep its proportions, and zooming moves it. `ends` are the outermost values in view.
function axisStep(pixelsPerUnit, ends = []) {
  if (!Number.isFinite(pixelsPerUnit) || pixelsPerUnit <= 0) return 1;
  let power = Math.min(MAX_POWER, Math.floor(Math.log10(LABEL_GAP / pixelsPerUnit)));
  for (; power <= MAX_POWER; power += 1) {
    for (const k of [1, 2, 5]) {
      const step = Number(`${k}e${power}`);
      const digits = Math.max(0, ...ends.map((end) => axisLabel(Math.round(end / step) * step, step).length));
      if (step * pixelsPerUnit >= Math.max(LABEL_GAP, digits * DIGIT + SPACE)) return step;
    }
  }
  return Number(`5e${MAX_POWER}`);
}
export {
  LABEL_GAP,
  axisLabel,
  axisStep
};
