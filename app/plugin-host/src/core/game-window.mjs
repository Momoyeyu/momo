/** One player-selected Minecraft window. No arbitrary keys, paths or UI input. */
const directions = new Set(['forward','back','left','right','none']);
const pulseKeys = new Set(['action','movement','jump','durationMs','dx','dy']);
const between = (value, min, max) => Number.isSafeInteger(value) && value >= min && value <= max;

export function gameScope(purpose) {
  if (purpose === undefined) return {};
  if (purpose !== 'minecraft') throw new Error('INVALID_SCOPE');
  return {purpose};
}

export function gameIdentity(target) {
  if (!target || typeof target.gameInstance !== 'string' || !/^[A-Za-z0-9+/]{43}=$/.test(target.gameInstance)
      || typeof target.path !== 'string' || !target.path.startsWith('/') || !target.bundleId)
    throw new Error('APP_IDENTITY_CHANGED');
  return {purpose:'minecraft', gameInstance:target.gameInstance};
}

export function validateGamePulse(command) {
  if (command?.action !== 'game' || Object.keys(command).some(key => !pulseKeys.has(key))
      || !directions.has(command.movement) || typeof command.jump !== 'boolean'
      || !between(command.dx,-240,240) || !between(command.dy,-120,120)
      || !between(command.durationMs,80,900)
      || (command.movement === 'none' && !command.jump && !command.dx && !command.dy))
    throw new Error('ACTION_DENIED');
}

export function canSteer(view, response) {
  return (view === 'window' || view === 'overview') && response.appFrontmost === true
    && response.gameHudVisible === true
    && response.gameCursorCentered === true && response.gameInputIdle === true;
}
