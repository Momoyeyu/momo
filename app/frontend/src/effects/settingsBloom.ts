// WebView2 can spend much of the first page turn rasterizing the settings
// sheet. Advance the existing CSS mask and highlights together between paints.
export function paceSettingsBloom(mask: Animation, light: Element | null, duration: number) {
  const reduced = matchMedia("(prefers-reduced-motion: reduce)");
  if (mask.playState !== "running" || document.hidden || reduced.matches) return;

  const glints = light?.getAnimations({subtree: true}).filter(a =>
    a instanceof CSSAnimation && a.playState === "running" &&
    (a.animationName === "tx-sheen" || a.animationName === "tx-drop")) ?? [];
  const tracks = [mask, ...glints];
  const start = performance.now();
  const deadline = duration + 80; // Bound extra input lockout even if frames stall again.
  let frame = 0;
  let previous = 0;
  let position = 0;

  function finish() {
    cancelAnimationFrame(frame);
    clearTimeout(timeout);
    document.removeEventListener("visibilitychange", finish);
    reduced.removeEventListener("change", finish);
    for (const track of tracks) if (track.playState === "paused") track.finish();
  }

  function advance() {
    const elapsed = performance.now() - start;
    if (elapsed >= deadline || mask.playState !== "paused") return finish();

    // Spend the same fraction of the remaining ink as of the remaining time.
    // Only a missed frame hits the cap. Never seek backwards or restart a track.
    const fraction = elapsed >= duration ? 1 : (elapsed - previous) / (duration - previous);
    position += Math.min(duration / 8, (duration - position) * fraction);
    previous = elapsed;
    if (position >= duration) return finish();
    for (const track of tracks) if (track.playState === "paused") track.currentTime = position;
    frame = requestAnimationFrame(advance);
  }

  for (const track of tracks) track.pause();
  const timeout = window.setTimeout(finish, deadline);
  document.addEventListener("visibilitychange", finish);
  reduced.addEventListener("change", finish);
  frame = requestAnimationFrame(advance);
  return finish;
}
