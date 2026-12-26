// Named controls are bound to a single published window observation. Neither
// the lookup text nor the helper's identity hash may come from an action.
const misses = new Set(['missing', 'ambiguous', 'unavailable']);
const fields = {
  click: ['x', 'y'], scroll: ['x', 'y', 'delta'], type: ['text'],
  key: ['key'], focus: [], press: [], point: [], set_checked: ['checked'],
};

export function desktopCommand(command, reference, canPoint) {
  const action = command?.action;
  if (typeof action !== 'string' || !Object.hasOwn(fields, action) ||
      Object.keys(command).some(key => key !== 'action' && !fields[action].includes(key)) ||
      fields[action].some(key => !Object.hasOwn(command, key))) throw Error('ACTION_DENIED');
  if (action === 'point' && !canPoint) throw Error('ACTION_DENIED');
  if (action === 'press' || action === 'set_checked' || action === 'point') {
    if (!reference) throw Error('STALE_OBSERVATION');
    if ((action !== 'point' && reference.action !== action) || (action === 'set_checked' && typeof command.checked !== 'boolean'))
      throw Error('ACTION_DENIED');
    return {...command, query: reference.query, controlToken: reference.token};
  }
  if (reference) throw Error('STALE_OBSERVATION');
  return command;
}

export function controlEvidence(result, query) {
  const {view, match, bounds, role, enabled, checked, controlToken} = result;
  if (view !== 'control' || !bounds || Object.keys(bounds).length !== 4) throw Error('CAPTURE_FAILED');
  const evidence = {view, match, bounds};
  if (misses.has(match)) return {evidence};
  if (match !== 'unique' || !['AXButton', 'AXCheckBox'].includes(role) ||
      typeof enabled !== 'boolean' || typeof controlToken !== 'string' || !/^[0-9a-f]{64}$/.test(controlToken))
    throw Error('CAPTURE_FAILED');
  evidence.role = role;
  evidence.enabled = enabled;
  if (role === 'AXCheckBox') {
    if (typeof checked !== 'boolean') throw Error('CAPTURE_FAILED');
    evidence.checked = checked;
  }
  const action = role === 'AXButton' ? 'press' : 'set_checked';
  return {evidence, reference: enabled ? {action, query, token: controlToken} : null};
}

export function controlReceipt(command, result) {
  if (command.action === 'point') {
    if (result.indicated !== true || result.executed !== false) throw Error('NATIVE_HELPER_FAILED');
    return {indicated: true, executed: false, verified: false};
  }
  if (command.action === 'press') {
    if (result.executed !== true) throw Error('NATIVE_HELPER_FAILED');
    return {executed: true, verified: false};
  }
  const {executed, checked} = result;
  const verified = result.verified === true && checked === command.checked;
  if (typeof executed !== 'boolean' || (!executed && !verified)) throw Error('NATIVE_HELPER_FAILED');
  return {executed, verified, ...(typeof checked === 'boolean' && {checked})};
}
