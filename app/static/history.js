// Undo and redo. Remembers whole states as text, so nothing that's undone can be half undone.
export class History {
  constructor(most = 200) { this.most = most; this.start(null); }
  /** Forget everything and begin from this state. */
  start(now) { this.now = now; this.past = []; this.future = []; }
  /** Note a new state. Nothing happens if it's the same as the last one. */
  note(state) {
    if (this.now === null) { this.now = state; return false; }
    if (state === this.now) return false;
    this.past.push(this.now);
    if (this.past.length > this.most) this.past.shift();
    this.now = state; this.future = [];
    return true;
  }
  /** One step back, or forward again. Answers the state to go to, or null at the end. */
  back() { return this.step(this.past, this.future); }
  forward() { return this.step(this.future, this.past); }
  step(from, to) {
    if (!from.length) return null;
    to.push(this.now);
    return this.now = from.pop();
  }
}
