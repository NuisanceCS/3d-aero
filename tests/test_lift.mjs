// Wings in the live wind: is their shape read right? node tests/test_lift.mjs
import { slice, wingRows, wingPush, lifts } from '../app/static/lift.js';
let bad = 0;
const truth = (name, ok, say = '') => { console.log(ok ? 'ok  ' : 'FAIL', name, say); if (!ok) bad++; };
const near = (a, b, d) => Math.abs(a - b) <= d, deg = Math.PI / 180;
/** A straight wing: camber (share of the chord, up), thickness, tail up by some degrees. */
function wing({ camber = 0, thick = 0.12, up = 0, chord = 0.25, span = 1.4, at = [0, 0, 1] }) {
  const n = 40, X = Array.from({ length: n }, (_, i) => (1 - Math.cos(Math.PI * i / (n - 1))) / 2);
  const half = x => 5 * thick * (0.2969 * Math.sqrt(x) - 0.126 * x - 0.3516 * x * x + 0.2843 * x ** 3 - 0.1036 * x ** 4);
  const mid = x => camber * (x < 0.4 ? (0.8 * x - x * x) / 0.16 : (0.2 + 0.8 * x - x * x) / 0.36);
  const loop = [...X.map(x => [x, mid(x) + half(x)]), ...X.slice(1, -1).reverse().map(x => [x, mid(x) - half(x)])]
    .map(([x, z]) => { x = (x - 0.5) * chord; z *= chord; const a = up * deg; return [x * Math.cos(a) - z * Math.sin(a) + at[0], x * Math.sin(a) + z * Math.cos(a) + at[2]]; });
  const t = [];
  loop.forEach((p, i) => { const q = loop[(i + 1) % loop.length], [a, b] = [-span / 2 + at[1], span / 2 + at[1]];
    t.push(p[0], a, p[1], q[0], a, q[1], q[0], b, q[1], p[0], a, p[1], q[0], b, q[1], p[0], b, p[1]); });
  return Float32Array.from(t);
}
const flat = slice(wing({}), 0.01);
truth('a symmetric level wing has no lift at zero', near(flat.lean, 0, 0.003), (flat.lean / deg).toFixed(2));
truth('its size is right', near(flat.chord, 0.25, 0.002) && near(flat.thick, 0.03, 0.001) && near(flat.at[0], -0.0625, 0.002));
const curved = slice(wing({ camber: 0.06 }), 0.01);
truth('a curved one lifts by the angle theory gives (6.2 degrees)', near(-curved.lean / deg, 6.2, 0.4), (-curved.lean / deg).toFixed(2));
const rear = slice(wing({ camber: -0.06, up: 5 }), 0.01), force = s => lifts(-s.lean).lift;
truth('a rear wing with its tail up pushes down', force(rear) < -0.8 && near(rear.lean / deg, 11.2, 0.6), force(rear).toFixed(2));
truth('and an aircraft wing lifts', force(curved) > 0.5, force(curved).toFixed(2));
truth('lift grows with angle, then stalls', lifts(0.2).lift > lifts(0.1).lift && lifts(0.6).lift < lifts(0.26).lift && lifts(0.6).drag > 0.3);
const lay = { dx: 0.055, dims: [80, 60, 50], origin: [-2, -1.6, -0.0275] };
const R = wingRows(wing({ camber: -0.06 }), lay);
truth('one slice per row across the whole wing', R && near(R.reduce((s, r) => s + r.wide, 0) * lay.dx, 1.4, 0.01), R?.length);
truth('a thick block is not a wing', !wingRows(wing({ thick: 0.6, chord: 0.5 }), lay));
truth('nor is a wing thick enough to be a wall', !wingRows(wing({ thick: 0.2, chord: 1, span: 3 }), { ...lay, dx: 0.03 }));
truth('nor is a stubby plate', !wingRows(wing({ thick: 0.05, span: 0.3 }), lay));
const { rows, cells, done } = wingPush([R], lay, () => false);
truth('all of the push reaches the air', done.length === 1 && rows.every(([f, n]) => near(cells.slice(f, f + n).reduce((s, c) => s + c[1], 0), 1, 1e-6)));
truth('no cell is pushed twice', new Set(cells.map(c => c[0])).size === cells.length);
truth('a wing buried in the model is left as a wall', wingPush([R], lay, c => Math.floor(c / 4800) * lay.dx < 1.02).done.length === 0);
console.log(bad ? '\nFAILED' : '\nALL PASSED'); process.exit(bad ? 1 : 0);
