// Guesses which way a model faces from its shape alone.
// Cars and planes match left to right, are lowest at the nose and carry most of their skin low down.

function sample(pos, idx, count) {
  const nf = idx.length / 3, sum = new Float64Array(nf);
  let total = 0;
  for (let f = 0; f < nf; f++) {
    const a = idx[f * 3] * 3, b = idx[f * 3 + 1] * 3, c = idx[f * 3 + 2] * 3;
    const ux = pos[b] - pos[a], uy = pos[b + 1] - pos[a + 1], uz = pos[b + 2] - pos[a + 2];
    const vx = pos[c] - pos[a], vy = pos[c + 1] - pos[a + 1], vz = pos[c + 2] - pos[a + 2];
    total += Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx);
    sum[f] = total;
  }
  const out = new Float32Array(count * 3);
  for (let i = 0, f = 0; i < count; i++) {
    const t = (i + 0.5) / count * total;
    while (f < nf - 1 && sum[f] < t) f++;
    let u = (i * 0.7548776662) % 1, v = (i * 0.5698402910) % 1;
    if (u + v > 1) { u = 1 - u; v = 1 - v; }
    const a = idx[f * 3] * 3, b = idx[f * 3 + 1] * 3, c = idx[f * 3 + 2] * 3;
    for (let k = 0; k < 3; k++) out[i * 3 + k] = pos[a + k] + u * (pos[b + k] - pos[a + k]) + v * (pos[c + k] - pos[a + k]);
  }
  return out;
}

/** Rows of the rotation that puts the nose into the wind (-x) and the top up (+z). */
export function guess(pos, idx) {
  const N = 24000, p = sample(pos, idx, N);
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity], mean = [0, 0, 0];
  for (let i = 0; i < pos.length; i++) { const k = i % 3; lo[k] = Math.min(lo[k], pos[i]); hi[k] = Math.max(hi[k], pos[i]); }
  for (let i = 0; i < p.length; i++) mean[i % 3] += p[i] / N;
  const size = hi.map((h, k) => h - lo[k]), mid = hi.map((h, k) => (h + lo[k]) / 2), big = Math.max(...size);

  // How well does each half match the other?
  const R = 36, G = R + 3, cell = big / R, grid = new Uint8Array(G * G * G);
  const at = (i, k, flip) => Math.floor(((flip ? 2 * mid[k] - p[i + k] : p[i + k]) - lo[k]) / cell + 1);
  for (let i = 0; i < p.length; i += 3) {
    const c = [at(i, 0), at(i, 1), at(i, 2)];
    for (let a = -1; a < 2; a++) for (let b = -1; b < 2; b++) for (let d = -1; d < 2; d++) {
      const x = c[0] + a, y = c[1] + b, z = c[2] + d;
      if (x >= 0 && y >= 0 && z >= 0 && x < G && y < G && z < G) grid[(x * G + y) * G + z] = 1;
    }
  }
  const match = [0, 1, 2].map(k => {
    let hit = 0;
    for (let i = 0; i < p.length; i += 3) hit += grid[(at(i, 0, k === 0) * G + at(i, 1, k === 1)) * G + at(i, 2, k === 2)] || 0;
    return hit / N;
  });
  const best = Math.max(...match), even = [1, 0, 2].filter(k => match[k] > 0.93 && match[k] > best - 0.02);
  let side, up, len;
  const [thin, middle, long] = [2, 0, 1].sort((a, b) => size[a] - size[b]);
  const wing = size[long] > 3 * size[middle] && size[thin] < 0.35 * size[middle];   // a wing on its own
  if (wing) [up, len, side] = [thin, middle, long];
  else if (even.length === 1) {
    side = even[0];
    [up, len] = [0, 1, 2].filter(k => k !== side).sort((a, b) => size[a] - size[b] || b - a);
  } else if (even.length === 3) return { rot: [[1, 0, 0], [0, 1, 0], [0, 0, 1]], sure: false };
  else {
    [up, side, len] = [2, 1, 0].sort((a, b) => size[a] - size[b]);
    if (even.length === 2 && !even.includes(side)) [side, len] = [len, side];
  }

  const off = (mean[up] - mid[up]) / size[up];
  const upSign = Math.abs(off) < 0.01 ? 1 : off < 0 ? 1 : -1;
  // The nose is the lower end; a boot, hatch or tail fin stands taller
  const top = s => {
    const h = [];
    for (let i = 0; i < p.length; i += 3) if (s * (p[i + len] - mid[len]) > 0.38 * size[len]) h.push(upSign * p[i + up]);
    h.sort((a, b) => a - b);
    return h.length ? h[Math.floor(h.length * 0.97)] : -Infinity;
  };
  const d = (top(1) - top(-1)) / size[up], lean = (mean[len] - mid[len]) / size[len];
  const thick = s => {
    let a = Infinity, b = -Infinity;
    for (let i = 0; i < p.length; i += 3) if (s * (p[i + len] - mid[len]) > 0.3 * size[len]) { a = Math.min(a, p[i + up]); b = Math.max(b, p[i + up]); }
    return b - a;
  };
  const back = wing ? (thick(1) < thick(-1) ? 1 : -1) : Math.abs(d) > 0.04 ? Math.sign(d) : Math.abs(lean) > 0.01 ? -Math.sign(lean) : 1;
  const X = [0, 0, 0], Z = [0, 0, 0];
  X[len] = back; Z[up] = upSign;
  const Y = [Z[1] * X[2] - Z[2] * X[1], Z[2] * X[0] - Z[0] * X[2], Z[0] * X[1] - Z[1] * X[0]];
  return { rot: [X, Y, Z], sure: wing || even.length === 1 && Math.abs(d) > 0.04 };
}
