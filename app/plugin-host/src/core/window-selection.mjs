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

  observe(view, status, proof, geometry) {
    const eligible = view === 'status' && status.view === 'status' &&
      status.appFrontmost === true && status.windowFocused === true &&
      !['background','unavailable'].includes(status.focusStatus) &&
      proof?.ready === true && stamp(proof.focus) && stamp(proof.context) && stamp(proof.activity) &&
      stamp(proof.editor) && Number.isInteger(proof.moves) && proof.moves >= 0 && proof.moves <= 0xffffffff &&
      typeof geometry === 'string' && geometry.length > 0;
    const next = this.#next;
    this.#current = undefined;
    if (next) {
      if (!eligible || !next.editor || Date.now() < next.at || Date.now()-next.at > 15000 ||
          next.geometry !== geometry || next.focus !== proof.focus || next.context !== proof.context ||
          next.editor !== proof.editor) this.#refuse('FOCUS_CHANGED');
      if (next.activity !== proof.activity || ((proof.moves-next.moves) >>> 0) >= 3)
        this.#refuse('USER_TAKEOVER');
    }
    if (eligible) {
      const {focus,context,editor,activity,moves} = proof;
      this.#current = {geometry,focus,context,editor,activity,moves};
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
    if (!selecting && !this.#next) return;
    if (this.#next?.blocked || !this.#current || this.#current.editor !== input.inputProof?.editor)
      this.#refuse('FOCUS_CHANGED');
    if (this.#next && (Date.now() < this.#next.at || Date.now()-this.#next.at > 15000))
      this.#refuse('STALE_OBSERVATION');
    if (!selecting && input.action !== 'type') this.#refuse('ACTION_DENIED');
    if (selecting) validateSelection(input);
    else input.replaceSelection = true;
    // Any failed dispatch, late reply or malformed result now requires a
    // fresh binding instead of silently falling back to unrestricted typing.
    this.#next = {blocked:true};
  }

  finish(input, result, at) {
    if (input.action === 'select_text') {
      const {editorStamp, verified, executed, selected} = result;
      if (!this.#current || !stamp(editorStamp) || verified !== true ||
          typeof selected !== 'boolean' || typeof executed !== 'boolean' ||
          (selected && !['all','extend_start','extend_end'].includes(input.mode)) ||
          executed !== (editorStamp !== this.#current.editor))
        this.#refuse('SELECTION_UNCONFIRMED');
      this.#next = {...this.#current, editor:editorStamp, at};
      this.#current = undefined;
      return {verified:true,executed,selected};
    }
    if (input.replaceSelection === true) {
      if (result.executed !== true) this.#refuse('SELECTION_UNCONFIRMED');
      this.#next = this.#current = undefined;
    }
    return undefined;
  }
}
