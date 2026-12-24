// Wheels: finding where they go, building simple ones, and telling which part of a model is a wheel.
//
// Car frame: nose at -x, z up, x = 0 and y = 0 in the middle of the body, z = 0 at its lowest point. Metres.

/** Outline of a wheel from hub to hub: share of the radius, share of the width. The drag test uses the same. */
const PROFILE = [[0, -0.5], [0.9, -0.5], [1, -0.36], [1, 0.36], [0.9, 0.5], [0, 0.5]];
const AROUND = 48;

/** Lowest point of the car's flanks along its length, in 160 steps. */
function flank(pos, idx, size) {
  const n = 160, low = new Float32Array(n).fill(Infinity), [L, W] = size, step = L / n;
  const p = i => [pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2]];
  for (let t = 0; t < idx.length; t += 3) {
    const a = p(idx[t]), b = p(idx[t + 1]), c = p(idx[t + 2]);
    const big = Math.max(...[0, 1, 2].map(k => Math.max(a[k], b[k], c[k]) - Math.min(a[k], b[k], c[k])));
    const m = Math.min(200, Math.ceil(big / step) + 1);
    for (let i = 0; i <= m; i++) for (let j = 0; j <= m - i; j++) {
      const u = i / m, v = j / m, q = [0, 1, 2].map(k => a[k] + (b[k] - a[k]) * u + (c[k] - a[k]) * v);
      if (Math.abs(q[1]) < 0.36 * W || Math.abs(q[1]) > 0.49 * W) continue;
      const k = Math.min(n - 1, Math.max(0, Math.floor((q[0] + L / 2) / step)));
      if (q[2] < low[k]) low[k] = q[2];
    }
  }
  return low;
}
/** Longest stretch between two shares of the length where the test holds: start and end, in metres from the middle. */
function stretch(low, L, from, to, test) {
  const n = low.length;
  let best = null, start = -1;
  for (let k = Math.floor(from * n); k <= Math.floor(to * n); k++) {
    const on = k < Math.floor(to * n) && test(low[k]);
    if (on && start < 0) start = k;
    if (!on && start >= 0) { if (!best || k - start > best[1] - best[0]) best = [start, k]; start = -1; }
  }
  return best && { a: best[0] / n * L - L / 2, b: best[1] / n * L - L / 2, top: Math.max(...low.slice(best[0], best[1]).filter(Number.isFinite), 0) };
}

/** Work out wheel sizes and places. own: the model has wheels already, so find those instead of empty arches. */
export function guessWheels(pos, idx, size, own) {
  const [L, W, H] = size, low = flank(pos, idx, size);
  const usual = { front: -0.31 * L, rear: 0.29 * L, d: 0.145 * L, width: 0.05 * L, inset: 0.01 * L, lift: 0, sure: false };
  const mid = [...low.slice(64, 96)].filter(Number.isFinite).sort((a, b) => a - b), sill = mid[mid.length >> 1] ?? 0;
  const find = test => [stretch(low, L, 0.04, 0.45, test), stretch(low, L, 0.55, 0.97, test)];
  if (own) {
    const h = Math.max(0.03 * H, sill * 0.5), s = find(z => z < h);
    if (!s[0] || !s[1] || sill < 0.03 * H) return usual;
    const r = s.map(o => { const c = (o.b - o.a) / 2; return (c * c + h * h) / (2 * h); });
    const d = Math.min(0.2 * L, Math.max(0.1 * L, r[0] + r[1]));
    return { ...usual, front: (s[0].a + s[0].b) / 2, rear: (s[1].a + s[1].b) / 2, d, inset: 0, width: 0.07 * L, sure: true };
  }
  const s = find(z => z > sill + 0.12 * H);
  if (!s[0] || !s[1]) return usual;
  const wide = s.map(o => o.b - o.a);
  if (Math.min(...wide) < 0.08 * L || Math.max(...wide) > 0.3 * L) return usual;
  const R = Math.min(...wide) / 2, r = 0.9 * R, axle = Math.min(...s.map(o => o.top)) - R;
  return { ...usual, front: (s[0].a + s[0].b) / 2, rear: (s[1].a + s[1].b) / 2, d: 2 * r, lift: Math.max(0, r - axle), sure: true };
}

/** Where the four wheels are in the world. at: car frame to world. */
export function placeWheels(o, size, at, yaw) {
  const r = o.d / 2, y = size[1] / 2 - o.inset - o.width / 2, axis = [-Math.sin(yaw), Math.cos(yaw), 0];
  return [o.front, o.rear].flatMap(x => [-1, 1].map(s => {
    const c = at([x, s * y, r]);
    return { c: [c[0], c[1], r], axis, r, w: o.width };
  }));
}

/** Closed mesh of one wheel. */
export function wheelMesh({ c, axis, r, w }) {
  const pos = [], idx = [], m = PROFILE.length;
  for (const [q, h] of PROFILE) for (let k = 0; k < AROUND; k++) {
    const t = k / AROUND * 2 * Math.PI, u = q * r * Math.cos(t), v = q * r * Math.sin(t);
    pos.push(c[0] + axis[1] * u + axis[0] * h * w, c[1] - axis[0] * u + axis[1] * h * w, c[2] + v);
  }
  for (let j = 0; j < m - 1; j++) for (let k = 0; k < AROUND; k++) {
    const a = j * AROUND + k, b = j * AROUND + (k + 1) % AROUND, d = a + AROUND, e = b + AROUND;
    if (j > 0) idx.push(a, d, b);              // the first and last rings are single points
    if (j < m - 2) idx.push(b, d, e);
  }
  return { pos, idx };
}

/** Which wheel a triangle belongs to, or -1: all of it has to be inside that wheel's cylinder. */
export function ownerOf(wheels, tri) {
  return wheels.findIndex(({ c, axis, r, w }) => tri.every(p => {
    const d = [p[0] - c[0], p[1] - c[1], p[2] - c[2]], along = d[0] * axis[0] + d[1] * axis[1];
    return Math.abs(along) < w * 0.55 && Math.hypot(d[0] - along * axis[0], d[1] - along * axis[1], d[2]) < r * 1.04;
  }));
}
