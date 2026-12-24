// Live airflow on the graphics card (WebGPU).
//
// A lattice Boltzmann solver (D3Q19, regularized collision, Smagorinsky
// turbulence model) steps the air around a voxel copy of the model while
// particles ride along in it. It is coarse on purpose, so it can run live.
// Wheels are walls that move: they pass some of their speed to the air. Their spokes are thinner than a cell and
// really turn, so they aren't walls: each step, cells partly filled with metal are pulled towards its speed.
// Separate wings push on the air instead of being walls, see lift.js.
// The numbers people should trust come from the OpenFOAM test instead.
//
// Lattice units: one cell, one step, air density 1, wind speed U0.

import { spokes, wheelMesh } from '/wheels.js';
import { wingRows, wingPush, packWings } from '/lift.js';

const U0 = 0.08;
const DIRS = [[0, 0, 0], [1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1],
  [1, 1, 0], [-1, -1, 0], [1, 0, 1], [-1, 0, -1], [0, 1, 1], [0, -1, -1],
  [1, -1, 0], [-1, 1, 0], [1, 0, -1], [-1, 0, 1], [0, 1, -1], [0, -1, 1]];
const OPP = i => i === 0 ? 0 : i % 2 ? i + 1 : i - 1;
const W = i => i === 0 ? 1 / 3 : i < 7 ? 1 / 18 : 1 / 36;
const FLUID = 0, SOLID = 1, WIND = 2, OUTLET = 3, SKIN = 4, SIDE = 5, ROAD = 6;   // SKIN: air touching the model. ROAD: standing still
export const MOST = 200000;             // particles the slider can ask for
const GY = 32, GZ = 20;                // squares of the release window that keep score
const SCOUT = 5;                       // one particle in this many is released anywhere, not just where drag is

export const supported = () => !!navigator.gpu;

// ---------------------------------------------------------------- voxels

/** Mark the cells inside a sealed mesh by counting surface crossings along z. */
export function voxelize(pos, idx, origin, dx, [nx, ny, nz]) {
  const solid = new Uint8Array(nx * ny * nz);
  const cols = new Map();
  const jx = 0.00137, jy = 0.00211;      // keeps rays off exact edges
  const g = (i, k) => (pos[i * 3 + k] - origin[k]) / dx;
  for (let t = 0; t < idx.length; t += 3) {
    const ax = g(idx[t], 0), ay = g(idx[t], 1), az = g(idx[t], 2);
    const bx = g(idx[t + 1], 0), by = g(idx[t + 1], 1), bz = g(idx[t + 1], 2);
    const cx = g(idx[t + 2], 0), cy = g(idx[t + 2], 1), cz = g(idx[t + 2], 2);
    const det = (bx - ax) * (cy - ay) - (cx - ax) * (by - ay);
    if (det === 0) continue;
    const x0 = Math.max(0, Math.ceil(Math.min(ax, bx, cx) - jx)), x1 = Math.min(nx - 1, Math.floor(Math.max(ax, bx, cx) - jx));
    const y0 = Math.max(0, Math.ceil(Math.min(ay, by, cy) - jy)), y1 = Math.min(ny - 1, Math.floor(Math.max(ay, by, cy) - jy));
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
      const px = x + jx - ax, py = y + jy - ay;
      const u = (px * (cy - ay) - (cx - ax) * py) / det, v = ((bx - ax) * py - px * (by - ay)) / det;
      if (u < 0 || v < 0 || u + v > 1) continue;
      const key = y * nx + x;
      let c = cols.get(key);
      if (!c) cols.set(key, c = []);
      c.push([az + u * (bz - az) + v * (cz - az), det > 0 ? -1 : 1]);   // facing down: going in
    }
  }
  for (const [key, c] of cols) {
    c.sort((a, b) => a[0] - b[0]);
    let depth = 0;
    for (let k = 0; k + 1 < c.length; k++) {
      depth += c[k][1];
      if (depth <= 0) continue;
      let a = Math.ceil(c[k][0]), b = Math.floor(c[k + 1][0]);
      if (a > b) a = b = Math.round((c[k][0] + c[k + 1][0]) / 2);        // thinner than a cell: keep it
      for (let z = Math.max(1, a); z <= Math.min(nz - 2, b); z++) solid[z * nx * ny + key] = 1;
    }
  }
  return solid;
}

/** The same for a model that isn't airtight, whatever way its panels face: wall off every cell the surface
 *  passes through, let air in from outside, and call anything it can't reach solid. Gaps narrower than a cell
 *  close by themselves. Real openings stay open. */
export function voxelizeOpen(pos, idx, origin, dx, dims) {
  const [nx, ny, nz] = dims, n = nx * ny * nz, step = [1, nx, nx * ny], j = [0.00137, 0.00211];
  const cell = new Uint8Array(n);        // 0 unseen, 1 wall, 2 air
  const p = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
  for (let t = 0; t < idx.length; t += 3) {
    for (let c = 0; c < 3; c++) for (let k = 0; k < 3; k++) p[c][k] = (pos[idx[t + c] * 3 + k] - origin[k]) / dx;
    const [a, b, c] = p;
    for (let w = 0; w < 3; w++) {          // look along each axis in turn
      const u = (w + 1) % 3, v = (w + 2) % 3;
      const det = (b[u] - a[u]) * (c[v] - a[v]) - (c[u] - a[u]) * (b[v] - a[v]);
      if (Math.abs(det) < 1e-12) continue;
      const u0 = Math.max(1, Math.ceil(Math.min(a[u], b[u], c[u]) - j[0])), u1 = Math.min(dims[u] - 2, Math.floor(Math.max(a[u], b[u], c[u]) - j[0]));
      const v0 = Math.max(1, Math.ceil(Math.min(a[v], b[v], c[v]) - j[1])), v1 = Math.min(dims[v] - 2, Math.floor(Math.max(a[v], b[v], c[v]) - j[1]));
      for (let q = v0; q <= v1; q++) for (let r = u0; r <= u1; r++) {
        const pu = r + j[0] - a[u], pv = q + j[1] - a[v];
        const s = (pu * (c[v] - a[v]) - (c[u] - a[u]) * pv) / det, m = ((b[u] - a[u]) * pv - pu * (b[v] - a[v])) / det;
        if (s < 0 || m < 0 || s + m > 1) continue;
        const h = a[w] + s * (b[w] - a[w]) + m * (c[w] - a[w]), k = Math.round(h);
        if (k < 1 || k > dims[w] - 2) continue;
        const at = r * step[u] + q * step[v] + k * step[w];
        cell[at] = 1;
      }
    }
  }
  const queue = new Int32Array(n);
  let head = 0, tail = 0;
  const reach = c => { if (!cell[c]) { cell[c] = 2; queue[tail++] = c; } };
  for (let z = 0; z < nz; z++) for (let y = 0; y < ny; y++) for (let x = 0; x < nx; x++)
    if (!x || !y || !z || x === nx - 1 || y === ny - 1 || z === nz - 1) reach(x + nx * (y + ny * z));
  while (head < tail) {
    const c = queue[head++], x = c % nx, y = Math.floor(c / nx) % ny, z = Math.floor(c / (nx * ny));
    if (x) reach(c - 1); if (x < nx - 1) reach(c + 1);
    if (y) reach(c - nx); if (y < ny - 1) reach(c + nx);
    if (z) reach(c - nx * ny); if (z < nz - 1) reach(c + nx * ny);
  }
  // A wall cell whose centre is on the open side of a solid part is really air
  const solid = new Uint8Array(n), id = new Map();
  for (let c = 0; c < n; c++) { solid[c] = cell[c] === 2 ? 0 : 1; if (cell[c] === 1) id.set(c, id.size); }
  const { near } = nearest(pos, idx, origin, dx, dims, id, 4);
  for (const [c, i] of id) {
    const [vx, vy, vz, d] = near.subarray(i * 4, i * 4 + 4), x = c % nx, y = Math.floor(c / nx) % ny, z = Math.floor(c / (nx * ny));
    if (d < 0.01) continue;
    const air = h => {
      const X = Math.round(x + vx * h), Y = Math.round(y + vy * h), Z = Math.round(z + vz * h);
      return X < 0 || Y < 0 || Z < 0 || X >= nx || Y >= ny || Z >= nz || cell[X + nx * (Y + ny * Z)] === 2;
    };
    if ((air(1) || air(1.6)) && !air(-d - 0.9) && !air(-d - 1.6)) solid[c] = 0;
  }
  // Rods much thinner than a cell, like antennas, would come out many times too thick
  for (let k = 0; k < 2; k++) {
    const thin = [];
    for (const c of id.keys()) if (solid[c]) {
      let m = 0;
      for (let i = 1; i < 19; i++) m += solid[c + DIRS[i][0] + nx * (DIRS[i][1] + ny * DIRS[i][2])] || 0;
      if (m <= 3) thin.push(c);
    }
    for (const c of thin) solid[c] = 0;
  }
  return solid;
}

/** How many cells a card can keep moving at a pace that's nice to watch. speed: cells a second it manages.
 *  Steps get shorter as cells do, so the work goes up faster than their number. Beyond 6 million the live view gets
 *  slower without getting closer to Measure drag. */
export function cellsFor(speed, most = 6e6) {
  return Math.round(Math.min(most, Math.max(5e5, 6e6 * (speed / (6e6 * 395 * 0.6)) ** 0.75)));
}
/** Choose a tunnel around the model and a cell size that hits the cell budget. */
export function layout(box, ground, budget) {
  const s = [0, 1, 2].map(k => box.max[k] - box.min[k]);
  const sa = Math.min(Math.sqrt(s[1] * s[2]), 1.2 * Math.max(s[2], 0.35 * s[1]));
  const lo = [box.min[0] - 0.4 * s[0] - 1.0 * sa, box.min[1] - 2.6 * sa, ground ? 0 : box.min[2] - 2.8 * sa];
  const hi = [box.max[0] + 1.0 * s[0] + 2.2 * sa, box.max[1] + 2.6 * sa, box.max[2] + 2.8 * sa];
  const vol = [0, 1, 2].reduce((p, k) => p * (hi[k] - lo[k]), 1);
  const dx = Math.cbrt(vol / budget);
  const dims = [0, 1, 2].map(k => Math.max(24, Math.round((hi[k] - lo[k]) / dx / 4) * 4));
  // Cell centres sit at whole numbers; the road surface is half a cell above layer 0
  return { dx, dims, origin: [lo[0], lo[1], ground ? -0.5 * dx : lo[2]] };
}

function flagCells(solid, [nx, ny, nz], ground, still) {
  const f = new Uint32Array(nx * ny * nz);
  for (let z = 0, c = 0; z < nz; z++) for (let y = 0; y < ny; y++) for (let x = 0; x < nx; x++, c++) {
    if (x === 0 || (z === 0 && ground)) f[c] = x && still ? ROAD : WIND;       // a moving road is just more wind
    else if (y === 0 || z === 0 || y === ny - 1 || z === nz - 1) f[c] = SIDE;
    else if (x === nx - 1) f[c] = OUTLET;
    else if (solid[c]) f[c] = SOLID;
    else for (let i = 1; i < 19; i++) {
      if (solid[c + DIRS[i][0] + nx * (DIRS[i][1] + ny * DIRS[i][2])]) { f[c] = SKIN; break; }
    }
  }
  return f;
}

/** For each air cell touching the model: which way the real surface faces, and how far away it is (in cells). */
export function surface(pos, idx, origin, dx, [nx, ny, nz], flags, grip, wheels, owner, still) {
  const id = new Map();
  for (let c = 0; c < flags.length; c++) if (flags[c] === SKIN) id.set(c, id.size);
  const { near, edge, tri } = nearest(pos, idx, origin, dx, [nx, ny, nz], id, 16);
  // Tyres turn with the road and drag the air they touch along. The thin wedge where tyre meets road is finer than
  // these cells and would trap far too much pressure, so the drag-along fades out there.
  if (owner && !still) for (const [c, i] of id) {
    const w = wheels[owner[tri[i]]];
    if (!w) continue;
    const y1 = near[i * 16 + 3], at = [c % nx, Math.floor(c / nx) % ny, Math.floor(c / (nx * ny))];
    const [x, y, z] = at.map((q, k) => origin[k] + (q - near[i * 16 + k] * y1) * dx - w.c[k]), k = -U0 / w.r * Math.min(1, Math.max(0, ((w.c[2] + z) / dx - 2) / 2));
    near.set([w.axis[1] * z * k, -w.axis[0] * z * k, (w.axis[0] * y - w.axis[1] * x) * k], i * 16 + 12);
    edge[i] = 1;
  }
  // Pockets like wheel arches have no free wind nearby to go by, so air just bounces around in them.
  // A cell is in one if most of what it can see within a few cells is the model.
  const far = Math.round(nx * 0.055), rays = [];
  for (const a of [-1, 0, 1]) for (const b of [-1, 0, 1]) for (const e of [-1, 0, 1]) if (a || b || e) rays.push([a, b, e, far / Math.hypot(a, b, e)]);
  for (const [c, i] of id) {
    const x = c % nx, y = Math.floor(c / nx) % ny, z = Math.floor(c / (nx * ny));
    let hit = 0;
    for (const [a, b, e, len] of rays) for (let h = 1; h <= len; h++) {
      const X = x + a * h, Y = y + b * h, Z = z + e * h;
      if (X < 0 || Y < 0 || Z < 0 || X >= nx || Y >= ny || Z >= nz) break;
      if (flags[X + nx * (Y + ny * Z)] === SOLID) { hit++; break; }
    }
    if (hit > 16) edge[i] = 1;
  }
  // Where to read the wind for each of these cells: the first free cell straight out from the surface
  const look = new Uint32Array(near.buffer);
  for (const [c, i] of id) {
    const x = c % nx, y = Math.floor(c / nx) % ny, z = Math.floor(c / (nx * ny)), n = near.subarray(i * 16, i * 16 + 3);
    if (edge[i]) { look[i * 16 + 4] = c; near[i * 16 + 5] = 0; continue; }     // air can't cling round a sharp edge
    if (grip) {      // underneath, and with something close by, no air may be lost
      let open = n[2] > -0.2;
      for (let h = 1.5; open && h <= 6; h += 0.5) {
        const Z = Math.round(z + n[2] * h);
        open = Z >= 1 && flags[Math.round(x + n[0] * h) + nx * (Math.round(y + n[1] * h) + ny * Z)] !== SOLID;
      }
      if (!open) { look[i * 16 + 4] = c; near[i * 16 + 5] = 1; continue; }
    }
    let to = c, y2 = 0, weak = 0;
    for (let h = 1; h <= 3; h += 0.25) {
      const X = Math.round(x + n[0] * h), Y = Math.round(y + n[1] * h), Z = Math.round(z + n[2] * h);
      if (X < 1 || Y < 1 || Z < 1 || X > nx - 2 || Y > ny - 2 || Z > nz - 2) break;
      const q = X + nx * (Y + ny * Z), k = flags[q];
      if (k === SOLID) break;
      if (q === c) continue;
      const d = near[i * 16 + 3] + (X - x) * n[0] + (Y - y) * n[1] + (Z - z) * n[2];
      if (k === FLUID || k === WIND) { to = q; y2 = d; break; }
      if (!weak && d > near[i * 16 + 3] + 0.5) { weak = q; y2 = d; }
    }
    if (to === c && weak) to = weak;
    look[i * 16 + 4] = to; near[i * 16 + 5] = Math.max(y2, 0.5);
  }
  // How the surface bends around each cell: a small matrix that turns a step along it into a change of direction
  for (const [c, i] of id) {
    if (edge[i]) continue;
    const X = [0, 0, 0, 0, 0, 0, 0, 0, 0], G = [0, 0, 0, 0, 0, 0, 0, 0, 0], n = near.subarray(i * 16, i * 16 + 4);
    let seen = 0;
    for (let k = -3; k <= 3; k++) for (let m = -3; m <= 3; m++) for (let h = -3; h <= 3; h++) {
      const o = c + h + nx * (m + ny * k), j = id.get(o);
      if (j === undefined || j === i || edge[j]) continue;
      const e = near.subarray(j * 16, j * 16 + 4), dn = [e[0] - n[0], e[1] - n[1], e[2] - n[2]];
      if (n[0] * e[0] + n[1] * e[1] + n[2] * e[2] < 0.5) continue;
      const s = [h - e[0] * e[3] + n[0] * n[3], m - e[1] * e[3] + n[1] * n[3], k - e[2] * e[3] + n[2] * n[3]];
      for (let a = 0; a < 3; a++) for (let b = 0; b < 3; b++) { X[a * 3 + b] += s[a] * s[b]; G[a * 3 + b] += dn[a] * s[b]; }
      seen++;
    }
    if (seen < 4) continue;
    for (let a = 0; a < 3; a++) X[a * 4] += 0.15 * seen;             // keeps it solvable, and small when unsure
    const [A, B, C, , E, F, , , I] = X, d = A * (E * I - F * F) - B * (B * I - F * C) + C * (B * F - E * C);
    const V = [E * I - F * F, C * F - B * I, B * F - C * E, C * F - B * I, A * I - C * C, B * C - A * F, B * F - C * E, B * C - A * F, A * E - B * B].map(v => v / d);
    const K = (a, b) => G[a * 3] * V[b] + G[a * 3 + 1] * V[3 + b] + G[a * 3 + 2] * V[6 + b];
    near.set([K(0, 0), K(1, 1), K(2, 2), (K(0, 1) + K(1, 0)) / 2, (K(0, 2) + K(2, 0)) / 2, (K(1, 2) + K(2, 1)) / 2], i * 16 + 6);
  }
  for (const [c, i] of id) flags[c] = SKIN | i << 3;
  return near;
}
/** Closest bit of the model to each listed cell: direction from it to the cell, and distance (in cells). */
function nearest(pos, idx, origin, dx, [nx, ny, nz], id, size) {
  const near = new Float32Array(id.size * size), d2 = new Float32Array(id.size).fill(1e9), edge = new Uint8Array(id.size), tri = new Int32Array(id.size);
  const slot = new Int32Array(nx * ny * nz).fill(-1);
  for (const [c, i] of id) slot[c] = i;
  const g = (i, k) => (pos[i * 3 + k] - origin[k]) / dx, R = 1.9, top = [nx - 2, ny - 2, nz - 2];
  for (let t = 0; t < idx.length; t += 3) {
    const a = [g(idx[t], 0), g(idx[t], 1), g(idx[t], 2)], b = [g(idx[t + 1], 0), g(idx[t + 1], 1), g(idx[t + 1], 2)], c = [g(idx[t + 2], 0), g(idx[t + 2], 1), g(idx[t + 2], 2)];
    const lo = [0, 1, 2].map(k => Math.max(1, Math.ceil(Math.min(a[k], b[k], c[k]) - R)));
    const hi = [0, 1, 2].map(k => Math.min(top[k], Math.floor(Math.max(a[k], b[k], c[k]) + R)));
    const ab = b.map((x, k) => x - a[k]), ac = c.map((x, k) => x - a[k]);
    const m = [ab[1] * ac[2] - ab[2] * ac[1], ab[2] * ac[0] - ab[0] * ac[2], ab[0] * ac[1] - ab[1] * ac[0]], L = Math.hypot(...m);
    if (!L) continue;
    for (let z = lo[2]; z <= hi[2]; z++) for (let y = lo[1]; y <= hi[1]; y++) for (let x = lo[0]; x <= hi[0]; x++) {
      const i = slot[x + nx * (y + ny * z)];
      if (i < 0 || Math.abs((x - a[0]) * m[0] + (y - a[1]) * m[1] + (z - a[2]) * m[2]) > R * L) continue;
      const q = closest(x, y, z, a, b, c), vx = x - q[0], vy = y - q[1], vz = z - q[2], d = vx * vx + vy * vy + vz * vz;
      // Along a shared edge two triangles tie: the one facing the cell decides whether it's sharp
      const l = Math.sqrt(d), turn = l > 0.2 && Math.abs(vx * m[0] + vy * m[1] + vz * m[2]) < 0.9 * l * L ? 1 : 0;
      if (d > d2[i] + 1e-4 || (d > d2[i] - 1e-4 && turn >= edge[i])) continue;
      d2[i] = d; edge[i] = turn; tri[i] = t / 3;
      if (l > 1e-3) near.set([vx / l, vy / l, vz / l, l], i * size);
      else near.set([m[0] / L, m[1] / L, m[2] / L, 1e-3], i * size);
    }
  }
  return { near, edge, tri };
}
function closest(x, y, z, a, b, c) {      // nearest point of a triangle (Ericson)
  const s = (p, q) => [p[0] - q[0], p[1] - q[1], p[2] - q[2]], o = (p, q) => p[0] * q[0] + p[1] * q[1] + p[2] * q[2];
  const at = (p, v, t) => [p[0] + v[0] * t, p[1] + v[1] * t, p[2] + v[2] * t], p = [x, y, z];
  const ab = s(b, a), ac = s(c, a), ap = s(p, a), d1 = o(ab, ap), d2 = o(ac, ap);
  if (d1 <= 0 && d2 <= 0) return a;
  const bp = s(p, b), d3 = o(ab, bp), d4 = o(ac, bp);
  if (d3 >= 0 && d4 <= d3) return b;
  const vc = d1 * d4 - d3 * d2;
  if (vc <= 0 && d1 >= 0 && d3 <= 0) return at(a, ab, d1 / (d1 - d3));
  const cp = s(p, c), d5 = o(ab, cp), d6 = o(ac, cp);
  if (d6 >= 0 && d5 <= d6) return c;
  const vb = d5 * d2 - d1 * d6;
  if (vb <= 0 && d2 >= 0 && d6 <= 0) return at(a, ac, d2 / (d2 - d6));
  const va = d3 * d6 - d5 * d4;
  if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) return at(b, s(c, b), (d4 - d3) / (d4 - d3 + d5 - d6));
  const k = 1 / (va + vb + vc);
  return at(at(a, ab, vb * k), ac, vc * k);
}

// ---------------------------------------------------------------- shaders

const COMMON = `
struct Params { nx: u32, ny: u32, nz: u32, n: u32,
  emitLo: vec2f, emitHi: vec2f, steps: f32, frame: u32, fill: f32, u0: f32,
  count: u32, report: f32, nu: f32, sway: f32, clock: f32 };
`;
const PLACE = `
fn place(c: i32) -> vec3i { let nx = i32(P.nx); let r = c / nx; return vec3i(c - r * nx, r % i32(P.ny), r / i32(P.ny)); }
`;
// The air is kept as half-size numbers where the card can: it's limited by how fast it reads memory, and what's kept is
// only the difference from still air, which needs few digits. SMALL shifts those small numbers to where halves are precise.
const SMALL = 32768;
const AIR = (half, out) => `
${half ? 'enable f16;' : ''}
alias Kept = ${half ? 'f16' : 'f32'};
fn rd(i: i32) -> f32 { return ${half ? `f32(A[i]) * ${1 / SMALL}` : 'A[i]'}; }
${out ? `fn wr(i: i32, v: f32) { ${out}[i] = ${half ? `f16(v * ${SMALL}.0)` : 'v'}; }
fn add(i: i32, v: f32) { ${out}[i] += ${half ? `f16(v * ${SMALL}.0)` : 'v'}; }` : ''}
`;
/** A number as the bits of a half-size one. Only for ordinary sizes. */
function toHalf(v) {
  if (Math.abs(v) < 6.2e-5) return 0;
  const e = Math.floor(Math.log2(Math.abs(v))), m = Math.round((Math.abs(v) / 2 ** e - 1) * 1024);
  return (v < 0 ? 0x8000 : 0) + ((e + 15) << 10) + m;
}
// Cells are visited in the order they lie in memory
const LINE = 64, ROWS = 32768;
const VISIT = `
  let at = g.x + g.y * ${LINE * ROWS}u;
  if (at >= P.n) { return; }
  let c = i32(at); let nx = i32(P.nx); let ny = i32(P.ny); let N = i32(P.n);`;
const visits = n => { const w = Math.ceil(n / LINE); return [Math.min(w, ROWS), Math.ceil(w / ROWS)]; };
const sum = (f) => DIRS.map((d, i) => f(i, d)).filter(Boolean).join(' + ').replace(/\+ -/g, '- ') || '0.0';
const axis = (v, k) => sum((i, d) => d[k] ? `${d[k] < 0 ? '-' : ''}${v}${i}` : '');
const dot = (d, v = 'u') => ['x', 'y', 'z'].map((a, k) => d[k] ? `${d[k] < 0 ? '-' : '+'}${v}.${a}` : '').join('').replace(/^\+/, '') || '0.0';
const off = d => `${d[0]} + nx * (${d[1]} + ny * (${d[2]}))`;
const MOMENTS = `
  let r = ${sum(i => `f${i}`)};
  let rho = 1.0 + r;
  let u = vec3f(${[0, 1, 2].map(k => axis('f', k)).join(', ')}) / rho;`;
const EQ = i => `${W(i)} * (r + rho * (3.0 * e${i} + 4.5 * e${i} * e${i} - uu))`;

const vec = d => `vec3f(${d.map(x => x + '.0').join(', ')})`;


const WALLFN = `
struct Skin { n: vec3f, y1: f32, to: u32, y2: f32, k1: vec2f, k2: vec4f, spin: vec4f };
// Air next to the model. Cells are far thicker than the layer of air that clings to a surface, so letting it stick,
// as bouncing air straight back does, grips it far too hard. There are two ways round that:
//   grip (cars): bounce, then hand back whatever grip is more than a turbulent layer's friction (slide). No air is
//     lost or gained, which matters around wheel arches, gaps and the road.
//   not grip (planes, and the open outside of cars): set the speed from the free air further out, scaled by the 1/7-power profile of a turbulent
//     layer (hold). Air follows roofs and thin, smooth wings far better, but it leaks a little in tight corners.
fn hold(u2: vec3f, s: Skin) -> vec3f {
  let un = dot(u2, s.n);
  let q = clamp(s.y1 / s.y2, 0.0, 1.0);
  return (u2 - un * s.n) * pow(q, 0.142857) + un * q * s.n;
}
// Air following a curve needs a pressure drop towards the inside of the bend. Per cell of distance, in units of r.
fn bend(u2: vec3f, s: Skin) -> f32 {
  let t = u2 - dot(u2, s.n) * s.n;
  let k = s.k1.x * t.x * t.x + s.k1.y * t.y * t.y + s.k2.x * t.z * t.z + 2.0 * (s.k2.y * t.x * t.y + s.k2.z * t.x * t.z + s.k2.w * t.y * t.z);
  return 3.0 * clamp(k, -0.25 * dot(t, t), 0.25 * dot(t, t));
}
fn slide(us: vec3f, S: vec3f, s: Skin, rs: f32, nu: f32) -> vec3f {
  if (s.y2 == 0.0) { return vec3f(0.0); }
  let t = us - dot(us, s.n) * s.n;
  let sp = max(length(t), 1e-7);
  let y = max(s.y1, 0.3);
  let drag = max(pow(sp / (8.3 * pow(y / nu, 0.142857)), 1.75), nu * sp / y);
  return t / sp * clamp(dot(S, t / sp) - drag, -0.5 * rs * sp, 0.5 * rs * sp);
}
fn rub(u2: vec3f, s: Skin, nu: f32) -> vec3f {      // friction per unit area
  let t = u2 - dot(u2, s.n) * s.n;
  let sp = max(length(t), 1e-7);
  return t / sp * max(pow(sp / (8.3 * pow(max(s.y2, 0.5) / nu, 0.142857)), 1.75), nu * sp / max(s.y2, 0.5));
}`;

const TURNS = 64;       // most steps between pictures
const METAL = (a, b) => `
struct Wheel { c: vec4f, a: vec4f, s: vec4f };      // middle and radius; axle, spoke position, bore; hub, half spoke, thickness, 1 if turning
struct Turn { road: f32 };
@group(0) @binding(${a}) var<uniform> wheels: array<Wheel, 8>;
@group(0) @binding(${b}) var<uniform> T: Turn;
/** Speed a wheel's metal has at a cell, and how much of the cell it fills right now. */
fn metal(c: vec3f, k: u32) -> vec4f {
  let q = wheels[k]; let d = c - q.c.xyz; let ax = vec3f(q.a.xy, 0.0);
  let p = vec2f(d.x * q.a.y - d.y * q.a.x, d.z); let R = length(p);
  if (R > q.a.w + 0.5) { return vec4f(0.0); }
  let deep = clamp(q.s.z * 0.5 + 0.5 - abs(dot(d, ax) - q.a.z), 0.0, min(1.0, q.s.z));
  let turn = atan2(p.y, p.x + 1e-6) - T.road / q.c.w; let g = turn - 1.2566371 * round(turn / 1.2566371);
  let spoke = clamp(q.s.y + 0.5 - abs(R * sin(g)), 0.0, min(1.0, 2.0 * q.s.y));
  return vec4f(cross(ax, d) * (-${U0} * q.s.w / q.c.w), min(0.85, deep * max(spoke, clamp(q.s.x + 0.5 - R, 0.0, 1.0))));
}
fn wheelAt(flag: u32) -> u32 {      // 0 for none
  let kind = flag & 7u;
  if (kind == ${FLUID}u) { return flag >> 3u; }
  if (kind == ${SKIN}u) { return u32(skin[flag >> 3u].spin.w); }
  return 0u;
}
`;

const STEP = (half, grip, hub) => AIR(half, 'B') + COMMON + PLACE + WALLFN + (hub ? METAL(5, 6) : '') + `
@group(0) @binding(4) var<storage, read> skin: array<Skin>;
@group(0) @binding(0) var<storage, read> A: array<Kept>;
@group(0) @binding(1) var<storage, read_write> B: array<Kept>;
@group(0) @binding(2) var<storage, read> flags: array<u32>;
@group(0) @binding(3) var<uniform> P: Params;
@compute @workgroup_size(${LINE})
fn main(@builtin(global_invocation_id) g: vec3u) {${VISIT}
  let kind = flags[c] & 7u;
  if (kind == ${SOLID}u || kind == ${WIND}u) { return; }
  if (kind == ${SIDE}u) {      // half-open tunnel walls: solid ones squeeze the air past the model, open ones let too much out
    let q = clamp(place(c), vec3i(1, 1, 1), vec3i(nx - 2, ny - 2, i32(P.nz) - 2));
    let s = q.x + nx * (q.y + ny * q.z);
    ${DIRS.map((_, i) => `let f${i} = rd(${i} * N + s);`).join(' ')}
    let ri = ${sum(i => `f${i}`)};
    let v = vec3f(${[0, 1, 2].map(k => axis('f', k)).join(', ')}) / (1.0 + ri);
    let u = mix(vec3f(P.u0, 0.0, 0.0), clamp(v, vec3f(0.0, -0.08, -0.08), vec3f(0.16, 0.08, 0.08)), 0.5);
    let r = ri * 0.5; let rho = 1.0 + r; let uu = 1.5 * dot(u, u);
    ${DIRS.map((d, i) => `{ let e = ${dot(d)}; wr(${i} * N + c, ${W(i)} * (r + rho * (3.0 * e + 4.5 * e * e - uu))); }`).join('\n    ')}
    return;
  }
  if (kind == ${ROAD}u) {      // a road standing still: slows the air above it by a turbulent layer's friction, and no more
    let s = c + nx * ny;
    var v = vec3f(0.0); var r1 = 0.0;
    if ((flags[s] & 7u) != ${SOLID}u) {
      ${DIRS.map((_, i) => `let f${i} = rd(${i} * N + s);`).join(' ')}
      ${MOMENTS}
      let t = vec3f(u.xy, 0.0); let sp = max(length(t), 1e-7);
      let drag = max(pow(sp / (8.3 * pow(0.5 / P.nu, 0.142857)), 1.75), 2.0 * P.nu * sp);
      v = t * max(0.0, 1.0 - 6.0 * drag / sp); r1 = r;      // cells swap a sixth of their speed difference each step
    }
    let h = 1.0 + r1; let vv = 1.5 * dot(v, v);
    ${DIRS.map((d, i) => `{ let e = ${dot(d, 'v')}; wr(${i} * N + c, ${W(i)} * (r1 + h * (3.0 * e + 4.5 * e * e - vv))); }`).join('\n    ')}
    return;
  }
  if (kind == ${OUTLET}u) {
    let s = c - 1;
    ${DIRS.map((_, i) => `let f${i} = rd(${i} * N + s);`).join(' ')}
    ${MOMENTS.replace('let u =', 'let v =')}
    let u = clamp(v, vec3f(0.0, -0.1, -0.1), vec3f(0.16, 0.1, 0.1));
    let uu = 1.5 * dot(u, u);
    ${DIRS.map((d, i) => `{ let e = ${dot(d)}; wr(${i} * N + c, ${W(i)} * (3.0 * e + 4.5 * e * e - uu)); }`).join('\n    ')}
    return;
  }
  var rim = false;
  if (kind == ${SKIN}u) {
    let sk = skin[flags[c] >> 3u];
    let s = i32(sk.to);
    rim = s == c;
    if (!rim) {
    ${DIRS.map((_, i) => `let f${i} = rd(${i} * N + s);`).join(' ')}
    ${MOMENTS}
    let v = hold(u, sk);
    let r1 = r - bend(u, sk) * max(sk.y2 - sk.y1, 0.0);
    let h = 1.0 + r1;
    let uu = 1.5 * dot(u, u); let vv = 1.5 * dot(v, v);
    ${DIRS.map((d, i) => `{ let e = ${dot(d)}; let g = ${dot(d, 'v')}; wr(${i} * N + c, f${i} + ${W(i)} * (r1 - r + h * (3.0 * g + 4.5 * g * g - vv) - rho * (3.0 * e + 4.5 * e * e - uu))); }`).join('\n    ')}
    return;
    }
  }
  // Pull each population from its upstream neighbour
  let f0 = rd(c);
  ${DIRS.slice(1).map((d, k) => `var f${k + 1} = rd(${k + 1} * N + c - (${off(d)}));`).join('\n  ')}
  if (rim) {      // bounce off the model
    ${DIRS.slice(1).map((d, k) => `if ((flags[c - (${off(d)})] & 7u) == ${SOLID}u) { f${k + 1} = rd(${OPP(k + 1)} * N + c); }`).join('\n    ')}
    ${grip ? `let sk = skin[flags[c] >> 3u];
    var us: vec3f; var rs: f32; var S = vec3f(0.0);
    { ${DIRS.map((_, i) => `let f${i} = rd(${i} * N + c);`).join(' ')} ${MOMENTS} us = u; rs = rho; 
    ${DIRS.slice(1).map((d, k) => `if (dot(sk.n, ${vec(d)}) > 0.02 && (flags[c - (${off(d)})] & 7u) == ${SOLID}u) { S -= 2.0 * (f${OPP(k + 1)} - ${W(k + 1)} * r) * ${vec(d)}; }`).join('\n    ')} }
    let give = slide(us, S, sk, rs, P.nu);
    ${DIRS.slice(1).map((d, k) => `f${k + 1} += ${3 * W(k + 1)} * (${dot(d, 'give')});`).join(' ')}
    if (dot(sk.spin.xyz, sk.spin.xyz) > 0.0) {      // a turning wheel throws it back with some of its own speed
      var v = sk.spin.xyz; var a = vec3f(0.0);
      ${DIRS.slice(1).map((d, k) => `if ((flags[c - (${off(d)})] & 7u) == ${SOLID}u) { a += ${W(k + 1)} * ${vec(d)}; }`).join('\n      ')}
      v -= a * dot(v, a) / max(dot(a, a), 1e-9);      // along the steps of the grid, never into or out of them
      ${DIRS.slice(1).map((d, k) => `if ((flags[c - (${off(d)})] & 7u) == ${SOLID}u) { f${k + 1} += ${6 * W(k + 1)} * (${dot(d, 'v')}); }`).join('\n      ')}
    }` : ''}
  }
  let r = clamp(${sum(i => `f${i}`)}, -0.05, 0.05);
  let rho = 1.0 + r;
  let free = vec3f(${[0, 1, 2].map(k => axis('f', k)).join(', ')}) / rho;
  let u = free * min(1.0, 0.2 / max(length(free), 1e-9));      // a lone spiking cell mustn't spread
  let uu = 1.5 * dot(u, u);
  ${DIRS.map((d, i) => `let e${i} = ${dot(d)}; let q${i} = ${EQ(i)}; let n${i} = f${i} - q${i};`).join('\n  ')}
  // Non-equilibrium stress, which also drives the turbulence model
  let sxx = ${sum((i, d) => d[0] ? `n${i}` : '')};
  let syy = ${sum((i, d) => d[1] ? `n${i}` : '')};
  let szz = ${sum((i, d) => d[2] ? `n${i}` : '')};
  let sxy = ${sum((i, d) => d[0] * d[1] ? `${d[0] * d[1] < 0 ? '-' : ''}n${i}` : '')};
  let sxz = ${sum((i, d) => d[0] * d[2] ? `${d[0] * d[2] < 0 ? '-' : ''}n${i}` : '')};
  let syz = ${sum((i, d) => d[1] * d[2] ? `${d[1] * d[2] < 0 ? '-' : ''}n${i}` : '')};
  let mag = sqrt(sxx * sxx + syy * syy + szz * szz + 2.0 * (sxy * sxy + sxz * sxz + syz * syz));
  let t0 = 0.5006;
  let tau = 0.5 * (t0 + sqrt(t0 * t0 + 0.7642 * mag / rho));
  let k = 1.0 - 1.0 / tau;
  let tr = (sxx + syy + szz) / 3.0;
  ${DIRS.map((d, i) => {
    const t = [];
    ['xx', 'yy', 'zz'].forEach((s, a) => d[a] && t.push(`s${s}`));
    if (d[0] * d[1]) t.push(`${2 * d[0] * d[1]}.0 * sxy`);
    if (d[0] * d[2]) t.push(`${2 * d[0] * d[2]}.0 * sxz`);
    if (d[1] * d[2]) t.push(`${2 * d[1] * d[2]}.0 * syz`);
    return `wr(${i} * N + c, q${i} + k * ${W(i) * 4.5} * (${t.join(' + ') || '0.0'} - tr));`;
  }).join('\n  ')}
  ${hub ? `let on = wheelAt(flags[c]);
  if (on > 0u) {      // spokes and hub
    let m = metal(vec3f(place(c)), on - 1u); let w = mix(u, m.xyz, m.w); let ww = 1.5 * dot(w, w);
    if (m.w > 0.0) {
      ${DIRS.map((d, i) => `{ let h = ${dot(d, 'w')}; add(${i} * N + c, ${W(i)} * rho * (3.0 * (h - e${i}) + 4.5 * (h * h - e${i} * e${i}) - ww + uu)); }`).join('\n      ')}
    }
  }` : ''}
}`;

const FIELD = (half, grip, hub) => AIR(half) + COMMON + PLACE + WALLFN + (hub ? METAL(6, 7) : '') + `
@group(0) @binding(5) var<storage, read> skin: array<Skin>;
@group(0) @binding(0) var<storage, read> A: array<Kept>;
@group(0) @binding(1) var<storage, read_write> V: array<vec4f>;
@group(0) @binding(2) var<storage, read> flags: array<u32>;
@group(0) @binding(3) var<uniform> P: Params;
@group(0) @binding(4) var<storage, read_write> force: array<atomic<i32>, 4>;
@compute @workgroup_size(${LINE})
fn main(@builtin(global_invocation_id) g: vec3u) {${VISIT}
  let kind = flags[c] & 7u;
  if (kind == ${SOLID}u) { V[c] = vec4f(0.0); return; }
  ${DIRS.map((_, i) => `let f${i} = rd(${i} * N + c);`).join(' ')}
  ${MOMENTS}
  V[c] = vec4f(u, r);
  ${hub ? `let on = wheelAt(flags[c]);
  if (on > 0u) {               // push on the spokes: what it takes to hold the air to their speed
    let m = metal(vec3f(place(c)), on - 1u); let F = rho * m.w / (1.0 - m.w) * (u - m.xyz);
    atomicAdd(&force[0], i32(F.x * 1e6)); atomicAdd(&force[1], i32(F.y * 1e6)); atomicAdd(&force[2], i32(F.z * 1e6));
  }` : ''}
  if (kind == ${SKIN}u) {      // push of the air on the model: pressure, then friction
    let sk = skin[flags[c] >> 3u]; let s = i32(sk.to);
    var a = vec3f(0.0);
    ${DIRS.slice(1).map((d, k) => `if ((flags[c + (${off(d)})] & 7u) == ${SOLID}u) { a += ${6 * W(k + 1)} * ${vec(d)}; }`).join('\n    ')}
    var u2 = vec3f(0.0); var rw = r;
    if (s != c) { ${DIRS.map((_, i) => `let f${i} = rd(${i} * N + s);`).join(' ')} ${MOMENTS} u2 = u; rw -= bend(u, sk) * sk.y1; }
    ${grip ? 'if (s == c && sk.y2 == 1.0) { u2 = u; rw -= bend(u, sk) * sk.y1; }' : ''}
    let P1 = rw / 3.0 * a; let T = rub(u2, sk, P.nu) * length(a);
    let F = P1 + T;
    atomicAdd(&force[0], i32(F.x * 1e6)); atomicAdd(&force[1], i32(F.y * 1e6)); atomicAdd(&force[2], i32(F.z * 1e6));
  }
}`;

// Wings, see lift.js. One slice at a time: how the wind meets it, then its push on the air around it.
const LIFT = half => AIR(half, 'A') + COMMON + `
struct Row { at: u32, n: u32, area: f32, lean: f32, push: vec4f };      // push: on the wing, not the air
struct Near { c: u32, w: f32 };
@group(0) @binding(0) var<storage, read_write> A: array<Kept>;
@group(0) @binding(1) var<storage, read_write> rows: array<Row>;
@group(0) @binding(2) var<storage, read> cells: array<Near>;
@group(0) @binding(3) var<uniform> P: Params;
@compute @workgroup_size(1)
fn main(@builtin(global_invocation_id) g: vec3u) {
  let q = rows[g.x]; let N = i32(P.n);
  if (q.n == 0u) { return; }
  var v = vec3f(0.0);
  for (var i = q.at; i < q.at + q.n; i++) {
    let c = i32(cells[i].c);
    ${DIRS.map((_, i) => `let f${i} = rd(${i} * N + c);`).join(' ')}
    ${MOMENTS}
    v += cells[i].w * u;
  }
  let sp = min(length(v.xz), 0.2);
  if (sp < 1e-5) { return; }
  var a = atan2(v.z, v.x) - q.lean; a -= 6.2831853 * round(a / 6.2831853);
  let stall = smoothstep(0.27, 0.47, abs(a));
  let cl = mix(5.7 * a, 1.9 * sin(a) * cos(a), stall); let cd = 0.02 + stall * 1.9 * sin(a) * sin(a);
  let to = v.xz / max(length(v.xz), 1e-9);
  let F = 0.5 * sp * sp * q.area * (cl * vec2f(-to.y, to.x) + cd * to);
  rows[g.x].push = vec4f(F.x, 0.0, F.y, 0.0);
  for (var i = q.at; i < q.at + q.n; i++) {
    let c = i32(cells[i].c); let G = -3.0 * cells[i].w * vec3f(F.x, 0.0, F.y);
    ${DIRS.slice(1).map((d, k) => d[0] || d[2] ? `add(${k + 1} * N + c, ${W(k + 1)} * (${dot(d, 'G')}));` : '').join(' ')}
  }
}`;

// pos.w: steps lived (negative while waiting to be released). vel.w: share of energy left.
// home: the square it was released from, the most trouble it met, and whether it has reported that.
// The score sheet holds two numbers per square: trouble met (in thousandths) and particles counted.
const MOVE = COMMON + `
struct Particle { pos: vec4f, vel: vec4f, home: vec4f };
@group(0) @binding(0) var<storage, read_write> parts: array<Particle>;
@group(0) @binding(1) var<storage, read> V: array<vec4f>;
@group(0) @binding(2) var<storage, read> flags: array<u32>;
@group(0) @binding(3) var<uniform> P: Params;
@group(0) @binding(4) var<storage, read_write> score: array<atomic<u32>>;
@group(0) @binding(5) var<storage, read> plates: array<vec4f>;      // see packWings
// Thin wings aren't walls in the air's cells, so particles are led round the wing's real surface here
fn dodge(a: vec3f, b: vec3f) -> vec3f {
  var q = b; let ny = i32(P.ny); let row = clamp(i32(round(b.y)), 0, ny - 1);
  for (var k = 0; k < i32(plates[0].x); k++) {
    let at = 1 + 2 * (k * ny + row); let e = plates[at]; let f = plates[at + 1];
    if (f.y == 0.0) { continue; }
    let L = max(distance(e.xy, e.zw), 1e-3); let on = (e.zw - e.xy) / L; let up = vec2f(-on.y, on.x);
    let t0 = dot(a.xz - e.xy, on); let h0 = dot(a.xz - e.xy, up); let t1 = dot(q.xz - e.xy, on); let h1 = dot(q.xz - e.xy, up);
    let bulge = 2.0 * clamp(t1 / L, 0.0, 1.0) - 1.0; let far = (f.x + 0.15) * sqrt(max(1.0 - bulge * bulge, 0.0));
    let cross = t0 + (t1 - t0) * h0 / select(h0 - h1, 1.0, h0 == h1);
    if ((h0 * h1 < 0.0 && cross > 0.0 && cross < L) || (t1 > 0.0 && t1 < L && abs(h1) < far)) {
      let to = e.xy + on * t1 + up * select(-far, far, h0 >= 0.0); q = vec3f(to.x, q.y, to.y);
    }
  }
  return q;
}
fn cell(q: vec3i) -> i32 { return q.x + i32(P.nx) * (q.y + i32(P.ny) * q.z); }
fn sample(p: vec3f) -> vec4f {
  let b = clamp(vec3i(floor(p)), vec3i(0), vec3i(i32(P.nx), i32(P.ny), i32(P.nz)) - 2);
  let t = clamp(p - vec3f(b), vec3f(0.0), vec3f(1.0));
  let c = cell(b); let y = i32(P.nx); let z = y * i32(P.ny);
  return mix(mix(mix(V[c], V[c + 1], t.x), mix(V[c + y], V[c + y + 1], t.x), t.y),
    mix(mix(V[c + z], V[c + z + 1], t.x), mix(V[c + z + y], V[c + z + y + 1], t.x), t.y), t.z);
}
fn mixed(seed: u32) -> u32 {
  var s = seed * 747796405u + 2891336453u;
  s = ((s >> ((s >> 28u) + 4u)) ^ s) * 277803737u;
  return (s >> 22u) ^ s;
}
fn rand(seed: u32) -> f32 { return f32(mixed(seed)) / 4294967296.0; }
// The small eddies any real air has, carried along by the wind. Only the particles feel them, not the air or the drag.
fn eddies(p: vec3f) -> vec3f {
  let q = (p - vec3f(P.u0 * P.clock, 0.0, 0.0)) * 6.2832 / (P.emitHi.y - P.emitLo.y);
  let t = P.clock / P.fill * 6.0;
  return 0.50 * vec3f(0.35, 0.94, 0.0) * sin(dot(q, vec3f(-0.75, 0.28, 0.90)) + t)
    + 0.50 * vec3f(0.30, 0.0, 0.95) * sin(dot(q, vec3f(0.95, 0.80, -0.30)) - 1.3 * t + 2.1)
    + 0.30 * vec3f(0.0, 0.71, -0.71) * sin(dot(q, vec3f(1.90, 1.30, 1.30)) + 1.7 * t + 4.0)
    + 0.30 * vec3f(0.0, 0.80, 0.60) * sin(dot(q, vec3f(-2.30, 1.20, -1.60)) - 2.1 * t + 0.7)
    + 0.20 * vec3f(0.0, 0.0, 1.0) * sin(dot(q, vec3f(3.70, -3.10, 0.0)) + 2.9 * t + 5.2)
    + 0.20 * vec3f(0.0, 1.0, 0.0) * sin(dot(q, vec3f(-4.10, 0.0, 3.30)) - 3.1 * t + 1.6);
}
// Particles are sent mostly where earlier ones lost energy; scouts go anywhere
fn release(i: u32, s: u32) -> vec3f {
  var best = vec3f(0.0); var top = -1.0;
  for (var t = 0u; t < 10u; t++) {
    let r = vec2f(rand(s + t * 3u), rand(s + t * 3u + 1u));
    let q = min(vec2u(r * vec2f(${GY}.0, ${GZ}.0)), vec2u(${GY - 1}u, ${GZ - 1}u));
    let c = q.x + ${GY}u * q.y;
    if (i % ${SCOUT}u == 0u) { return vec3f(r, f32(c)); }
    let seen = f32(atomicLoad(&score[2u * c + 1u]));
    let w = select(0.0, f32(atomicLoad(&score[2u * c])) / 1000.0 / max(seen, 1.0), seen > 0.0);
    if (w > top) { top = w; best = vec3f(r, f32(c)); }
    if (rand(s + t * 3u + 2u) < w) { return vec3f(r, f32(c)); }
  }
  return best;
}
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) g: vec3u) {
  let i = g.x;
  if (i >= P.count) { return; }
  var p = parts[i];
  let was = p.pos.w;
  p.pos.w += P.steps;
  if (p.pos.w < 0.0) { parts[i].pos.w = p.pos.w; return; }
  var fresh = was < 0.0;
  if (!fresh) {
    let a = sample(p.pos.xyz);
    let m = sample(p.pos.xyz + a.xyz * P.steps * 0.5);
    // Eddies fade where the air is slow, and stop next to the model so they never push a particle into it
    let near = flags[cell(vec3i(round(clamp(p.pos.xyz, vec3f(0.0), vec3f(f32(P.nx), f32(P.ny), f32(P.nz)) - 2.0))))] & 7u;
    let sway = select(P.sway * min(length(m.xyz), P.u0), 0.0, near == ${SKIN}u);
    let from0 = p.pos.xyz; let to0 = from0 + (m.xyz + sway * eddies(from0)) * P.steps; let round0 = dodge(from0, to0);
    p.pos = vec4f(round0, p.pos.w);
    let left = dot(m.xyz, m.xyz) / (P.u0 * P.u0) + 0.6667 * m.w / (P.u0 * P.u0);
    p.vel = vec4f(select(m.xyz, (round0 - from0) / P.steps, any(round0 != to0)), mix(p.vel.w, clamp(left, -0.3, 1.3), 0.2));
    let hi = vec3f(f32(P.nx), f32(P.ny), f32(P.nz)) - 2.0;
    let out = any(p.pos.xyz < vec3f(0.5)) || any(p.pos.xyz > hi);
    fresh = out || p.pos.w > P.fill * 3.0 || flags[cell(vec3i(round(clamp(p.pos.xyz, vec3f(0.0), hi))))] == ${SOLID}u;
    // Trouble is energy lost, or to a lesser degree being shoved aside
    let bent = length(m.xyz / P.u0 - vec3f(1.0, 0.0, 0.0));
    p.home.y = max(p.home.y, max(clamp((0.95 - p.vel.w) / 0.9, 0.0, 1.0), 0.25 * smoothstep(0.2, 0.6, bent)));
    if (p.home.z == 0.0 && (fresh || p.pos.x > P.report)) {
      let c = u32(p.home.x);
      atomicAdd(&score[2u * c], u32(p.home.y * 1000.0)); atomicAdd(&score[2u * c + 1u], 1u);
      p.home.z = 1.0;
    }
  }
  if (fresh) {
    let s = mixed(i + mixed(P.frame));
    var at = release(i, s);
    // Blur the edges of the squares, bouncing off the sides of the window
    let blur = vec2f(rand(s + 40u) + rand(s + 41u) - 1.0, rand(s + 42u) + rand(s + 43u) - 1.0) * 1.6 / vec2f(${GY}.0, ${GZ}.0);
    let to = 1.0 - abs(1.0 - abs(at.xy + blur)); at = vec3f(to, at.z);
    p.home = vec4f(at.z, 0.0, 0.0, 0.0);
    p.pos = vec4f(1.0 + rand(s + 30u) * P.steps * P.u0, mix(P.emitLo, P.emitHi, at.xy), 1.0);
    p.vel = vec4f(P.u0, 0.0, 0.0, 1.0);
  }
  parts[i] = p;
}`;

const DRAW = `
struct Cam { vp: mat4x4f, origin: vec4f, eye: vec4f, view: vec4f, base: vec4f, bg: vec4f };
@group(0) @binding(0) var<uniform> C: Cam;
struct Particle { pos: vec4f, vel: vec4f, home: vec4f };
@group(0) @binding(1) var<storage, read> parts: array<Particle>;

struct M { @builtin(position) p: vec4f, @location(0) w: vec3f };
@vertex fn meshV(@location(0) p: vec3f) -> M { return M(C.vp * vec4f(p, 1.0), p); }
@fragment fn meshF(m: M) -> @location(0) vec4f {
  var n = normalize(cross(dpdx(m.w), dpdy(m.w)));
  if (dot(n, C.eye.xyz - m.w) < 0.0) { n = -n; }
  let l = 0.42 + 0.4 * max(0.0, dot(n, normalize(vec3f(-3.0, -4.0, 6.0)))) + 0.18 * max(0.0, n.z);
  return vec4f(C.base.rgb * l, 1.0);
}
struct R { @builtin(position) p: vec4f, @location(0) w: vec3f, @location(1) q: vec3f, @location(2) k: vec2f };
@vertex fn wheelV(@location(0) p: vec3f, @location(1) c: vec3f, @location(2) k: vec4f) -> R {
  let a = -C.bg.w / k.z; let x = vec3f(k.xy, 0.0); let d = p - c;      // turned about its axle, as far as the road has moved
  let w = c + d * cos(a) + cross(x, d) * sin(a) + x * dot(x, d) * (1.0 - cos(a));
  let fwd = vec3f(k.y, -k.x, 0.0);
  return R(C.vp * vec4f(w, 1.0), w, vec3f(dot(d, fwd), d.z, 0.0) / k.z, k.zw);
}
@fragment fn wheelF(m: R) -> @location(0) vec4f {
  var n = normalize(cross(dpdx(m.w), dpdy(m.w)));
  if (dot(n, C.eye.xyz - m.w) < 0.0) { n = -n; }
  let l = 0.42 + 0.4 * max(0.0, dot(n, normalize(vec3f(-3.0, -4.0, 6.0)))) + 0.18 * max(0.0, n.z);
  var col = C.base.rgb * l;
  if (m.k.y > 0.0) { col = select(vec3f(0.94, 0.95, 0.97) * (0.25 + 0.75 * l), col * 0.34, length(m.q.xy) > m.k.y * 1.01); }      // bright metal, dark rubber
  return vec4f(col, 1.0);
}
@fragment fn roadF(m: M) -> @location(0) vec4f {
  let s = C.base.w; let q = (m.w.xy - vec2f(C.bg.w, 0.0)) / s; let d = abs(fract(q - 0.5) - 0.5) / fwidth(q);
  let line = 1.0 - min(min(d.x, d.y), 1.0);
  let far = smoothstep(14.0, 30.0, length(m.w.xy) / s);
  return vec4f(mix(mix(C.bg.rgb, C.base.rgb, 0.08 + 0.16 * line), C.bg.rgb, far), 1.0);
}

struct S { @builtin(position) p: vec4f, @location(0) uv: vec2f, @location(1) e: f32, @location(2) a: f32, @location(3) bent: f32 };
@vertex fn dustV(@builtin(vertex_index) v: u32, @builtin(instance_index) i: u32) -> S {
  let q = parts[i];
  let dx = C.origin.w;
  let k = array<vec2f, 6>(vec2f(0., -1.), vec2f(1., -1.), vec2f(1., 1.), vec2f(0., -1.), vec2f(1., 1.), vec2f(0., 1.))[v];
  let head = C.origin.xyz + q.pos.xyz * dx;
  let tail = head - q.vel.xyz / ${U0} * dx * 2.4;
  let a = C.vp * vec4f(tail, 1.0); let b = C.vp * vec4f(head, 1.0);
  if (q.pos.w <= 0.0 || a.w <= 0.0 || b.w <= 0.0) { return S(vec4f(2.0, 2.0, 2.0, 1.0), vec2f(0.0), 0.0, 0.0, 0.0); }
  let px = C.view.xy;
  let sa = a.xy / a.w * px; let sb = b.xy / b.w * px;
  var d = sb - sa; let len = length(d);
  d = select(vec2f(1.0, 0.0), d / max(len, 1e-6), len > 0.01);
  let r = C.view.z;
  let c = select(b, a, k.x < 0.5);
  let o = d * select(r, -r, k.x < 0.5) + vec2f(-d.y, d.x) * r * k.y;
  return S(vec4f(c.xy + o / px * c.w, c.zw), k, q.vel.w, min(1.0, q.pos.w / 60.0),
    length(q.vel.xyz / ${U0} - vec3f(1.0, 0.0, 0.0)));
}
fn ramp(t: f32) -> vec3f {      // energy lost: none, half, all
  let lo = vec3f(0.20, 0.55, 0.93); let hi = vec3f(0.93, 0.27, 0.25);
  let mid = select(vec3f(0.95, 0.72, 0.30), vec3f(0.80, 0.52, 0.05), C.bg.r > 0.5);
  return select(mix(mid, hi, t * 2.0 - 1.0), mix(lo, mid, t * 2.0), t < 0.5);
}
@fragment fn dustF(s: S) -> @location(0) vec4f {
  let edge = 1.0 - smoothstep(0.55, 1.0, abs(s.uv.y));
  let lost = clamp((0.95 - s.e) / 0.9, 0.0, 1.0);
  // Air the model hasn't slowed or pushed aside fades to C.view.w
  let shown = max(mix(C.view.w, 0.95, smoothstep(0.02, 0.35, lost)), mix(C.view.w, 0.6, smoothstep(0.08, 0.3, s.bent)));
  let alpha = edge * s.a * mix(0.15, 1.0, s.uv.x) * shown;
  return vec4f(ramp(lost), alpha);
}`;

// ---------------------------------------------------------------- the running simulation

/** Everything the air needs to know about the model: what each cell is, and how the surface lies in the cells beside it. */
export function solidify(scene, lay, grip) {
  const [nx, ny, nz] = lay.dims, n = nx * ny * nz;
  const cut = idx => (scene.sealed === false ? voxelizeOpen : voxelize)(scene.pos, idx, lay.origin, lay.dx, lay.dims);
  // Separate parts that are thin wings push on the air instead of being walls
  const spans = scene.spans || [], rowsOf = spans.map(([a, b]) => wingRows(Float32Array.from({ length: (b - a) * 3 }, (_, i) => scene.pos[scene.idx[a + Math.floor(i / 3)] * 3 + i % 3]), lay));
  let solid, wings = { rows: [], cells: [], done: [] };
  const without = list => {            // the model minus those parts
    if (!list.length) return { idx: scene.idx, owner: scene.owner };
    const keep = [...Array(scene.idx.length / 3).keys()].filter(t => !list.some(k => t * 3 >= spans[k][0] && t * 3 < spans[k][1]));
    return { idx: Uint32Array.from({ length: keep.length * 3 }, (_, i) => scene.idx[keep[Math.floor(i / 3)] * 3 + i % 3]), owner: scene.owner && Int8Array.from(keep, t => scene.owner[t]) };
  };
  const thin = rowsOf.flatMap((r, k) => r ? [k] : []);
  let use = without(thin);
  solid = cut(use.idx);
  if (thin.length) {
    wings = wingPush(rowsOf, lay, c => solid[c]);
    if (wings.done.length < thin.length) { use = without(wings.done); solid = cut(use.idx); }
  }
  const flags = flagCells(solid, lay.dims, scene.ground, scene.still);
  const seen = new Uint8Array(ny * nz);
  for (let c = 0; c < n; c++) if (flags[c] === SOLID) seen[Math.floor(c / nx)] = 1;
  const near = surface(scene.pos, use.idx, lay.origin, lay.dx, lay.dims, flags, grip, scene.wheels, use.owner, scene.still);
  const frontal = seen.reduce((a, b) => a + b, 0);
  if (!frontal && !wings.rows.length) throw new Error('This model is too thin for the live view.');

  // Cells the spokes sweep through. They stay air, but remember which wheel they're in
  const hubs = (scene.wheels || []).map((w, k) => ({ ...w, k, S: spokes(w) })).filter(w => w.rim > 0).slice(0, 8);
  const shape = new Float32Array(96), cell = (q, k) => (q - lay.origin[k]) / lay.dx;
  for (const { c, axis, r, w: wide, k, S: m } of hubs) {
    const C = c.map(cell), R = m.bore / lay.dx, far = Math.ceil(r / lay.dx);
    shape.set([...C, r / lay.dx, axis[0], axis[1], m.at / lay.dx, R, m.hub / lay.dx, m.half / lay.dx, m.thick / lay.dx, scene.still ? 0 : 1], k * 12);
    for (let z = Math.max(0, Math.round(C[2]) - far); z <= Math.round(C[2]) + far; z++) for (let y = Math.max(0, Math.round(C[1]) - far); y <= Math.min(ny - 1, Math.round(C[1]) + far); y++) for (let x = Math.round(C[0]) - far; x <= Math.round(C[0]) + far; x++) {
      const v = [x - C[0], y - C[1], z - C[2]], h = v[0] * axis[0] + v[1] * axis[1], i = x + nx * (y + ny * z);
      if (Math.abs(h) > wide / lay.dx / 2 || Math.hypot(v[0] - h * axis[0], v[1] - h * axis[1], v[2]) > R + 0.5) continue;
      if (flags[i] === FLUID) flags[i] = FLUID | (k + 1) << 3;
      else if ((flags[i] & 7) === SKIN) near[(flags[i] >> 3) * 16 + 15] = k + 1;
    }
  }
  return { flags, near, frontal, shape, hub: hubs.length > 0, wings: packWings(wings, ny) };
}

export class Live {
  /**
   * scene: {pos, idx, box:{min,max}, ground} in metres, wind towards +x.
   * avg holds rough [drag, lift] coefficients. They match for blocky shapes but read up to
   * twice too high on smooth ones, so the app doesn't show them.
   */
  static async create(canvas, scene, { budget = 4e6, count = 40000, speed = 26.8, nu = 1.48e-5, grip = true, small = true, onLost } = {}) {
    const adapter = await navigator.gpu?.requestAdapter({ powerPreference: 'high-performance' });
    if (!adapter) throw new Error('Play needs a graphics card and an up-to-date Edge or Chrome.');
    const L = adapter.limits;
    const most = Math.min(L.maxStorageBufferBindingSize, L.maxBufferSize);
    const half = adapter.features.has('shader-f16') && small, each = half ? 38 : 76;      // bytes a cell
    budget = Math.min(budget, Math.floor(most / each * 0.95));
    const device = await adapter.requestDevice({ requiredFeatures: half ? ['shader-f16'] : [], requiredLimits: {
      maxStorageBufferBindingSize: most, maxBufferSize: L.maxBufferSize } });
    const s = new Live();
    Object.assign(s, { device, canvas, scene, dead: false, running: false, time: 0, frame: 0, perFrame: 6, busy: 0, count, skipped: 0, speed, nu, grip, half, each });
    device.lost.then(i => { if (!s.dead) { s.dead = true; onLost?.(i.message); } });
    try {
      device.pushErrorScope('out-of-memory');
      device.pushErrorScope('validation');
      await s.build(budget);
      const e = await device.popErrorScope() || await device.popErrorScope();
      if (e) throw new Error(e.message);
    } catch (e) { s.destroy(); throw e; }
    return s;
  }

  /** Cells a second the card can work through, from a short trial on the air as it's built now. */
  async trial() {
    const run = async n => {
      const e = this.device.createCommandEncoder(), t = performance.now();
      this.advance(e, n); this.device.queue.submit([e.finish()]);
      await this.device.queue.onSubmittedWorkDone();
      return performance.now() - t;
    };
    await run(4);                              // the first steps also wait for the card to wake up
    let n = 8, ms = await run(n);
    while (ms < 60 && n < 256) ms = await run(n *= 2);
    return this.cells * n / ms * 1000;
  }
  get cells() { const [x, y, z] = this.lay.dims; return x * y * z; }

  async build(budget) {
    const { device: d, scene } = this;
    const lay = layout(scene.box, scene.ground, budget);
    this.lay = lay;
    const [nx, ny, nz] = lay.dims, n = nx * ny * nz;
    const { flags, near, frontal, shape, hub, wings } = solidify(scene, lay, this.grip);
    this.frontal = frontal;

    const buf = (size, usage) => d.createBuffer({ size, usage });
    const S = GPUBufferUsage.STORAGE, C = GPUBufferUsage.COPY_DST, U = GPUBufferUsage.UNIFORM;
    const fill = (b, data) => d.queue.writeBuffer(b, 0, data);
    this.f = [buf(n * this.each, S | C), buf(n * this.each, S | C)];
    const flagB = buf(n * 4, S | C), vel = buf(n * 16, S);
    fill(flagB, flags);
    this.setSkin(near); this.setWings(wings);
    // Start with the wind already blowing everywhere. Boundary cells are never
    // rewritten, so they keep feeding in clean wind from both buffers.
    const uu = 1.5 * U0 * U0, row = this.half ? new Uint16Array(n + n % 2) : new Float32Array(n);
    DIRS.forEach((e, i) => {
      const eu = e[0] * U0;
      const v = W(i) * (3 * eu + 4.5 * eu * eu - uu);
      row.fill(this.half ? toHalf(v * SMALL) : v);
      for (const b of this.f) d.queue.writeBuffer(b, i * n * this.each / 19, row, 0, n);
    });
    this.params = buf(80, U | C);
    this.force = buf(16, S | C | GPUBufferUsage.COPY_SRC);
    this.read = buf(16, GPUBufferUsage.MAP_READ | C);
    this.parts = buf(MOST * 48, S | C | GPUBufferUsage.COPY_SRC);
    this.score = buf(GY * GZ * 8, S | C | GPUBufferUsage.COPY_SRC);
    this.flight = nx / U0;                       // steps for the wind to cross the tunnel
    this.aim(scene.box);
    this.fillParticles(0, MOST, true);

    const compute = async code => {
      const module = d.createShaderModule({ code });
      return d.createComputePipelineAsync({ layout: 'auto', compute: { module, entryPoint: 'main' } });
    };
    [this.step, this.field, this.move, this.lift] = await Promise.all([STEP(this.half, this.grip, hub), FIELD(this.half, this.grip, hub), MOVE, LIFT(this.half)].map(compute));
    const bind = (p, list) => d.createBindGroup({ layout: p.getBindGroupLayout(0),
      entries: list.map((x, i) => ({ binding: i, resource: x.buffer ? x : { buffer: x } })) });
    const [A, B] = this.f;
    // Each step within a batch has its own wheel angle, and the last slot is where they end up
    const wheelB = hub && buf(384, U | C), at = k => hub ? [wheelB, { buffer: this.turn, offset: k * 256, size: 16 }] : [];
    this.turn = hub ? buf((TURNS + 1) * 256, U | C) : null;
    if (hub) fill(wheelB, shape);
    this.flagB = flagB;
    this.link = () => {
      this.stepG = [[A, B], [B, A]].map(ab => Array.from({ length: hub ? TURNS : 1 }, (_, k) => bind(this.step, [...ab, flagB, this.params, this.skin, ...at(k)])));
      this.fieldG = [A, B].map(x => bind(this.field, [x, vel, flagB, this.params, this.force, this.skin, ...at(TURNS)]));
      this.liftG = [A, B].map(x => bind(this.lift, [x, this.rowB, this.nearB, this.params]));
      this.moveG = bind(this.move, [this.parts, vel, flagB, this.params, this.score, this.plateB]);
    };
    this.link();
    this.side = 0;
    await this.buildDrawing();
    this.sum = [0, 0]; this.avg = null; this.samples = 0;
  }

  setSkin(near) {
    const old = this.skin, d = this.device;
    this.skin = d.createBuffer({ size: Math.max(64, near.byteLength), usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
    d.queue.writeBuffer(this.skin, 0, near);
    if (old) d.queue.onSubmittedWorkDone().then(() => old.destroy()).catch(() => {});
  }
  setWings(w) {
    const d = this.device, old = [this.rowB, this.nearB, this.plateB], U = GPUBufferUsage;
    [this.rowB, this.nearB, this.plateB] = [w.rows, w.cells, w.plates].map(x => { const b = d.createBuffer({ size: x.byteLength, usage: U.STORAGE | U.COPY_DST | U.COPY_SRC }); d.queue.writeBuffer(b, 0, x); return b; });
    this.rowN = w.count; this.rowPart = w.part; this.push = null;
    if (old[0]) d.queue.onSubmittedWorkDone().then(() => old.forEach(b => b.destroy())).catch(() => {});
  }
  /** Which way each wing is being pushed: up is positive, as a share of the wind's own push on its area. Follows a running average.
   *  Answers [{ part, lift }], part being its place in scene.spans. */
  async wings() {
    const d = this.device, from = this.rowB, n = this.rowN, part = this.rowPart;
    if (!n || this.dead || this.asking) return this.push || [];
    this.asking = true;
    const b = d.createBuffer({ size: from.size, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
    try {
      const e = d.createCommandEncoder();
      e.copyBufferToBuffer(from, 0, b, 0, from.size); d.queue.submit([e.finish()]);
      await b.mapAsync(GPUMapMode.READ);
      const f = new Float32Array(b.getMappedRange()), sum = new Map();
      for (let i = 0; i < n; i++) {
        const s = sum.get(part[i]) || [0, 0];
        s[0] += f[i * 8 + 6]; s[1] += f[i * 8 + 2]; sum.set(part[i], s);
      }
      if (from !== this.rowB) return [];              // changed meanwhile
      const now = [...sum].map(([k, [z, area]]) => ({ part: k, lift: z / (0.5 * U0 * U0 * area) }));
      this.push = this.push ? now.map((x, i) => ({ part: x.part, lift: 0.85 * this.push[i].lift + 0.15 * x.lift })) : now;
      return this.push;
    } catch { return []; } finally { this.asking = false; b.destroy(); }
  }
  /** Where particles start, a window a bit larger than the model's outline, and where to look at what they lost: just behind it. */
  aim(b) {
    const { lay } = this, [nx, ny, nz] = lay.dims, g = k => [(b.min[k] - lay.origin[k]) / lay.dx, (b.max[k] - lay.origin[k]) / lay.dx];
    this.report = Math.min(nx - 4, g(0)[1] + 0.25 * (g(0)[1] - g(0)[0]));
    const [y0, y1] = g(1), [z0, z1] = g(2), my = 0.12 * (y1 - y0) + 0.12 * (z1 - z0), mz = 0.35 * (z1 - z0);
    this.emit = [Math.max(1.5, y0 - my), Math.max(1, z0 - mz), Math.min(ny - 2.5, y1 + my), Math.min(nz - 2.5, z1 + mz)];
  }

  /** Change the parts on the model while the air keeps moving. The model itself has to be the same.
   *  Answers false if they need a bigger tunnel, so the wind has to be started again. */
  async reshape(scene) {
    const { lay } = this, end = lay.dims.map((n, k) => lay.origin[k] + n * lay.dx), was = this.first ??= this.scene.box;
    for (let k = 0; k < 3; k++) {
      if (end[k] - scene.box.max[k] < 0.6 * (end[k] - was.max[k])) return false;
      if (!(k === 2 && scene.ground) && scene.box.min[k] - lay.origin[k] < 0.6 * (was.min[k] - lay.origin[k])) return false;
    }
    const job = this.job = (this.job || 0) + 1;
    this.worker ??= new Worker('/reshape.js', { type: 'module' });
    this.drop?.();
    const r = await new Promise((done, fail) => {
      this.drop = () => done(null);
      const on = e => { if (e.data.job === job) { this.worker.removeEventListener('message', on); e.data.error ? fail(new Error(e.data.error)) : done(e.data); } };
      this.worker.addEventListener('message', on);
      this.worker.onerror = () => fail(new Error('The part couldn\'t be put in the wind.'));
      this.worker.postMessage({ job, scene, lay, grip: this.grip });
    });
    if (!r || this.dead || job !== this.job) return true;            // moved again meanwhile
    this.device.queue.writeBuffer(this.flagB, 0, r.flags);
    this.setSkin(r.near); this.setWings(r.wings);
    this.link();
    this.scene = scene; this.frontal = r.frontal; this.aim(scene.box);
    this.sum = [0, 0]; this.avg = null; this.samples = 0; this.since = this.time;
    return true;
  }
  /** True once the air has had time to settle round the model as it is now. */
  get formed() { return this.time > (this.since ? this.since + 0.6 * this.flight : this.flight); }

  /** Draw the separate parts, as loose triangles. */
  showParts(flat) {
    const d = this.device, old = this.extra;
    this.extraN = flat.length / 3; this.look = (this.look || 0) + 1;
    this.extra = this.extraN ? d.createBuffer({ size: flat.length * 4, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST }) : null;
    if (this.extra) d.queue.writeBuffer(this.extra, 0, flat);
    if (old) d.queue.onSubmittedWorkDone().then(() => old.destroy()).catch(() => {});
  }

  /** Queue particles for release. At the start the scouts go first and the rest wait for what they find. */
  fillParticles(from, to, first) {
    const p = new Float32Array((to - from) * 12), wait = first ? 1.15 * this.report / U0 : 0;
    for (let i = from; i < to; i++) p[(i - from) * 12 + 3] = -Math.random() * this.flight - (i % SCOUT ? wait : 0) - 1;
    this.device.queue.writeBuffer(this.parts, from * 48, p);
  }
  setCount(n) {
    n = Math.max(1000, Math.min(MOST, Math.round(n)));
    if (n > this.count) this.fillParticles(this.count, n, this.time < this.report / U0);
    this.count = n;
  }

  async buildDrawing() {
    const { device: d, scene } = this;
    this.ctx = this.canvas.getContext('webgpu');
    this.format = navigator.gpu.getPreferredCanvasFormat();
    this.ctx.configure({ device: d, format: this.format, alphaMode: 'opaque' });
    const V = GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST;
    const flat = [], turning = [];           // wheels are drawn on their own, so they can spin
    for (let t = 0; t < (scene.partsFrom ?? scene.idx.length); t += 3) {
      const o = scene.owner ? scene.owner[t / 3] : -1, w = scene.wheels?.[o];
      for (let i = t; i < t + 3; i++) {
        const q = scene.idx[i] * 3;
        if (!w) flat.push(scene.pos[q], scene.pos[q + 1], scene.pos[q + 2]);
        else turning.push(scene.pos[q], scene.pos[q + 1], scene.pos[q + 2], ...w.c, w.axis[0], w.axis[1], w.r, w.rim / w.r);
      }
    }
    for (const w of scene.wheels || []) if (w.rim > 0) {
      const { pos, idx } = wheelMesh(w).metal;
      for (const i of idx) turning.push(pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2], ...w.c, w.axis[0], w.axis[1], w.r, w.rim / w.r);
    }
    this.wheelN = turning.length / 10;
    if (this.wheelN) {
      this.wheelMesh = d.createBuffer({ size: turning.length * 4, usage: V });
      d.queue.writeBuffer(this.wheelMesh, 0, new Float32Array(turning));
    }
    this.mesh = d.createBuffer({ size: Math.max(36, flat.length * 4), usage: V });
    this.meshN = flat.length / 3;
    d.queue.writeBuffer(this.mesh, 0, new Float32Array(flat));
    const big = Math.max(...[0, 1, 2].map(k => scene.box.max[k] - scene.box.min[k])), r = big * 8, z = -big * 0.002;
    this.road = d.createBuffer({ size: 72, usage: V });
    d.queue.writeBuffer(this.road, 0, new Float32Array([-r, -r, z, r, -r, z, r, r, z, -r, -r, z, r, r, z, -r, r, z]));
    this.gridSize = big / 5;
    this.cam = d.createBuffer({ size: 144, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    const module = d.createShaderModule({ code: DRAW });
    const layout = d.createBindGroupLayout({ entries: [
      { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: {} },
      { binding: 1, visibility: GPUShaderStage.VERTEX, buffer: { type: 'read-only-storage' } }] });
    const pl = d.createPipelineLayout({ bindGroupLayouts: [layout] });
    const make = (vs, fs, buffers, blend, write) => d.createRenderPipelineAsync({
      layout: pl, vertex: { module, entryPoint: vs, buffers },
      fragment: { module, entryPoint: fs, targets: [{ format: this.format, blend }] },
      primitive: { topology: 'triangle-list' }, multisample: { count: 4 },
      depthStencil: { format: 'depth24plus', depthWriteEnabled: write, depthCompare: 'less' } });
    const vb = [{ arrayStride: 12, attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x3' }] }];
    const over = { color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha' }, alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' } };
    const wb = [{ arrayStride: 40, attributes: [0, 12, 24].map((offset, k) => ({ shaderLocation: k, offset, format: k < 2 ? 'float32x3' : 'float32x4' })) }];
    [this.wheelP, this.meshP, this.roadP, this.dustP] = await Promise.all([
      make('wheelV', 'wheelF', wb, undefined, true),
      make('meshV', 'meshF', vb, undefined, true), make('meshV', 'roadF', vb, undefined, true),
      make('dustV', 'dustF', [], over, false)]);
    this.drawG = d.createBindGroup({ layout, entries: [
      { binding: 0, resource: { buffer: this.cam } }, { binding: 1, resource: { buffer: this.parts } }] });
  }

  /** Steps per second the chosen speed would need, before the card's own limit. */
  wanted(speed) {
    // At 60 mph the wind takes about 2.5 seconds to pass the model
    const len = (this.scene.box.max[0] - this.scene.box.min[0]) / this.lay.dx;
    return len / U0 / 2.5 * (speed / 26.8);
  }

  /** Queue some steps of air and particles. */
  advance(enc, steps) {
    const { device: d, scene } = this, [nx, ny, nz] = this.lay.dims;
    const p = new ArrayBuffer(80), u = new Uint32Array(p), f = new Float32Array(p);
    u.set([nx, ny, nz, nx * ny * nz]);
    f.set(this.emit, 4);
    f[8] = steps; u[9] = ++this.frame; f[10] = this.flight; f[11] = U0; u[12] = this.count; f[13] = this.report;
    f[14] = this.nu * U0 / (this.speed * this.lay.dx);        // real air's viscosity, in cells and steps
    f[15] = 0.25 * (this.sway ?? 0.3); f[16] = this.time % (1e4 * this.flight);
    d.queue.writeBuffer(this.params, 0, p);
    d.queue.writeBuffer(this.force, 0, new Int32Array(4));
    if (this.turn) {
      const road = new Float32Array((TURNS + 1) * 64);
      for (let k = 0; k <= TURNS; k++) road[k * 64] = scene.still ? 0 : (this.time + (k < TURNS ? k + 1 : steps)) * U0;
      d.queue.writeBuffer(this.turn, 0, road);
    }
    const wg = visits(nx * ny * nz);
    const c = enc.beginComputePass();
    for (let i = 0; i < steps; i++) {
      c.setPipeline(this.step);
      c.setBindGroup(0, this.stepG[this.side][this.turn ? i % TURNS : 0]);
      c.dispatchWorkgroups(...wg);
      this.side ^= 1;
      if (this.rowN) { c.setPipeline(this.lift); c.setBindGroup(0, this.liftG[this.side]); c.dispatchWorkgroups(this.rowN); }
    }
    c.setPipeline(this.field); c.setBindGroup(0, this.fieldG[this.side]); c.dispatchWorkgroups(...wg);
    c.setPipeline(this.move); c.setBindGroup(0, this.moveG); c.dispatchWorkgroups(Math.ceil(this.count / 64));
    c.end();
    this.time += steps;
  }

  /** Advance the air and draw one frame. */
  tick(camera, speed, theme, dt) {
    // Redrawing faster than about 75 times a second only takes time away from the air
    this.skipped += dt;
    if (this.dead || this.busy > 1 || this.skipped < 0.0125) return;
    // Paused, with nothing on the picture changing: leave the card alone
    const seen = [camera.matrixWorld.elements.join(), camera.projectionMatrix.elements.join(), this.canvas.clientWidth, this.canvas.clientHeight, this.calm, this.count, theme.bg[0], this.extraN, this.look || 0].join();
    if (!this.running && seen === this.seen) { this.skipped = 0; return; }
    this.seen = seen;
    dt = this.skipped; this.skipped = 0;
    const { device: d } = this, enc = d.createCommandEncoder();
    let steps = 0;
    if (this.running) {
      this.credit = Math.min((this.credit || 0) + this.wanted(speed) * Math.min(dt, 0.1), 200);
      // At most two batches wait on the card, so the time between frames shows how it's keeping up.
      // Grow batches while the picture is smooth, shrink them when it drops under about 30 a second.
      this.perFrame = Math.max(2, Math.min(60, this.perFrame * (dt > 1 / 28 ? 0.93 : dt < 1 / 40 ? 1.03 : 1)));
      const can = Math.max(2, Math.floor(this.perFrame));
      steps = Math.min(can, Math.floor(this.credit / 2) * 2);
      this.credit = Math.min(this.credit - steps, can);
    }
    if (this.running) {        // steps per second over the last second or so, idle frames included
      const keep = Math.exp(-dt / 1.5);
      this.didSteps = (this.didSteps || 0) * keep + steps;
      this.didTime = (this.didTime || 0) * keep + dt;
      this.rate = this.didSteps / this.didTime;
    }
    if (steps > 0) this.advance(enc, steps);
    const reading = steps > 0 && this.read.mapState === 'unmapped';
    if (reading) enc.copyBufferToBuffer(this.force, 0, this.read, 0, 16);
    this.draw(enc, camera, theme);
    d.queue.submit([enc.finish()]);
    this.busy++;
    d.queue.onSubmittedWorkDone().then(() => {
      this.busy--;
    }).catch(() => {});
    if (reading) this.read.mapAsync(GPUMapMode.READ).then(() => {
      const v = new Int32Array(this.read.getMappedRange().slice(0));
      this.read.unmap();
      const q = 0.5 * U0 * U0 * this.frontal, now = [v[0] / 1e6 / q, v[2] / 1e6 / q];
      this.last = now;
      // Ignore the start-up, then keep a running average
      if (this.time > this.flight * 0.8) {
        this.samples++;
        const a = Math.max(0.004, 1 / this.samples);
        this.avg = this.avg ? this.avg.map((x, i) => x + (now[i] - x) * a) : now;
      }
    }).catch(() => {});
  }

  draw(enc, camera, theme) {
    const { device: d, canvas: cv } = this;
    const dpr = Math.min(devicePixelRatio, this.sharp ?? 2), w = Math.max(1, Math.round(cv.clientWidth * dpr)), h = Math.max(1, Math.round(cv.clientHeight * dpr));
    if (cv.width !== w || cv.height !== h || !this.color) {
      cv.width = w; cv.height = h;
      this.color?.destroy(); this.depth?.destroy();
      const T = format => d.createTexture({ size: [w, h], format, sampleCount: 4, usage: GPUTextureUsage.RENDER_ATTACHMENT });
      this.color = T(this.format); this.depth = T('depth24plus');
    }
    camera.updateMatrixWorld();
    const m = camera.projectionMatrix.clone().multiply(camera.matrixWorldInverse).elements, u = new Float32Array(36);
    u.set(m);
    for (let c = 0; c < 4; c++) u[c * 4 + 2] = 0.5 * (m[c * 4 + 2] + m[c * 4 + 3]);   // depth runs 0..1 here
    u.set([...this.lay.origin, this.lay.dx], 16);
    u.set([camera.position.x, camera.position.y, camera.position.z, 1], 20);
    u.set([w / 2, h / 2, 1.15 * dpr, 0.7 * (this.calm ?? 0.3)], 24);
    u.set([...theme.model, this.gridSize], 28);
    u.set([...theme.bg, this.scene.still ? 0 : this.time * U0 * this.lay.dx], 32);      // last one: how far the road has moved
    d.queue.writeBuffer(this.cam, 0, u);
    const r = enc.beginRenderPass({
      colorAttachments: [{ view: this.color.createView(), resolveTarget: this.ctx.getCurrentTexture().createView(),
        clearValue: { r: theme.bg[0], g: theme.bg[1], b: theme.bg[2], a: 1 }, loadOp: 'clear', storeOp: 'discard' }],
      depthStencilAttachment: { view: this.depth.createView(), depthClearValue: 1, depthLoadOp: 'clear', depthStoreOp: 'discard' } });
    r.setBindGroup(0, this.drawG);
    if (this.scene.ground && camera.position.z > 0) { r.setPipeline(this.roadP); r.setVertexBuffer(0, this.road); r.draw(6); }
    r.setPipeline(this.meshP); r.setVertexBuffer(0, this.mesh); r.draw(this.meshN);
    if (this.extra) { r.setVertexBuffer(0, this.extra); r.draw(this.extraN); }
    if (this.wheelN) { r.setPipeline(this.wheelP); r.setVertexBuffer(0, this.wheelMesh); r.draw(this.wheelN); }
    r.setPipeline(this.dustP); r.draw(6, this.count);
    r.end();
  }

  /** How many times slower than real life the picture is running. */
  slowdown(speed) {
    if (!this.rate) return null;
    return 1 / (this.rate * U0 * this.lay.dx / speed);
  }

  destroy() {
    this.dead = true;
    this.worker?.terminate();
    this.device?.destroy();
  }
}
