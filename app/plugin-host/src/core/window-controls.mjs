import {validateSelection} from './window-selection.mjs';

// Named controls are bound to a single published window observation. Neither
// the lookup text nor the helper's identity hash may come from an action.
const misses = new Set(['missing', 'ambiguous', 'unavailable']);
const gestures = {double_click:['x','y'], right_click:['x','y'], hover:['x','y'], drag:['x','y','toX','toY']};
export const isPointerGesture = action => typeof action === 'string' && Object.hasOwn(gestures, action);
const fields = {
  ...gestures,
  select_text: ['mode'],
  click: ['x', 'y'], scroll: ['x', 'y', 'delta'], type: ['text'],
  key: ['key'], focus: [], press: [], point: [], set_checked: ['checked'],
};

// Every chord is a single named stroke. No model-selected modifier flags,
// independent down/up events or arbitrary key codes cross the helper boundary.
const desktopKeys = new Set([
  'enter', 'tab', 'shiftTab', 'escape', 'backspace', 'delete', 'left', 'right', 'up', 'down',
  'home', 'end', 'pageUp', 'pageDown', 'address', 'back', 'forward', 'reload',
]);

// A single open polyline. Copy the strict wire fields before any asynchronous
// check so the caller cannot change a later vertex or insert a drawing opcode.
function guidePath(command) {
  if (!Array.isArray(command.points) || command.points.length < 2 || command.points.length > 6 ||
      Object.keys(command).length !== 3 || !['action','shape','points'].every(k=>Object.hasOwn(command,k)))
    throw Error('ACTION_DENIED');
  const points = Array.from(command.points, point => {
    if (!point || typeof point !== 'object' || Array.isArray(point) || Object.keys(point).length !== 2 ||
        !Object.hasOwn(point,'x') || !Object.hasOwn(point,'y')) throw Error('ACTION_DENIED');
    const {x,y} = point;
    if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0) throw Error('INVALID_COORDINATE');
    return {x,y};
  });
  let length = 0;
  for (let i = 1; i < points.length; i++) {
    const step = Math.hypot(points[i].x-points[i-1].x, points[i].y-points[i-1].y);
    length += step;
    if (step < 18 || length > 480) throw Error('INVALID_COORDINATE');
  }
  return {action:'guide',shape:'path',points};
}

// No custom paths, text, colour, timing or screen positions. The host sees
// logical points relative to the approved window.
function guideCommand(command, canGuidePath) {
  const {shape, x, y, width, height} = command;
  if (shape === 'path') {
    if (!canGuidePath) throw Error('ACTION_DENIED');
    return guidePath(command);
  }
  const box = shape === 'box';
  const keys = box ? ['action','shape','x','y','width','height'] : ['action','shape','x','y'];
  if (!['circle','arrow','box'].includes(shape) || Object.keys(command).length !== keys.length ||
      !keys.every(k => Object.hasOwn(command, k))) throw Error('ACTION_DENIED');
  if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0 ||
      (box && (![width,height].every(n => Number.isFinite(n) && n >= 4 && n <= 320) ||
               width * height > 49152))) throw Error('INVALID_COORDINATE');
  return command;
}

export function desktopCommand(command, reference, canPoint, canGuide, canPointer, canSelect, canGuidePath,
                               canHorizontalScroll=false, canTraverse=false) {
  const action = command?.action;
  if (action === 'guide') {
    if (!canGuide || reference) throw Error('ACTION_DENIED');
    return guideCommand(command, canGuidePath);
  }
  if (typeof action !== 'string' || !Object.hasOwn(fields, action)) throw Error('ACTION_DENIED');
  let keys = fields[action];
  if (action==='scroll' && canHorizontalScroll && Object.hasOwn(command,'axis')) keys=[...keys,'axis'];
  if (action==='type' && canSelect && canTraverse && Object.hasOwn(command,'continueField')) {
    if (command.continueField!==true) throw Error('ACTION_DENIED');
    keys=[...keys,'continueField'];
  }
  if (Object.keys(command).some(key => key !== 'action' && !keys.includes(key)) ||
      keys.some(key => !Object.hasOwn(command, key))) throw Error('ACTION_DENIED');
  if (action === 'point' && !canPoint) throw Error('ACTION_DENIED');
  if (action === 'press' || action === 'set_checked' || action === 'point') {
    if (!reference) throw Error('STALE_OBSERVATION');
    if ((action !== 'point' && reference.action !== action) || (action === 'set_checked' && typeof command.checked !== 'boolean'))
      throw Error('ACTION_DENIED');
    return {...command, query: reference.query, controlToken: reference.token};
  }
  if (reference) throw Error('STALE_OBSERVATION');
  if (action === 'scroll') {
    const {x,y,delta} = command;
    const axis = Object.hasOwn(command,'axis') ? command.axis : 'vertical';
    if (!['vertical','horizontal'].includes(axis) ||
        !Number.isSafeInteger(delta) || !delta || Math.abs(delta)>768) throw Error('INVALID_SCROLL');
    return {action,x,y,delta,...(axis==='horizontal' && {axis})};
  }
  if (action === 'key') {
    const {key} = command;
    if (!desktopKeys.has(key)) throw Error('ACTION_DENIED');
    return {action,key};
  }
  if (action === 'select_text') {
    if (!canSelect) throw Error('ACTION_DENIED');
    validateSelection(command);
  }
  if (isPointerGesture(action)) {
    if (!canPointer) throw Error('ACTION_DENIED');
    if (gestures[action].some(k => !Number.isFinite(command[k]) || command[k] < 0)) throw Error('INVALID_COORDINATE');
    if (action === 'drag') {
      const length = Math.hypot(command.toX-command.x, command.toY-command.y);
      if (length < 6 || length > 480) throw Error('INVALID_COORDINATE');
    }
  }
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
  if (command.action === 'point' || command.action === 'guide') {
    if (result.indicated !== true || result.executed !== false) throw Error('NATIVE_HELPER_FAILED');
    return {indicated: true, executed: false, verified: false};
  }
  if (command.action === 'press' || isPointerGesture(command.action)) {
    if (result.executed !== true) throw Error('NATIVE_HELPER_FAILED');
    return {executed: true, verified: false};
  }
  const {executed, checked} = result;
  const verified = result.verified === true && checked === command.checked;
  if (typeof executed !== 'boolean' || (!executed && !verified)) throw Error('NATIVE_HELPER_FAILED');
  return {executed, verified, ...(typeof checked === 'boolean' && {checked})};
}
