// Wings in the live wind. A wing is thinner than the live view's cells, so as a solid shape it loses its curve and
// most of its force. Instead it's cut into slices, and each slice pushes on the air around it by what a wing of that
// shape does at the angle the wind really meets it there (an "actuator line"). Everything else that follows, like
// the air sweeping up behind a rear wing or curling round its ends, comes out of the flow by itself.

const SPREAD = 2, REACH = 4;          // cells the push is spread over, and where it's cut off

/** One slice at y: its chord, how it's tilted, and its zero-lift angle. null if it isn't shaped like a wing there. */
export function slice(tris, y) {
  const seg = [];
  for (let t = 0; t < tris.length; t += 9) {
    const c = [];
    for (let k = 0; k < 3; k++) {
      const a = t + k * 3, b = t + (k + 1) % 3 * 3, u = tris[a + 1] - y, v = tris[b + 1] - y;
      if (u < 0 === v < 0) continue;
      const s = u / (u - v);
      c.push([tris[a] + s * (tris[b] - tris[a]), tris[a + 2] + s * (tris[b + 2] - tris[a + 2])]);
    }
    if (c.length === 2) seg.push(c);
  }
  if (seg.length < 3) return null;
  const all = seg.flat(), pick = f => all.reduce((a, b) => f(b, a) ? b : a);
  const nose = pick((a, b) => a[0] < b[0]), tail = pick((a, b) => a[0] > b[0]);
  const chord = Math.hypot(tail[0] - nose[0], tail[1] - nose[1]), tilt = Math.atan2(tail[1] - nose[1], tail[0] - nose[0]);
  if (!(chord > 0)) return null;
  // In the slice's own frame: along the chord, and up from it
  const co = Math.cos(tilt), si = Math.sin(tilt), own = p => [((p[0] - nose[0]) * co + (p[1] - nose[1]) * si) / chord, ((p[1] - nose[1]) * co - (p[0] - nose[0]) * si) / chord];
  const S = seg.map(s => s.map(own)), N = 24, mid = [];
  let thick = 0;
  for (let i = 0; i <= N; i++) {
    const x = Math.min(0.999, Math.max(0.001, (1 - Math.cos(Math.PI * i / N)) / 2));
    let lo = Infinity, hi = -Infinity;
    for (const [a, b] of S) {
      if (a[0] < x === b[0] < x) continue;
      const z = a[1] + (x - a[0]) / (b[0] - a[0]) * (b[1] - a[1]);
      lo = Math.min(lo, z); hi = Math.max(hi, z);
    }
    if (hi < lo) return null;
    mid.push([x, (lo + hi) / 2]); thick = Math.max(thick, hi - lo);
  }
  if (thick > 0.25) return null;
  // Thin-aerofoil theory: the angle at which a curved plate gives no lift
  let zero = 0;
  for (let i = 0; i < N; i++) {
    const slope = (mid[i + 1][1] - mid[i][1]) / (mid[i + 1][0] - mid[i][0]), th = Math.PI * (i + 0.5) / N;
    zero += Math.max(-1, Math.min(1, slope)) * (1 - Math.cos(th)) / N;
  }
  return { chord, thick: thick * chord, lean: tilt + zero, nose, tail: [nose[0] + chord * co, nose[1] + chord * si], at: [nose[0] + 0.25 * chord * co, nose[1] + 0.25 * chord * si] };
}

/** The slices of a part, one per row of cells across, or null if the part isn't a wing thinner than about a cell. */
export function wingRows(tris, lay) {
  let lo = Infinity, hi = -Infinity;
  for (let i = 1; i < tris.length; i += 3) { lo = Math.min(lo, tris[i]); hi = Math.max(hi, tris[i]); }
  const g = y => (y - lay.origin[1]) / lay.dx, a = g(lo), b = g(hi), rows = [];
  for (let j = Math.max(1, Math.round(a)); j <= Math.min(lay.dims[1] - 2, Math.round(b)); j++) {
    const wide = Math.min(b, j + 0.5) - Math.max(a, j - 0.5);       // how much of this row the wing covers
    if (wide <= 0.02) continue;
    // Stay clear of end plates and rounded tips
    const y = Math.min(b - 0.4, Math.max(a + 0.4, j)) * lay.dx + lay.origin[1];
    rows.push({ j, wide, s: slice(tris, y + 1.3e-5) });
  }
  const good = rows.filter(r => r.s);
  if (rows.length < 3 || good.length < 0.7 * rows.length) return null;
  const c = good.map(r => r.s.chord).sort((x, y) => x - y)[good.length >> 1], t = good.map(r => r.s.thick).sort((x, y) => x - y)[good.length >> 1];
  if (hi - lo < 1.5 * c || t > 1.5 * lay.dx) return null;
  // Rows with a mount or a plate in the way are like their nearest good neighbour
  for (const r of rows) r.s ??= good.reduce((x, y) => Math.abs(y.j - r.j) < Math.abs(x.j - r.j) ? y : x).s;
  return rows;
}

/** Which cells each slice pushes on. blocked(c): cells that aren't air. Leaves out wings too buried in the model to work this way.
 *  Gives rows of [first cell, how many, chord x width, lean] and cells of [cell, share], and the parts that were done.
 *  plates: where each slice's surface is, in cells, for particles to go round: [which wing, row, nose x z, tail x z, half its thickness]. */
export function wingPush(parts, lay, blocked) {
  const [nx, ny, nz] = lay.dims, rows = [], cells = [], done = [], plates = [], used = new Set();
  parts.forEach((list, k) => {
    if (!list) return;
    const mine = []; let free = 0, whole = 0;
    for (const { j, wide, s } of list) {
      const x0 = (s.at[0] - lay.origin[0]) / lay.dx, z0 = (s.at[1] - lay.origin[2]) / lay.dx, near = [];
      let sum = 0;
      for (let z = Math.ceil(z0 - REACH); z <= z0 + REACH; z++) for (let x = Math.ceil(x0 - REACH); x <= x0 + REACH; x++) {
        const r2 = (x - x0) ** 2 + (z - z0) ** 2, w = Math.exp(-r2 / SPREAD ** 2);
        if (r2 > REACH * REACH) continue;
        whole += w;
        const c = x + nx * (j + ny * z);
        if (x < 2 || x > nx - 3 || z < 1 || z > nz - 3 || used.has(c) || blocked(c)) continue;
        near.push([c, w]); sum += w; free += w;
      }
      if (near.length) mine.push({ near: near.map(([c, w]) => [c, w / sum]), area: s.chord / lay.dx * wide, lean: s.lean });
    }
    if (free < 0.6 * whole) return;
    for (const m of mine) {
      rows.push([cells.length, m.near.length, m.area, m.lean, k]);
      for (const q of m.near) { cells.push(q); used.add(q[0]); }
    }
    for (const { j, s } of list) {
      const at = p => [(p[0] - lay.origin[0]) / lay.dx, (p[1] - lay.origin[2]) / lay.dx];
      plates.push([done.length, j, ...at(s.nose), ...at(s.tail), s.thick / 2 / lay.dx]);
    }
    done.push(k);
  });
  return { rows, cells, done, plates };
}

/** For the graphics card. */
export function packWings({ rows, cells, done = [], plates = [] }, ny) {
  const R = new ArrayBuffer(Math.max(1, rows.length) * 32), ru = new Uint32Array(R), rf = new Float32Array(R);
  rows.forEach(([from, n, area, lean], i) => { ru.set([from, n], i * 8); rf.set([area, lean], i * 8 + 2); });
  const C = new ArrayBuffer(Math.max(1, cells.length) * 8), cu = new Uint32Array(C), cf = new Float32Array(C);
  cells.forEach(([c, w], i) => { cu[i * 2] = c; cf[i * 2 + 1] = w; });
  // How many wings, then two entries for each wing and row: nose and tail, then half thickness and 1 if there's any wing there
  const S = new Float32Array(Math.max(16, 4 + 8 * done.length * ny));
  S[0] = done.length;
  for (const [k, j, x0, z0, x1, z1, half] of plates) S.set([x0, z0, x1, z1, half, 1], 4 + 8 * (k * ny + j));
  return { rows: R, cells: C, plates: S, count: rows.length, part: rows.map(r => r[4]) };
}

/** Lift of a wing slice against the angle from its zero-lift line: a real wing's slope, then stall. Mirrored in the shader. */
export function lifts(a) {
  const s = Math.sin(a), c = Math.cos(a), t = Math.min(1, Math.max(0, (Math.abs(a) - 0.27) / 0.2)), stall = t * t * (3 - 2 * t);
  return { lift: (1 - stall) * 5.7 * a + stall * 2 * s * c * 0.95, drag: 0.02 + stall * 1.9 * s * s };
}
