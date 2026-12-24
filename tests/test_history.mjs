// Undo and redo. node tests/test_history.mjs
import { History } from '../app/static/history.js';
let bad = 0;
const truth = (name, ok) => { console.log(ok ? 'ok  ' : 'FAIL', name); if (!ok) bad++; };
const h = new History(3);
truth('nothing to undo at first', h.back() === null && h.forward() === null);
h.start('a'); h.note('b'); h.note('b'); h.note('c');
truth('one step back per change', h.back() === 'b' && h.back() === 'a' && h.back() === null);
truth('and forward again', h.forward() === 'b' && h.forward() === 'c' && h.forward() === null);
h.back(); h.note('d');
truth('a new change drops what was undone', h.forward() === null && h.back() === 'b');
h.start('0'); for (const x of '12345') h.note(x);
truth('only the newest steps are kept', h.back() === '4' && h.back() === '3' && h.back() === '2' && h.back() === null);
console.log(bad ? '\nFAILED' : '\nALL PASSED'); process.exit(bad ? 1 : 0);
