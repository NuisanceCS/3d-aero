// Separate parts on a model, such as a wing: which way round they go, where they start, and which spot worked best.
// Positions are in the car's own frame, in metres: x backwards from its middle, y to the side, z up from its underside.

const mul = (a, b) => a.map(r => b[0].map((_, j) => r.reduce((s, x, k) => s + x * b[k][j], 0)));
const turn = (m, p) => m.map(r => r[0] * p[0] + r[1] * p[1] + r[2] * p[2]);
export const UNITS = [0.001, 0.01, 0.0254, 0.3048, 1];

/** Size of a part once turned, in its file's units. */
export function sizeOf(pos, rot) {
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < pos.length; i += 3) {
    const p = turn(rot, [pos[i], pos[i + 1], pos[i + 2]]);
    for (let k = 0; k < 3; k++) { lo[k] = Math.min(lo[k], p[k]); hi[k] = Math.max(hi[k], p[k]); }
  }
  return { lo, hi, size: hi.map((h, k) => h - lo[k]) };
}

/** Rotation with the tail raised by some degrees, which makes a wing push down harder. */
export function tailUp(deg) {
  const a = deg * Math.PI / 180;
  return [[Math.cos(a), 0, -Math.sin(a)], [0, 1, 0], [Math.sin(a), 0, Math.cos(a)]];
}
export const partTurn = p => mul(tailUp(p.angle), p.rot);

/** Lay a part down the way a wing goes: widest across the car, thinnest up, blunt edge first, hollow side up. */
export function guessTurn(pos, idx) {
  const s = sizeOf(pos, [[1, 0, 0], [0, 1, 0], [0, 0, 1]]).size, order = [0, 1, 2].sort((a, b) => s[b] - s[a]);
  const [across, along, up] = order, row = (k, v) => [0, 1, 2].map(j => j === k ? v : 0);
  let rot = [row(along, 1), row(across, 1), row(up, 1)];
  const det = rot[0][0] * (rot[1][1] * rot[2][2] - rot[1][2] * rot[2][1]) - rot[0][1] * (rot[1][0] * rot[2][2] - rot[1][2] * rot[2][0]) + rot[0][2] * (rot[1][0] * rot[2][1] - rot[1][1] * rot[2][0]);
  if (det < 0) rot[1] = rot[1].map(x => -x);
  // Outline of its middle, leaving out end plates
  const { lo, size } = sizeOf(pos, rot), N = 24, top = new Array(N).fill(-Infinity), low = new Array(N).fill(Infinity);
  for (let t = 0; t < idx.length; t += 3) {
    const [a, b, c] = [0, 1, 2].map(j => turn(rot, [0, 1, 2].map(k => pos[idx[t + j] * 3 + k])));
    for (let i = 0; i <= 8; i++) for (let j = 0; j <= 8 - i; j++) {
      const u = i / 8, v = j / 8, p = a.map((x, k) => x + u * (b[k] - x) + v * (c[k] - x));
      if (Math.abs((p[1] - lo[1]) / size[1] - 0.5) > 0.3) continue;
      const q = Math.min(N - 1, Math.max(0, Math.floor((p[0] - lo[0]) / size[0] * N)));
      top[q] = Math.max(top[q], p[2]); low[q] = Math.min(low[q], p[2]);
    }
  }
  const seen = top.map((h, i) => i).filter(i => top[i] > -Infinity);
  if (seen.length < 6) return rot;
  const first = seen[0], last = seen[seen.length - 1], thick = i => top[i] - low[i], mid = i => (top[i] + low[i]) / 2;
  let blunt = 0, all = 0, bow = 0;
  for (const i of seen) {
    const t = (i - first) / (last - first);
    all += thick(i); blunt += thick(i) * t;
    bow += mid(i) - (mid(first) * (1 - t) + mid(last) * t);
  }
  if (all && blunt / all > 0.52) rot = mul([[-1, 0, 0], [0, -1, 0], [0, 0, 1]], rot);
  if (bow / seen.length > 0.006 * size[0]) rot = mul([[1, 0, 0], [0, -1, 0], [0, 0, -1]], rot);
  return rot;
}

/** The unit that makes a part's width believable on this car. */
export function guessScale(width, unit, carWidth, known) {
  const w = width * unit / carWidth;
  if (known || (w > 0.05 && w < 1.6)) return unit;
  const off = u => Math.abs(Math.log(width * u / (0.75 * carWidth)));
  return UNITS.reduce((a, b) => off(b) < off(a) ? b : a);
}

/** True if a part drawn in the same file space as the car already sits on it: near its outside, not at the file's zero. */
export function drawnInPlace(at, size, mid, car) {
  const far = Math.hypot(...mid) > 0.05 * Math.hypot(...car);
  const rel = [at[0] / car[0], at[1] / car[1], at[2] / car[2] - 0.5].map(Math.abs);
  return far && rel.every(x => x < 0.7) && rel.some(x => x > 0.33) && size.every((s, k) => s < 1.3 * car[k]);
}

/** Offsets either side of the middle: 3 tries 50 apart are -50, 0, 50. */
export const spread = (count, step) => Array.from({ length: count }, (_, i) => (i - (count - 1) / 2) * step);

export const GOALS = {
  down: ['Most downforce', s => s.down],
  rear: ['Most on the rear wheels', s => s.rear],
  front: ['Most on the front wheels', s => s.front],
  save: ['Least drag', s => -s.drag],
  worth: ['Most downforce for its drag', s => s.worth],
};
/** What a spot changed compared with the test without the part. Each test: { drag, lift, front, rear, dragOff, liftOff }, lift upwards, the Offs how much it still moved. */
export function change(t, bare) {
  const mesh = 0.01 * Math.abs(bare.drag);        // two tests never agree better than about this, because their cells differ
  const dragOff = Math.hypot(t.dragOff, bare.dragOff, mesh), downOff = Math.hypot(t.liftOff, bare.liftOff, mesh);
  const drag = t.drag - bare.drag, down = bare.lift - t.lift;
  return { drag, down, dragOff, downOff, front: bare.front - t.front, rear: bare.rear - t.rear,
    worth: down / Math.max(drag, dragOff) };      // hardly any drag isn't none
}
/** Best first. tie: too close to the best one to call. */
export function rank(list, goal) {
  const get = GOALS[goal][1], out = [...list].sort((a, b) => get(b) - get(a)), best = out[0];
  return out.map((s, i) => {
    const off = q => goal === 'save' ? q.dragOff : goal === 'worth' ? Math.abs(q.worth) * Math.hypot(q.downOff / Math.max(1e-9, Math.abs(q.down)), q.dragOff / Math.max(Math.abs(q.drag), q.dragOff, 1e-9)) : q.downOff;
    return { ...s, tie: i > 0 && get(best) - get(s) < Math.hypot(off(best), off(s)) };
  });
}
