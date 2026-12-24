// Wheels: finding the arches, real tyre sizes, building hollow wheels, and telling which part of a model is a wheel.
//
// Car frame: nose at -x, z up, x = 0 and y = 0 in the middle of the body, z = 0 at its lowest point. Metres.

/** Tyres sold for each wheel size in inches: width in mm / sidewall as % of the width. */
const SOLD = {
  12: '135/80 145/70 145/80 155/70', 13: '155/65 155/70 165/65 175/50 175/60 175/70 185/60 185/70',
  14: '165/65 175/65 185/55 185/60 185/65 185/70 195/60 195/65 205/60', 15: '185/55 185/60 185/65 195/50 195/55 195/60 195/65 205/50 205/60 205/65 215/60 225/50',
  16: '185/55 195/45 195/50 195/55 205/45 205/50 205/55 205/60 215/55 215/60 225/50 225/55 225/60 245/45 245/50',
  17: '205/40 205/45 205/50 215/40 215/45 215/50 215/55 225/45 225/50 225/55 235/40 235/45 235/55 245/40 245/45 255/40 275/40 315/35',
  18: '205/40 215/35 215/40 215/45 225/40 225/45 225/50 235/40 235/45 235/50 235/55 245/35 245/40 245/45 255/35 255/40 255/45 265/35 265/40 275/35 275/40 285/30 285/35 295/30 295/35 315/30 335/30',
  19: '225/35 225/40 225/45 235/35 235/40 235/45 235/50 245/35 245/40 245/45 255/30 255/35 255/40 255/50 265/30 265/35 275/30 275/35 275/40 285/30 285/35 295/30 295/35 305/30 325/30',
  20: '235/35 245/30 245/35 245/40 245/45 255/30 255/35 255/40 255/45 265/30 265/35 265/50 275/30 275/35 275/40 275/45 285/25 285/30 285/35 295/25 295/30 295/35 305/25 305/30 315/35 335/30',
  21: '245/35 255/35 255/40 265/35 265/40 265/45 275/30 275/35 275/45 285/30 295/35 305/30 315/30 325/30',
  22: '265/30 265/35 265/40 275/40 285/30 285/35 285/40 285/45 295/30 305/30 305/40 315/30',
};
const INCH = 0.0254;
export const RIMS = Object.keys(SOLD).map(Number);
export const tyresFor = rim => (SOLD[rim] || '').split(' ').filter(Boolean).map(t => t.split('/').map(Number));
/** Outer diameter of a tyre in metres. */
export const tyreTall = (rim, width, side) => rim * INCH + 2 * width * side / 1e5;

/** The real tyre closest to this height and width. rim: only look at this wheel size. */
export function pickTyre(d, width, rim) {
  let best = null;
  for (const R of rim ? [rim] : RIMS) for (const [w, s] of tyresFor(R)) {
    const D = tyreTall(R, w, s), miss = Math.abs(D - d) / d * 12 + Math.abs(w / 1000 - width) / width * 2 + (rim ? 0 : Math.abs(R * INCH / D - 0.69) * 3);
    if (!best || miss < best.miss) best = { rim: R, tyre: w, side: s, miss };
  }
  return best;
}

/** Edge of the body along its length: lowest point of each flank in 200 steps, and where the widest skin near it is. */
function flank(pos, idx, [L, , H]) {
  const n = 200, low = new Float32Array(n).fill(Infinity), step = L / n, pts = [];
  const p = i => [pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2]];
  let lo = Infinity, hi = -Infinity;                       // mirrors stick out higher up, so leave them out
  for (let i = 0; i < pos.length; i += 3) if (pos[i + 2] < 0.4 * H) { lo = Math.min(lo, pos[i + 1]); hi = Math.max(hi, pos[i + 1]); }
  const mid = (lo + hi) / 2, half = (hi - lo) / 2;
  for (let t = 0; t < idx.length; t += 3) {
    const a = p(idx[t]), b = p(idx[t + 1]), c = p(idx[t + 2]);
    if (Math.max(...[a, b, c].map(q => Math.abs(q[1] - mid))) < 0.78 * half || Math.min(a[2], b[2], c[2]) > 0.75 * H) continue;
    const big = Math.max(...[0, 1, 2].map(k => Math.max(a[k], b[k], c[k]) - Math.min(a[k], b[k], c[k])));
    const m = Math.min(200, Math.ceil(big / step * 1.5) + 1);
    for (let i = 0; i <= m; i++) for (let j = 0; j <= m - i; j++) {
      const u = i / m, v = j / m, q = [0, 1, 2].map(k => a[k] + (b[k] - a[k]) * u + (c[k] - a[k]) * v);
      if (Math.abs(q[1] - mid) < 0.78 * half) continue;
      const k = Math.min(n - 1, Math.max(0, Math.floor((q[0] + L / 2) / step)));
      if (q[2] < low[k]) low[k] = q[2];
      pts.push(q);
    }
  }
  return { low, pts, mid, half };
}
/** Longest stretch between two shares of the length where the test holds, as steps. */
function stretch(low, from, to, test) {
  const n = low.length, end = Math.floor(to * n);
  let best = null, start = -1;
  for (let k = Math.floor(from * n); k <= end; k++) {
    const on = k < end && test(low[k]);
    if (on && start < 0) start = k;
    if (!on && start >= 0) { if (!best || k - start > best[1] - best[0]) best = [start, k]; start = -1; }
  }
  return best;
}
/** Circle through a set of points, by least squares, leaving out the ones that fit worst. */
function circle(pts) {
  let use = pts, c = null;
  for (let pass = 0; pass < 4; pass++) {
    if (use.length < 6) return c;
    const n = use.length, mx = use.reduce((s, p) => s + p[0], 0) / n, mz = use.reduce((s, p) => s + p[1], 0) / n;
    let a = 0, b = 0, d = 0, e = 0, f = 0;
    for (const [X, Z] of use) { const x = X - mx, z = Z - mz, q = x * x + z * z; a += x * x; b += x * z; d += z * z; e += x * q; f += z * q; }
    const D = 2 * (a * d - b * b);
    if (Math.abs(D) < 1e-12) return c;
    const x = (e * d - f * b) / D, z = (a * f - b * e) / D;
    c = { x: x + mx, z: z + mz, r: Math.sqrt(x * x + z * z + (a + d) / n) };
    const miss = p => Math.abs(Math.hypot(p[0] - c.x, p[1] - c.z) - c.r), at = use.map(miss).sort((p, q) => p - q)[Math.floor(n * 0.8)];
    use = pts.filter(p => miss(p) <= Math.max(at, 0.01 * c.r));
  }
  return c;
}

/**
 * Where wheels go. own: the model has wheels already, so find those instead of empty arches.
 * front, rear: axle places along the car. z: axle height on the body. mid: middle of the car. out: half width over the tyres, front and rear.
 */
export function guessWheels(pos, idx, size, own) {
  const [L, W, H] = size, { low, pts, mid, half } = flank(pos, idx, size), n = low.length, x = k => (k + 0.5) / n * L - L / 2;
  const usual = { front: -0.31 * L, rear: 0.29 * L, d: 0.145 * L, width: 0.05 * L, z: 0.0725 * L, mid, out: [half, half], arch: 0, sure: false };
  const sills = [...low.slice(Math.floor(0.42 * n), Math.floor(0.6 * n))].filter(Number.isFinite).sort((a, b) => a - b), sill = sills[sills.length >> 1] ?? 0;
  const find = test => [stretch(low, 0.04, 0.45, test), stretch(low, 0.55, 0.97, test)];
  if (own) {
    const h = Math.max(0.03 * H, sill * 0.5), s = find(z => z < h);
    if (!s[0] || !s[1] || sill < 0.03 * H) return usual;
    const r = s.map(o => { const c = (o[1] - o[0]) / n * L / 2; return (c * c + h * h) / (2 * h); });
    const d = Math.min(0.2 * L, Math.max(0.1 * L, r[0] + r[1])), at = s.map(o => (o[0] + o[1]) / 2 / n * L - L / 2);
    return { ...usual, front: at[0], rear: at[1], d, width: 0.07 * L, z: d / 2, sure: true };
  }
  const s = find(z => z > sill + 0.12 * H);
  if (!s[0] || !s[1]) return usual;
  const c = s.map(o => circle([...low.slice(o[0], o[1])].map((z, i) => [x(o[0] + i), z]).filter(p => Number.isFinite(p[1]))));
  if (c.some((a, i) => !a || a.r < 0.05 * L || a.r > 0.14 * L || a.x < x(s[i][0]) || a.x > x(s[i][1]))) return usual;
  // How far out the bodywork reaches just above each arch, on both sides
  const rim = c.map(a => {
    let l = Infinity, r = -Infinity;
    for (const q of pts) {
      const d = Math.hypot(q[0] - a.x, q[2] - a.z);
      if (Math.abs(q[0] - a.x) < 0.5 * a.r && q[2] > a.z && d > 0.97 * a.r && d < 1.15 * a.r) { l = Math.min(l, q[1]); r = Math.max(r, q[1]); }
    }
    return r > mid && l < mid ? [l, r] : [mid - half, mid + half];
  });
  const middle = (rim[0][0] + rim[0][1] + rim[1][0] + rim[1][1]) / 4, arch = Math.min(c[0].r, c[1].r);
  return { front: c[0].x, rear: c[1].x, d: 1.8 * arch, width: 0.05 * L, z: (c[0].z + c[1].z) / 2, mid: middle,
    out: rim.map(([l, r]) => (r - l) / 2), arch, sure: true };
}

/** Where the four wheels are in the world. at: car frame to world. */
export function placeWheels(o, at, yaw) {
  const axis = [-Math.sin(yaw), Math.cos(yaw), 0];
  return [o.front, o.rear].flatMap((x, k) => [-1, 1].map(s => {
    const c = at([x, o.mid + s * (o.out[k] - o.inset - o.width / 2), o.d / 2]);
    return { c: [c[0], c[1], o.d / 2], axis, r: o.d / 2, w: o.width, rim: o.rim ? o.rim * INCH / 2 : 0, side: s, rear: k };
  }));
}

/** Sizes of the metal part, shared with the live view. foam.py builds the same wheel. */
export const spokes = w => ({ n: 5, hub: 0.24 * w.rim, half: 0.12 * w.rim, thick: 0.17 * w.rim, reach: w.rim + 0.1 * (w.r - w.rim),
  bore: w.rim - 0.012 * w.r / 0.31, at: w.side * (0.44 * w.w - 0.15 * w.rim) });

/** One wheel as closed solids: the tyre with its barrel (hollow in the middle), and the hub with its spokes. */
export function wheelMesh(w, around = 64) {
  const { c, axis, r, w: W, rim } = w, S = spokes(w), t = r - rim, tyre = { pos: [], idx: [] }, metal = { pos: [], idx: [] };
  const put = (m, u, v, h) => m.pos.push(c[0] + axis[1] * u + axis[0] * h, c[1] - axis[0] * u + axis[1] * h, c[2] + v) / 3 - 1;
  const b = S.bore;
  const loop = [[b, -0.44], [rim, -0.44], [rim + 0.25 * t, -0.49], [rim + 0.6 * t, -0.5], [r - 0.15 * t, -0.46], [r, -0.36],
    [r, 0.36], [r - 0.15 * t, 0.46], [rim + 0.6 * t, 0.5], [rim + 0.25 * t, 0.49], [rim, 0.44], [b, 0.44]], m = loop.length;
  for (const [q, h] of loop) for (let k = 0; k < around; k++) { const a = k / around * 2 * Math.PI; put(tyre, q * Math.cos(a), q * Math.sin(a), h * W); }
  for (let j = 0; j < m; j++) for (let k = 0; k < around; k++) {
    const e = (j + 1) % m, a = j * around + k, d = j * around + (k + 1) % around, f = e * around + k, g = e * around + (k + 1) % around;
    tyre.idx.push(a, f, d, d, f, g);
  }
  const slab = (ring, h) => {                              // a flat shape given a thickness
    const lo = ring.map(p => put(metal, p[0], p[1], S.at - h / 2)), hi = ring.map(p => put(metal, p[0], p[1], S.at + h / 2)), n = ring.length;
    for (let k = 0; k < n; k++) { const q = (k + 1) % n; metal.idx.push(lo[k], hi[k], lo[q], lo[q], hi[k], hi[q]); }
    for (let k = 1; k < n - 1; k++) metal.idx.push(lo[0], lo[k], lo[k + 1], hi[0], hi[k + 1], hi[k]);
  };
  slab(Array.from({ length: 24 }, (_, k) => [S.hub * Math.cos(k * Math.PI / 12), S.hub * Math.sin(k * Math.PI / 12)]), S.thick * 1.5);
  for (let k = 0; k < S.n; k++) {
    const a = k / S.n * 2 * Math.PI, C = Math.cos(a), D = Math.sin(a), from = 0.4 * S.hub;
    slab([[from, -S.half], [S.reach, -S.half], [S.reach, S.half], [from, S.half]].map(([u, v]) => [C * u - D * v, D * u + C * v]), S.thick);
  }
  return { tyre, metal };
}

/** Which wheel a triangle belongs to, or -1: all of it has to be inside that wheel's cylinder. */
export function ownerOf(wheels, tri) {
  return wheels.findIndex(({ c, axis, r, w }) => tri.every(p => {
    const d = [p[0] - c[0], p[1] - c[1], p[2] - c[2]], along = d[0] * axis[0] + d[1] * axis[1];
    return Math.abs(along) < w * 0.55 && Math.hypot(d[0] - along * axis[0], d[1] - along * axis[1], d[2]) < r * 1.04;
  }));
}
