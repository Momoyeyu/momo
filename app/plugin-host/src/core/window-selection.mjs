// One private continuation for a verified edit. The model gets only booleans
// and a fresh, ordinary observation version. No field contents, lengths,
// offsets, application identifiers or reusable signatures leave this host.
const modes = ['all','start','end','extend_start','extend_end','collapse_start','collapse_end'];
const stamp = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);

export function validateSelection(command) {
  if (!modes.includes(command.mode)) throw Error('ACTION_DENIED');
}

export class WindowSelection {
  #current;
  #next;
  #edited = new Set();

  constructor(traversal=false) { this.traversal=traversal; }

  observe(view, status, proof, geometry) {
    const eligible = view === 'status' && status.view === 'status' &&
      status.appFrontmost === true && status.windowFocused === true &&
      !['background','unavailable'].includes(status.focusStatus) &&
      proof?.ready === true && stamp(proof.focus) && stamp(proof.context) && stamp(proof.activity) &&
      stamp(proof.editor) && Number.isInteger(proof.moves) && proof.moves >= 0 && proof.moves <= 0xffffffff &&
      typeof geometry === 'string' && geometry.length > 0;
    const field = this.traversal && stamp(proof?.field) ? proof.field : undefined;
    const next = this.#next;
    this.#current = undefined;
    if (next) {
      if (!eligible || !next.editor || Date.now() < next.at || Date.now()-next.at > 15000 ||
          next.geometry !== geometry || next.context !== proof.context) this.#refuse('FOCUS_CHANGED');
      if (next.activity !== proof.activity || ((proof.moves-next.moves) >>> 0) >= 3)
        this.#refuse('USER_TAKEOVER');
      if (next.step==='select') {
        // A page can redirect Tab to a different eligible editor. Require
        // the neighbour identified before the key, and reject cycles.
        if (!field || field!==next.destination || proof.focus!==next.destinationFocus ||
            next.focus===proof.focus || this.#edited.has(field))
          this.#refuse('FOCUS_CHANGED');
      } else if (next.focus!==proof.focus || next.editor!==proof.editor || next.field!==field) {
        this.#refuse('FOCUS_CHANGED');
      }
      if (next.step) status.fieldStep=next.step;
    }
    if (eligible) {
      const {focus,context,editor,activity,moves} = proof;
      this.#current = {geometry,focus,context,editor,activity,moves,field};
      return true;
    }
    return false;
  }

  #refuse(reason) {
    this.#next = {blocked:true};
    this.#current = undefined;
    throw Error(reason);
  }

  begin(input) {
    const selecting = input.action === 'select_text';
    if (input.continueField && this.#next?.step!=='replace') this.#refuse('ACTION_DENIED');
    if (!selecting && !this.#next) return;
    if (this.#next?.blocked || !this.#current || this.#current.editor !== input.inputProof?.editor)
      this.#refuse('FOCUS_CHANGED');
    if (this.#next && (Date.now() < this.#next.at || Date.now()-this.#next.at > 15000))
      this.#refuse('STALE_OBSERVATION');
    if (this.#next?.step==='navigate') {
      if (input.action!=='key' || !['tab','shiftTab'].includes(input.key)) this.#refuse('ACTION_DENIED');
      input.fieldNavigation=true;
    } else if (selecting) {
      if (this.#next?.step==='select' && input.mode!=='all') this.#refuse('ACTION_DENIED');
      validateSelection(input);
    } else {
      if (this.#next?.step==='select' || input.action!=='type') this.#refuse('ACTION_DENIED');
      input.replaceSelection = true;
    }
    // Any failed dispatch, late reply or malformed result now requires a
    // fresh binding instead of silently falling back to unrestricted typing.
    this.#next = {blocked:true};
  }

  finish(input, result, at, destination) {
    if (input.action === 'select_text') {
      const {editorStamp, verified, executed, selected} = result;
      if (!this.#current || !stamp(editorStamp) || verified !== true ||
          typeof selected !== 'boolean' || typeof executed !== 'boolean' ||
          (selected && !['all','extend_start','extend_end'].includes(input.mode)) ||
          executed !== (editorStamp !== this.#current.editor))
        this.#refuse('SELECTION_UNCONFIRMED');
      const step = this.#current.field && input.mode==='all' ? 'replace' : undefined;
      this.#next = {...this.#current, editor:editorStamp, at, step};
      this.#current = undefined;
      return {verified:true,executed,selected};
    }
    if (input.replaceSelection === true) {
      if (result.executed !== true) this.#refuse('SELECTION_UNCONFIRMED');
      if (input.continueField) {
        if (!this.#current.field || !stamp(result.editorStamp)) this.#refuse('SELECTION_UNCONFIRMED');
        this.#edited.add(this.#current.field);
        this.#next={...this.#current,editor:result.editorStamp,at,step:'navigate'};
        this.#current=undefined;
        return {executed:true,verified:false};
      }
      this.#next = this.#current = undefined;
      return {executed:true,verified:false};
    }
    if (input.fieldNavigation) {
      if (result.executed!==true || !stamp(destination?.field) || !stamp(destination?.focus))
        this.#refuse('SELECTION_UNCONFIRMED');
      this.#next={...this.#current,at,step:'select',destination:destination.field,destinationFocus:destination.focus};
      this.#current=undefined;
      return {executed:true,verified:false};
    }
    return undefined;
  }
}
