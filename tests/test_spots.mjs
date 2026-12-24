// Part placement and ranking. node tests/test_spots.mjs
import * as P from '../app/static/parts.js';
let bad = 0;
const truth = (name, ok, say = '') => { console.log(ok ? 'ok  ' : 'FAIL', name, say); if (!ok) bad++; };
// A cambered blade: blunt edge at -x, bulging down, 1.4 wide
const pos = [], idx = [], N = 30, prof = [];
for (let i = 0; i < N; i++) { const x = i / (N - 1); prof.push([x, 0.6 * (0.2969 * Math.sqrt(x) - 0.126 * x - 0.3516 * x * x + 0.2843 * x ** 3 - 0.1015 * x ** 4), -0.06 * 4 * x * (1 - x)]); }
for (const y of [-0.7, 0.7]) for (const s of [1, -1]) for (const [x, t, m] of prof) pos.push(0.25 * (x - 0.5), y, 0.25 * (m + s * t));
for (const s of [0, N]) for (let i = 0; i + 1 < N; i++) { const a = s + i, b = a + 1, c = a + 2 * N, d = b + 2 * N; idx.push(a, b, c, b, d, c); }
const same = R => { const q = P.sizeOf(pos, R); return q; };
const turns = { 'as is': [[1, 0, 0], [0, 1, 0], [0, 0, 1]], 'backwards': [[-1, 0, 0], [0, -1, 0], [0, 0, 1]], 'upside down': [[1, 0, 0], [0, -1, 0], [0, 0, -1]], 'on its side': [[0, 1, 0], [0, 0, 1], [1, 0, 0]] };
for (const [name, R] of Object.entries(turns)) {
  const p = []; for (let i = 0; i < pos.length; i += 3) p.push(...R.map(r => r[0] * pos[i] + r[1] * pos[i + 1] + r[2] * pos[i + 2]));
  const G = P.guessTurn(p, idx), back = []; for (let i = 0; i < p.length; i += 3) back.push(...G.map(r => r[0] * p[i] + r[1] * p[i + 1] + r[2] * p[i + 2]));
  const err = Math.max(...back.map((x, i) => i % 3 === 1 ? Math.abs(Math.abs(x) - 0.7) : Math.abs(x - pos[i])));
  truth(`a wing drawn ${name} is laid down right`, err < 1e-9, err.toExponential(1));
}
truth('raising the tail raises the tail', P.tailUp(10)[2][0] > 0);
truth('a wing 1400 wide is in mm', P.guessScale(1400, 1, 1.8) === 0.001);
truth('  a believable one is left alone', P.guessScale(1.4, 1, 1.8) === 1);
truth('a part drawn on the car stays there', P.drawnInPlace([2.1, 0, 1.2], [.3, 1.4, .1], [2.1, 0, 1.2], [4.4, 1.8, 1.3]));
truth('  one drawn at zero does not', !P.drawnInPlace([0, 0, .65], [.3, 1.4, .1], [0, 0, 0], [4.4, 1.8, 1.3]));
truth('three spots 50 apart', P.spread(3, 50).join() === '-50,0,50' && P.spread(1, 50).join() === '0');
const bare = { drag: 280, lift: -10, front: -80, rear: 70, dragOff: 2, liftOff: 3 };
const t = (down, drag, off = 2) => ({ ...P.change({ drag: 280 + drag, lift: -10 - down, front: -80 + .2 * down, rear: 70 - 1.2 * down, dragOff: 2, liftOff: off }, bare), n: down });
const spots = [t(100, 10), t(160, 40), t(158, 20), t(60, 1)];
truth('a wing adds what it adds', Math.abs(spots[0].down - 100) < 1e-9 && Math.abs(spots[0].rear - 120) < 1e-9 && Math.abs(spots[0].front + 20) < 1e-9);
let r = P.rank(spots, 'down');
truth('most downforce first', r.map(s => s.n).join() === '160,158,100,60');
truth('  and a near miss is called a tie', r[1].tie && !r[2].tie && !r[0].tie);
truth('least drag first', P.rank(spots, 'save')[0].n === 60);
truth('almost no drag is not free', Number.isFinite(t(60, -1).worth) && t(60, -1).worth <= 60 / 2.8 + 1e-9);
console.log(bad ? '\nFAILED' : '\nALL PASSED'); process.exit(bad ? 1 : 0);
