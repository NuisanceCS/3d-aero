// Where a wing would work: how strong the air is around a car, averaged over the width of a wing.
import * as THREE from 'three';

export const GOOD = 0.95;       // a wing here makes at least this share of what it would in open air

/** The recorded air as a map: strength (1 is open air) and direction, column by column from the road up. */
export function airMap(d) {
  if (!d.air_grid) return null;
  const [nx, ny, nz, x0, z0, step] = d.air_grid, q = new Float32Array(nx * nz).fill(NaN), up = new Float32Array(nx * nz);
  // A mirrored half holds the middle and one side, so the middle counts once and the rest twice
  const share = Array.from(d.air_y, (y, k) => ny === 4 && k ? 2 : 1), all = share.reduce((a, b) => a + b, 0);
  for (let i = 0; i < nx * nz; i++) {
    let s = 0, a = 0, b = 0;
    for (let k = 0; k < ny; k++) {
      const u = d.air_ux[k * nx * nz + i], w = d.air_uz[k * nx * nz + i];
      s += share[k] * u * Math.hypot(u, w); a += share[k] * u; b += share[k] * w;
    }
    q[i] = s / all; up[i] = Math.atan2(b, a) * 180 / Math.PI;      // NaN wherever the car is in the way
  }
  const at = (x, z) => {
    const a = (x - x0) / step, b = (z - z0) / step, i = Math.floor(a), j = Math.floor(b), s = a - i, t = b - j, k = j * nx + i;
    if (i < 0 || j < 0 || i > nx - 2 || j > nz - 2) return null;
    const mix = v => (v[k] * (1 - s) + v[k + 1] * s) * (1 - t) + (v[k + nx] * (1 - s) + v[k + nx + 1] * s) * t;
    return isFinite(mix(q)) ? { x, z, q: mix(q), angle: mix(up) } : null;
  };
  /** Lowest height at each x above which the air stays good. */
  const floor = Array.from({ length: nx }, (_, i) => {
    let j = nz;
    while (j > 0 && q[(j - 1) * nx + i] >= GOOD) j--;
    if (j === nz) return null;
    const a = j ? q[(j - 1) * nx + i] : NaN, b = q[j * nx + i];        // where it crosses, between two heights
    return z0 + (isFinite(a) ? j - (b - GOOD) / (b - a) : j) * step;
  });
  return { nx, nz, x0, z0, step, q, up, at, floor };
}

/** The same strengths with the gaps along the car filled in from next to them, for drawing. */
export function filled(m) {
  let q = m.q;
  for (let n = 0; n < 4; n++) {
    const was = q;
    q = was.map((v, k) => {
      if (isFinite(v)) return v;
      const i = k % m.nx, near = [i ? k - 1 : -1, i < m.nx - 1 ? k + 1 : -1, k - m.nx, k + m.nx].map(o => was[o]).filter(isFinite);
      return near.length ? near.reduce((a, b) => a + b, 0) / near.length : NaN;
    });
  }
  return q;
}

/** The lowest spot with good air over the tail end: furthest back, where a wing presses hardest on the rear wheels. */
export function bestSpot(m, tail, chord) {
  const i = Math.round((tail - chord / 2 - m.x0) / m.step), z = m.floor[i];
  if (z == null) return null;
  let top = 0;                 // highest point of the car here
  for (let j = 0; j < m.nz; j++) if (!isFinite(m.q[j * m.nx + i])) top = m.z0 + j * m.step;
  return m.at(m.x0 + i * m.step, Math.max(z, top + chord / 2));
}

/** A plain upside-down wing, nose into the wind, middle at the origin. */
export function wingShape(chord, span) {
  const top = [], low = [];
  for (let k = 0; k <= 16; k++) {
    const x = (1 - Math.cos(Math.PI * k / 16)) / 2, t = 0.6 * (0.2969 * Math.sqrt(x) - 0.126 * x - 0.3516 * x * x + 0.2843 * x ** 3 - 0.1036 * x ** 4);
    const c = -0.24 * x * (1 - x);
    top.push(new THREE.Vector2((x - 0.5) * chord, (c + t) * chord)); low.unshift(new THREE.Vector2((x - 0.5) * chord, (c - t) * chord));
  }
  const g = new THREE.ExtrudeGeometry(new THREE.Shape([...top, ...low.slice(1, -1)]), { depth: span, bevelEnabled: false });
  return g.translate(0, 0, -span / 2).rotateX(Math.PI / 2);
}
