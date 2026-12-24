// 3D view. World axes match the solver: wind blows towards +x, z is up, metres.
import * as THREE from 'three';
import { OrbitControls } from '/vendor/OrbitControls.js';
import { LineSegments2 } from '/vendor/lines/LineSegments2.js';
import { LineSegmentsGeometry } from '/vendor/lines/LineSegmentsGeometry.js';
import { LineMaterial } from '/vendor/lines/LineMaterial.js';
import { Arranger } from '/arrange.js';
import { guess } from '/orient.js';
import { guessWheels, placeWheels, wheelMesh, ownerOf } from '/wheels.js';
import { FocusBox } from '/focus.js';
import { airMap, bestSpot, filled, wingShape } from '/wing.js';
import { WheelDrag } from '/wheeldrag.js';
import { PartDrag } from '/partdrag.js';

const dark = matchMedia('(prefers-color-scheme: dark)');
const still = matchMedia('(prefers-reduced-motion: reduce)');
const canvas = document.getElementById('view');
const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
const scene = new THREE.Scene();
export const camera = new THREE.PerspectiveCamera(35, 1, 0.01, 1000);
camera.up.set(0, 0, 1);
const controls = new OrbitControls(camera, canvas);
controls.enableDamping = !still.matches;
scene.add(new THREE.HemisphereLight(0xffffff, 0x8a8f96, 2.0));
const sun = new THREE.DirectionalLight(0xffffff, 1.8);
sun.position.set(-3, -4, 6);
scene.add(sun);
const stage = new THREE.Group();
scene.add(stage);

// Blue, grey, red: the grey middle means "same as the open air"
const ARMS = {
  light: ['#0e3d7e', '#257de0', '#9dc8f7', '#e4e4e4', '#f5b0a8', '#dc3c3d', '#8a1420'],
  dark: ['#9dc8f7', '#338ced', '#1757ac', '#4a4a4a', '#a8322f', '#eb6263', '#ffc0b8'],
};
let ramp;
function buildRamp() {
  const stops = ARMS[dark.matches ? 'dark' : 'light'].map(c => new THREE.Color(c));
  ramp = new Float32Array(256 * 3);
  const c = new THREE.Color();
  for (let i = 0; i < 256; i++) {
    const t = i / 255 * (stops.length - 1), k = Math.min(stops.length - 2, Math.floor(t));
    c.lerpColors(stops[k], stops[k + 1], t - k);
    ramp.set([c.r, c.g, c.b], i * 3);
  }
  scene.background = new THREE.Color(dark.matches ? '#101113' : '#f3f4f5');
}
buildRamp();

/** flip: high values blue, low ones red. */
function paint(values, lo, mid, hi, flip) {
  const out = new Float32Array(values.length * 3);
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    const t = v < mid ? 0.5 * (v - lo) / (mid - lo) : 0.5 + 0.5 * (v - mid) / (hi - mid);
    const k = Math.max(0, Math.min(255, Math.round((flip ? 1 - t : t) * 255))) * 3;
    out[i * 3] = ramp[k]; out[i * 3 + 1] = ramp[k + 1]; out[i * 3 + 2] = ramp[k + 2];
  }
  return out;
}

export function drawLegend(cv) {
  const g = cv.getContext('2d'), c = new THREE.Color();
  for (let x = 0; x < cv.width; x++) {
    const k = Math.round(x / (cv.width - 1) * 255) * 3;
    g.fillStyle = '#' + c.setRGB(ramp[k], ramp[k + 1], ramp[k + 2]).getHexString();
    g.fillRect(x, 0, 1, cv.height);
  }
}

let awake = 0, drawn = 0, lastView = '';
const partMesh = new Map();        // id: { pos, idx, sealed, geo }, kept because big ones are slow to rebuild
let partsShown = [];
function clearParts() {
  for (const p of partsShown) for (const m of p.meshes) { stage.remove(m); m.material.dispose(); }
  partsShown = [];
}
function clear() {
  stir();
  clearParts();
  if (body) stage.remove(body);        // kept, because big models are slow to rebuild
  stage.remove(arranger.group);
  stage.traverse(o => { o.geometry?.dispose(); o.material?.dispose?.(); });
  stage.clear();
  floor = wing = null;
  focusBox?.hide();
  particles = calmLines = null;
}

const grey = () => new THREE.MeshStandardMaterial({
  color: dark.matches ? '#9aa0a6' : '#b9bec4', roughness: 0.75, flatShading: false, side: THREE.DoubleSide });

function creased(pos, idx) {
  // Smooth shading, except where a face turns more than 30 degrees from its neighbours: those edges stay sharp
  const flat = new Float32Array(idx.length), soft = new Float32Array(pos.length), p = new Float32Array(idx.length * 3), nor = new Float32Array(idx.length * 3);
  for (let t = 0; t < idx.length; t += 3) {
    const a = idx[t] * 3, b = idx[t + 1] * 3, c = idx[t + 2] * 3;
    const ux = pos[b] - pos[a], uy = pos[b + 1] - pos[a + 1], uz = pos[b + 2] - pos[a + 2];
    const vx = pos[c] - pos[a], vy = pos[c + 1] - pos[a + 1], vz = pos[c + 2] - pos[a + 2];
    const n = [uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx], l = Math.hypot(...n) || 1;
    for (const q of [a, b, c]) for (let k = 0; k < 3; k++) soft[q + k] += n[k];      // bigger faces count for more
    for (let k = 0; k < 3; k++) flat[t + k] = n[k] / l;
  }
  for (let i = 0; i < idx.length; i++) {
    const q = idx[i] * 3, t = i - i % 3, l = Math.hypot(soft[q], soft[q + 1], soft[q + 2]) || 1;
    const same = (soft[q] * flat[t] + soft[q + 1] * flat[t + 1] + soft[q + 2] * flat[t + 2]) / l > 0.866;
    for (let k = 0; k < 3; k++) { p[i * 3 + k] = pos[q + k]; nor[i * 3 + k] = same ? soft[q + k] / l : flat[t + k]; }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(p, 3));
  g.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
  return g;
}

let floor = null;        // hidden while the camera is below it, so the underside can be seen
function ground(box, z, open) {
  const s = Math.max(box.max.x - box.min.x, box.max.y - box.min.y) * 5;
  const cx = (box.min.x + box.max.x) / 2, cy = (box.min.y + box.max.y) / 2;
  const m = new THREE.Mesh(new THREE.PlaneGeometry(s, s),
    new THREE.MeshBasicMaterial({ color: dark.matches ? '#1c1e20' : '#e6e8ea', side: THREE.DoubleSide }));
  m.position.set(cx, cy, z - s * 1e-4);
  const grid = new THREE.GridHelper(s, 40, dark.matches ? '#303336' : '#d3d7da', dark.matches ? '#303336' : '#d3d7da');
  grid.rotation.x = Math.PI / 2;
  grid.position.set(cx, cy, z);
  if (!open) stage.add(m);
  stage.add(grid);
  floor = { z, parts: [m, grid] };
}

function windArrow(box, R) {
  const s = box.getSize(new THREE.Vector3()), big = Math.max(s.x, s.y, s.z), c = box.getCenter(new THREE.Vector3());
  const col = dark.matches ? 0x338ced : 0x1b64be;
  if (R) {          // clear of the rings
    for (const k of [-1, 0, 1]) stage.add(new THREE.ArrowHelper(new THREE.Vector3(1, 0, 0),
      new THREE.Vector3(c.x - 1.7 * R, c.y + k * R * 0.3, c.z), R * 0.5, col, R * 0.16, R * 0.08));
    return;
  }
  for (const k of [-1, 0, 1]) {
    stage.add(new THREE.ArrowHelper(new THREE.Vector3(1, 0, 0),
      new THREE.Vector3(box.min.x - big * 0.55, c.y + k * s.y * 0.3, c.z), big * 0.36, col, big * 0.1, big * 0.05));
  }
}

let placed = null, live = null, liveSpeed = () => 27;
let focus = new THREE.Box3(new THREE.Vector3(-1, -1, 0), new THREE.Vector3(1, 1, 1));
export function fit(mode) {
  const c = focus.getCenter(new THREE.Vector3()), r = focus.getSize(new THREE.Vector3()).length() / 2;
  const d = r / Math.sin(camera.fov * Math.PI / 360) * (camera.aspect < 1.2 ? 1.35 : 1.08);
  const dir = mode === 'side' ? new THREE.Vector3(0, -1, 0.02) : mode === 'wing' ? new THREE.Vector3(0.3, -1, 0.16) : mode === 'top' ? new THREE.Vector3(-0.001, -0.02, 1)
    : new THREE.Vector3(mode === 'drag' ? 0.72 : -0.72, -0.8, 0.45);        // drag: from behind, where most suction is
  controls.target.copy(c);
  camera.position.copy(c).addScaledVector(dir.normalize(), d);
  camera.near = r / 100; camera.far = r * 60;
  camera.updateProjectionMatrix();
}

// ---- model before a test
let model = null, body = null, pose = null, tween = null;
export function setModel(buf, sealed = true) {
  body?.geometry.dispose(); body = pose = tween = null;
  const [nv, nf] = new Uint32Array(buf, 0, 2);
  model = { pos: new Float32Array(buf, 8, nv * 3), idx: new Uint32Array(buf, 8 + nv * 12, nf * 3), sealed };
}
export const guessPosition = () => guess(model.pos, model.idx);

// A pose is a turn about a point in the file, and where that point sits in the tunnel
const matrixOf = p => new THREE.Matrix4().compose(p.at, p.q, new THREE.Vector3(p.scale, p.scale, p.scale))
  .multiply(new THREE.Matrix4().makeTranslation(-p.pivot.x, -p.pivot.y, -p.pivot.z));
function setPose(p) {
  pose = p;
  p.matrix = matrixOf(p);
  body.matrix.copy(p.matrix);
  body.matrixWorldNeedsUpdate = true;
}
let turned = () => {}, chosen = () => {}, held = null;
const arranger = new Arranger({ host: canvas.parentElement, canvas, camera, controls, pose: () => pose,
  spin(q) {
    tween = null;
    held ??= pose;
    setPose({ ...held, q: q.clone().multiply(held.q) });
  },
  onTurn: R => { held = null; turned(R); }, onPick: (...a) => chosen(...a) });
/** Positioning on or off. onTurn gets a 3x3 turn; onPick gets what was picked, the file axis and its sign. */
export function arrange(on, onTurn, onPick) {
  arranger.on = on; arranger.setPick(null); held = null;
  if (on) { turned = onTurn; chosen = onPick; }
}
export const setPick = what => arranger.setPick(what);
export function measure(rot) {
  // Size of the turned model in file units
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity], p = model.pos;
  for (let i = 0; i < p.length; i += 3) for (let k = 0; k < 3; k++) {
    const v = rot[k][0] * p[i] + rot[k][1] * p[i + 1] + rot[k][2] * p[i + 2];
    if (v < lo[k]) lo[k] = v; if (v > hi[k]) hi[k] = v;
  }
  return { lo, hi, size: hi.map((h, k) => h - lo[k]) };
}
/** Points of the model in the car's own frame, before any nose-up or side wind. */
function carFrame(rot, scale) {
  const m = measure(rot), c = [(m.lo[0] + m.hi[0]) / 2, (m.lo[1] + m.hi[1]) / 2, m.lo[2]];
  return { size: m.size.map(x => x * scale), to: p => rot.map((r, k) => (r[0] * p[0] + r[1] * p[1] + r[2] * p[2] - c[k]) * scale),
    back: p => { const q = p.map((x, k) => x / scale + c[k]); return [0, 1, 2].map(k => rot[0][k] * q[0] + rot[1][k] * q[1] + rot[2][k] * q[2]); } };
}
export function fitWheels(rot, scale, own) {
  const f = carFrame(rot, scale), p = new Float32Array(model.pos.length);
  for (let i = 0; i < p.length; i += 3) p.set(f.to([model.pos[i], model.pos[i + 1], model.pos[i + 2]]), i);
  return { ...guessWheels(p, model.idx, f.size, own), length: f.size[0] };
}
let wheels = null;       // { list, own } in world space
export const wheelList = () => wheels?.list.map(({ grip, ...w }) => w) || null;
function drawWheels() {
  const dim = dark.matches, blue = dim ? '#338ced' : '#1b64be';
  for (const w of wheels.list) {
    const turn = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), new THREE.Vector3(...w.axis));
    const add = (g, color, at = [0, 0, 0]) => {
      const m = new THREE.Mesh(g, new THREE.MeshStandardMaterial({ color, roughness: 0.7 }));
      m.position.set(...at).applyQuaternion(turn).add(new THREE.Vector3(...w.c));
      m.quaternion.copy(turn);
      stage.add(m);
      return m;
    };
    // An unseen disc over the whole wheel, so it can be picked up anywhere, gaps between spokes included
    w.grip = add(new THREE.CylinderGeometry(w.r * 1.04, w.r * 1.04, w.w, 32), blue);
    w.grip.material.visible = false;
    if (wheels.own) {        // the model's own wheel: just show which part will spin
      for (const s of [-1, 1]) add(new THREE.TorusGeometry(w.r * 1.03, w.r * 0.02, 8, 64).rotateX(Math.PI / 2), blue, [0, s * w.w * 0.52, 0]);
      continue;
    }
    const { tyre, metal } = wheelMesh({ ...w, c: [0, 0, 0], axis: [0, 1, 0] }), rubber = [];
    for (let t = 0; t < tyre.idx.length; t += 3) {
      const far = Math.max(...[0, 1, 2].map(k => Math.hypot(tyre.pos[tyre.idx[t + k] * 3], tyre.pos[tyre.idx[t + k] * 3 + 2])));
      (far > w.rim * 1.002 ? rubber : metal.idx).push(...[0, 1, 2].map(k => tyre.idx[t + k] + (far > w.rim * 1.002 ? 0 : metal.pos.length / 3)));
    }
    for (const [pos, idx, color] of [[tyre.pos, rubber, dim ? '#2f3235' : '#4a4e52'], [[...metal.pos, ...tyre.pos], metal.idx, '#b4bac0']]) {
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3)); g.setIndex(idx);
      add(creased(g.attributes.position.array, g.index.array), color);
    }
  }
}
// ---- the focus box. Kept in the file's own coordinates, so it stays on the same part when a car is imported again with changes
let focusBox = null, focusSaid = () => {};
/** spec: { c: middle in the file, size: metres } or null for the default spot. */
export function showFocus(spec, said) {
  focusSaid = said;
  const all = body ? new THREE.Box3().setFromObject(body) : placed.box, L = all.max.x - all.min.x, H = all.max.z - all.min.z, b = new THREE.Box3();
  const near = all.clone().expandByScalar(0.1 * L), c = spec && new THREE.Vector3(...spec.c).applyMatrix4(placed.matrix);
  if (c && near.containsPoint(c)) b.setFromCenterAndSize(c, new THREE.Vector3(...spec.size));
  else b.set(new THREE.Vector3(all.max.x - 0.15 * L, all.min.y - 0.02 * L, all.min.z + 0.5 * H), new THREE.Vector3(all.max.x + 0.02 * L, all.max.y + 0.02 * L, all.min.z + 0.92 * H));
  focusBox.show(stage, b, all, '#f2b33d');
  tellFocus(b, false);
}
function tellFocus(b, done) {
  const c = b.getCenter(new THREE.Vector3()).applyMatrix4(placed.matrix.clone().invert());
  focusSaid({ c: c.toArray(), size: b.getSize(new THREE.Vector3()).toArray() }, done);
}
/** Its corners in the tunnel, for the solver. */
export const focusCorners = () => focusBox.box && { min: focusBox.box.min.toArray(), max: focusBox.box.max.toArray() };

// ---- trying a wing in the recorded air
let wing = null;           // { map, mesh, plane, spot, say }
function putWing(p) {
  if (!wing || !p) return;
  wing.spot = p;
  wing.mesh.position.set(p.x, 0, p.z);
  wing.mesh.rotation.y = -p.angle * Math.PI / 180;       // lined up with the air that reaches it
  wing.say(p);
}
{
  const ray = new THREE.Raycaster();
  let held = false;
  const reach = e => {
    const b = canvas.getBoundingClientRect();
    ray.setFromCamera(new THREE.Vector2((e.clientX - b.left) / b.width * 2 - 1, 1 - (e.clientY - b.top) / b.height * 2), camera);
    return ray;
  };
  const middle = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0), hit = new THREE.Vector3();
  canvas.parentElement.addEventListener('pointerdown', e => {
    if (!wing || e.button !== 0 || e.target !== canvas || !reach(e).intersectObject(wing.grip, false).length) return;
    e.stopPropagation(); e.preventDefault();
    const p = ray.ray.intersectPlane(middle, hit);
    held = p ? { x: p.x - wing.spot.x, z: p.z - wing.spot.z } : { x: 0, z: 0 };
    controls.enabled = false; canvas.style.cursor = 'grabbing';
  }, true);
  addEventListener('pointermove', e => {
    if (!wing) return;
    if (!held) { if (e.target === canvas && !e.buttons) canvas.style.cursor = reach(e).intersectObject(wing.grip, false).length ? 'grab' : ''; return; }
    if (reach(e).ray.intersectPlane(middle, hit)) putWing(wing.map.at(hit.x - held.x, hit.z - held.z));
  });
  for (const k of ['pointerup', 'pointercancel']) addEventListener(k, () => {
    if (!held) return;
    held = false; controls.enabled = true; canvas.style.cursor = '';
  });
}
/** Colour the air by how well a wing would work in it, and put one at the best spot. */
function wingMap(d, box, say) {
  const m = airMap(d);
  if (!m) return void say(null);
  const n = m.nx * m.nz, P = new Float32Array(n * 3), C = new Float32Array(n * 4), q = filled(m), rgb = paint(q, 0, 1, 1.5, true), idx = [];
  for (let j = 0; j < m.nz; j++) for (let i = 0; i < m.nx; i++) {
    const k = j * m.nx + i, ok = isFinite(q[k]);
    P.set([m.x0 + i * m.step, 0, m.z0 + j * m.step], k * 3);
    C.set(ok ? [rgb[k * 3], rgb[k * 3 + 1], rgb[k * 3 + 2], 0.85] : [0, 0, 0, 0], k * 4);
    if (i && j) {
      const s = [k - m.nx - 1, k - m.nx, k, k - 1];
      if (s.every(c => isFinite(q[c]))) idx.push(s[0], s[1], s[2], s[0], s[2], s[3]);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(P, 3));
  g.setAttribute('color', new THREE.BufferAttribute(C, 4));
  g.setIndex(idx);
  stage.add(new THREE.Mesh(g, new THREE.MeshBasicMaterial({ vertexColors: true, transparent: true, depthWrite: false, side: THREE.DoubleSide })));
  const line = [];
  m.floor.forEach((z, i) => { const x = m.x0 + i * m.step; if (z != null && x > (box.min.x + box.max.x) / 2) line.push(x, 0, z); });
  if (line.length > 3) {
    const lg = new LineSegmentsGeometry(), seg = [];
    for (let i = 0; i + 5 < line.length; i += 3) seg.push(...line.slice(i, i + 6));
    lg.setPositions(seg);
    const mat = new LineMaterial({ linewidth: 2.5, color: dark.matches ? '#ffffff' : '#191919' });
    mat.resolution.set(canvas.clientWidth, canvas.clientHeight);
    stage.add(new LineSegments2(lg, mat));
  }
  const L = box.max.x - box.min.x, chord = 0.06 * L, span = 0.8 * (box.max.y - box.min.y);
  const mesh = new THREE.Mesh(wingShape(chord, span), new THREE.MeshStandardMaterial({ color: '#f2b33d', roughness: 0.5 }));
  const grip = new THREE.Mesh(new THREE.BoxGeometry(chord * 1.3, span, chord * 0.8), new THREE.MeshBasicMaterial({ visible: false }));
  mesh.add(grip); stage.add(mesh);
  wing = { map: m, mesh, grip, say };
  putWing(bestSpot(m, box.max.x, chord) || m.at(box.max.x, box.max.z + chord) || m.at(m.x0 + (m.nx - 2) * m.step, m.z0 + (m.nz - 2) * m.step));
}

/** An arrow over each axle for how hard the air presses it down or lifts it. axles: [{x, lift, name}] in newtons. */
function axleArrows(axles, box) {
  const L = box.max.x - box.min.x, most = Math.max(...axles.map(a => Math.abs(a.lift)), 1e-9);
  for (const a of axles) {
    const len = L * (0.06 + 0.22 * Math.abs(a.lift) / most), up = a.lift > 0, z = box.max.z + 0.04 * L;
    const col = new THREE.Color(up ? '#dc3c3d' : dark.matches ? '#338ced' : '#1b64be');
    const m = new THREE.ArrowHelper(new THREE.Vector3(0, 0, up ? 1 : -1), new THREE.Vector3(a.x, 0, up ? z : z + len), len, col, 0.05 * L, 0.035 * L);
    m.line.visible = false;
    const rod = new THREE.Mesh(new THREE.CylinderGeometry(0.008 * L, 0.008 * L, len - 0.05 * L).rotateX(Math.PI / 2), new THREE.MeshBasicMaterial({ color: col }));
    rod.position.set(a.x, 0, up ? z + (len - 0.05 * L) / 2 : z + 0.05 * L + (len - 0.05 * L) / 2);
    const cv = document.createElement('canvas'), t = cv.getContext('2d');
    cv.width = 512; cv.height = 144;
    t.textAlign = 'center'; t.fillStyle = dark.matches ? '#efefef' : '#191919';
    t.font = '600 52px "Segoe UI", sans-serif'; t.fillText(a.name, 256, 56);
    t.font = '52px "Segoe UI", sans-serif'; t.fillText(a.text, 256, 122);
    const tag = new THREE.Sprite(new THREE.SpriteMaterial({ map: new THREE.CanvasTexture(cv), depthTest: false }));
    tag.material.map.colorSpace = THREE.SRGBColorSpace;
    tag.scale.set(0.36 * L, 0.36 * L * 144 / 512, 1); tag.position.set(a.x, 0, z + len + 0.07 * L);
    stage.add(m, rod, tag);
  }
}

focusBox = new FocusBox({ host: canvas.parentElement, canvas, camera, controls, body: () => body, changed: tellFocus, busy: () => !!live });
const partDrag = new PartDrag({ host: canvas.parentElement, canvas, camera, controls, parts: () => partsShown.filter(p => !p.ghost), body: () => body });
const wheelDrag = new WheelDrag({ host: canvas.parentElement, canvas, camera, controls, wheels: () => live ? null : wheels?.list, body: () => body });
/** Let wheels be dragged. fn gets (start, axle, metres along the car, metres inwards) and answers what to say about it. */
export const onWheels = fn => { wheelDrag.moved = fn; };
/** Let parts be dragged, see PartDrag. */
export const onParts = (fn, pick) => { partDrag.moved = fn; if (pick) partDrag.pick = pick; };
export const dragging = () => !!wheelDrag.drag || !!partDrag.drag;

// ---- separate parts, such as a wing
const M3 = r => new THREE.Matrix4().set(...r[0], 0, ...r[1], 0, ...r[2], 0, 0, 0, 0, 1);
const across = new THREE.Matrix4().makeScale(1, -1, 1);
export const hasPart = key => partMesh.has(key);
export const partPoints = key => partMesh.get(key);
export function loadPart(key, buf, sealed) {
  const [nv, nf] = new Uint32Array(buf, 0, 2), pos = new Float32Array(buf, 8, nv * 3), idx = new Uint32Array(buf, 8 + nv * 12, nf * 3);
  partMesh.set(key, { pos, idx, sealed, geo: creased(pos, idx) });
}
/** Where parts end up in the tunnel. Each: { key, turn, scale, at, mirror }, in the car's own frame. A mirrored one gives two. */
export function placeParts(list) {
  if (!placed) return [];
  const { rot, tilt, scale } = placed.car, f = carFrame(rot, scale), lean = M3(tilt), out = [];
  for (const p of list) for (const flip of p.mirror ? [false, true] : [false]) {
    const at = [p.at[0], flip ? -p.at[1] : p.at[1], p.at[2]], R = M3(p.turn);
    if (flip) R.premultiply(across).multiply(across);
    R.premultiply(lean);
    const e = R.elements;
    out.push({ key: p.key, id: p.id, scale: p.scale, flip, at: new THREE.Vector3(...f.back(at)).applyMatrix4(placed.matrix).toArray(),
      rotation: [0, 1, 2].map(i => [e[i], e[4 + i], e[8 + i]]) });
  }
  return out;
}
const partMatrix = q => M3(q.rotation).setPosition(...q.at).multiply(new THREE.Matrix4().makeScale(q.scale, q.flip ? -q.scale : q.scale, q.scale));
/** The box round some placed parts, in the tunnel. */
export function partBox(list) {
  const b = new THREE.Box3(), v = new THREE.Vector3();
  for (const q of list) {
    const m = partMatrix(q), { pos } = partMesh.get(q.key);
    for (let i = 0; i < pos.length; i += 3) b.expandByPoint(v.fromArray(pos, i).applyMatrix4(m));
  }
  return { min: b.min.toArray(), max: b.max.toArray() };
}
/** A move in the tunnel, in the car's own directions. */
export const inCar = by => [0, 1, 2].map(k => placed.car.tilt.reduce((s, r, i) => s + r[k] * by[i], 0));
/** The highest point of the car between two places along it, in its own frame. */
export function topAt(x0, x1) {
  const f = carFrame(placed.car.rot, placed.car.scale), P = i => f.to([model.pos[i * 3], model.pos[i * 3 + 1], model.pos[i * 3 + 2]]);
  let top = -Infinity;
  for (let t = 0; t < model.idx.length; t += 3) {
    const c = [P(model.idx[t]), P(model.idx[t + 1]), P(model.idx[t + 2])];
    for (let k = 0; k < 3; k++) {
      const a = c[k], b = c[(k + 1) % 3], d = b[0] - a[0];
      if (Math.max(a[0], b[0]) < x0 || Math.min(a[0], b[0]) > x1) continue;
      for (const x of [x0, x1]) {
        const u = Math.abs(d) < 1e-9 ? 0 : Math.min(1, Math.max(0, (x - a[0]) / d));
        top = Math.max(top, a[2] + u * (b[2] - a[2]));
      }
    }
  }
  return top;
}
function drawParts(list) {
  stir();
  for (const p of list) {
    const meshes = placeParts([p]).map(q => {
      const m = new THREE.Mesh(partMesh.get(p.key).geo, new THREE.MeshStandardMaterial({ roughness: 0.7, side: THREE.DoubleSide,
        color: p.ghost || p.on ? '#f2b33d' : dark.matches ? '#8fa9c9' : '#8fa8c6', transparent: !!p.ghost, opacity: p.ghost ? 0.22 : 1, depthWrite: !p.ghost }));
      m.matrixAutoUpdate = false; m.matrix.copy(partMatrix(q));
      stage.add(m); m.updateMatrixWorld(true);
      return m;
    });
    partsShown.push({ id: p.id, ghost: p.ghost, picked: p.on, meshes });
  }
}
/** parts: see placeParts. ghost: only a see-through picture. on: the one picked. base: how the model is turned before any nose-up or side wind. */
export function showModel({ rot, base, scale, onGround, gap, wheel, parts = [] }, refit) {
  clear();
  const m = measure(rot);
  if (!body) {
    body = new THREE.Mesh(creased(model.pos, model.idx), grey());
    body.matrixAutoUpdate = false;
  }
  body.material.dispose(); body.material = grey();
  stage.add(body);
  const c = m.lo.map((l, k) => (l + m.hi[k]) / 2);
  const dz = onGround ? gap - m.lo[2] * scale : -c[2] * scale;
  const next = { scale, at: new THREE.Vector3(0, 0, c[2] * scale + dz),
    q: new THREE.Quaternion().setFromRotationMatrix(new THREE.Matrix4().set(...rot[0], 0, ...rot[1], 0, ...rot[2], 0, 0, 0, 0, 1)),
    pivot: new THREE.Vector3(...[0, 1, 2].map(k => rot[0][k] * c[0] + rot[1][k] * c[1] + rot[2][k] * c[2])) };
  const M = matrixOf(next);
  tween = null; held = null;
  if (arranger.on && pose && !refit && !still.matches && pose.scale === scale) tween = { from: pose, to: next, t: 0 };
  else setPose(next);
  const box = new THREE.Box3(
    new THREE.Vector3(-m.size[0] / 2 * scale, -m.size[1] / 2 * scale, m.lo[2] * scale + dz),
    new THREE.Vector3(m.size[0] / 2 * scale, m.size[1] / 2 * scale, m.hi[2] * scale + dz));
  placed = { matrix: M, box, ground: onGround,
    car: { rot: base, scale, tilt: rot.map(r => base.map(b => r[0] * b[0] + r[1] * b[1] + r[2] * b[2])) } };
  wheels = null;
  if (wheel && onGround) {
    const f = carFrame(wheel.rot, scale), at = p => new THREE.Vector3(...f.back(p)).applyMatrix4(M).toArray();
    wheels = { list: placeWheels(wheel, at, wheel.yaw), own: wheel.own };
    drawWheels();
    if (!wheel.own) for (const w of wheels.list) box.expandByPoint(new THREE.Vector3(w.c[0] - w.r, w.c[1], 0)).expandByPoint(new THREE.Vector3(w.c[0] + w.r, w.c[1], 2 * w.r));
  }
  if (arranger.on) {
    const f = measure([[1, 0, 0], [0, 1, 0], [0, 0, 1]]), R = Math.hypot(...f.size) / 2 * scale * 1.06;
    ground(box, onGround ? 0 : box.min.z - 0.2 * R, true);
    windArrow(box, R);
    arranger.build(R, box, { size: f.size, mid: f.lo.map((l, k) => (l + f.hi[k]) / 2) });
    stage.add(arranger.group);
    focus = new THREE.Box3().setFromCenterAndSize(next.at.clone().add(new THREE.Vector3(-0.3 * R, 0, -0.08 * R)),
      new THREE.Vector3(1.45, 1.45, 1.45).multiplyScalar(R));
    if (refit) fit();
    return;
  }
  if (onGround) ground(box, 0);
  windArrow(box);
  drawParts(parts);
  placed.parts = placeParts(parts.filter(p => !p.ghost));
  focus = box.clone();
  if (placed.parts.length) {
    const b = partBox(placed.parts);
    focus.expandByPoint(new THREE.Vector3(...b.min)).expandByPoint(new THREE.Vector3(...b.max));
  }
  focus.min.x -= m.size[0] * scale * 0.35;
  if (refit) fit();
}

/** Change only the parts, leaving everything else on screen alone. Answers their triangles, for the live view to draw. */
export function setParts(list) {
  clearParts();
  drawParts(list);
  placed.parts = placeParts(list.filter(p => !p.ghost));
  return partFlat();
}
function partFlat() {
  const list = placed.parts || [], out = new Float32Array(list.reduce((s, q) => s + partMesh.get(q.key).idx.length * 3, 0)), v = new THREE.Vector3();
  let at = 0;
  for (const q of list) {
    const { pos, idx } = partMesh.get(q.key), m = partMatrix(q);
    for (const i of idx) { v.fromArray(pos, i * 3).applyMatrix4(m).toArray(out, at); at += 3; }
  }
  return out;
}
/** The model as positioned now, in metres, for the live view. */
export function liveScene() {
  const pos = new Float32Array(model.pos.length), v = new THREE.Vector3();
  for (let i = 0; i < pos.length; i += 3) {
    v.fromArray(model.pos, i).applyMatrix4(placed.matrix).toArray(pos, i);
  }
  let all = pos, idx = model.idx, owner = null;
  if (wheels) {
    const n = model.idx.length / 3, P = i => [pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2]];
    if (wheels.own) owner = Int8Array.from({ length: n }, (_, t) => ownerOf(wheels.list, [P(idx[t * 3]), P(idx[t * 3 + 1]), P(idx[t * 3 + 2])]));
    else {
      const ps = wheels.list.map(w => wheelMesh(w).tyre), own = [];       // the live view turns the spokes itself
      let at = pos.length / 3;
      all = new Float32Array(pos.length + ps.reduce((s, w) => s + w.pos.length, 0)); all.set(pos);
      idx = new Uint32Array(model.idx.length + ps.reduce((s, w) => s + w.idx.length, 0)); idx.set(model.idx);
      let q = model.idx.length;
      ps.forEach((w, k) => {
        all.set(w.pos, at * 3); idx.set(w.idx.map(i => i + at), q);
        at += w.pos.length / 3; q += w.idx.length;
        for (let i = 0; i < w.idx.length / 3; i++) own.push(k);
      });
      owner = new Int8Array(n + own.length).fill(-1); owner.set(own, n);
    }
  }
  const box = placed.box.clone();
  let sealed = model.sealed;
  const partsFrom = idx.length, spans = [], ids = [];
  for (const q of placed.parts || []) {
    const p = partMesh.get(q.key), m = partMatrix(q), nv = all.length / 3, P = new Float32Array(all.length + p.pos.length), I = new Uint32Array(idx.length + p.idx.length);
    P.set(all); I.set(idx);
    for (let i = 0; i < p.pos.length; i += 3) box.expandByPoint(v.fromArray(p.pos, i).applyMatrix4(m).toArray(P, all.length + i) && v);
    for (let i = 0; i < p.idx.length; i += 3) for (let k = 0; k < 3; k++) I[idx.length + i + k] = p.idx[i + (q.flip ? 2 - k : k)] + nv;
    if (owner) { const o = new Int8Array(I.length / 3).fill(-1); o.set(owner); owner = o; }
    spans.push([idx.length, I.length]); ids.push(q.id);
    all = P; idx = I; sealed = sealed && p.sealed;
  }
  return { pos: all, idx, partsFrom, spans, ids, sealed, ground: placed.ground, wheels: wheelList(), own: wheels?.own, owner,
    box: { min: box.min.toArray(), max: box.max.toArray() } };
}
export function setLive(sim, speed) { live = sim; stir(); if (speed) liveSpeed = speed; }

// ---- results
export function unpack(buf) {
  const n = new Uint32Array(buf, 0, 1)[0];
  const head = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 4, n)));
  const T = { float32: Float32Array, uint32: Uint32Array }, out = {};
  for (const [k, h] of Object.entries(head)) out[k] = new T[h.type](buf, 4 + n + h.offset, h.length);
  return out;
}

let calm = 0.3, calmLines = null;
/** 0 hides air the model isn't disturbing, 1 shows it like the rest. */
export function setCalm(x) {
  calm = x;
  if (calmLines) { calmLines.material.opacity = 0.8 * calm; calmLines.visible = calm > 0; }
}
const undisturbed = u => Math.abs(u - 1) < 0.06;
let particles = null;
function airflow(d) {
  const { line_pos: P, line_u: U, line_start: S } = d;
  if (!P) return;
  const cols = paint(U, 0.3, 1, 1.5, true), parts = [[[], []], [[], []]];
  for (let l = 0; l + 1 < S.length; l++) for (let i = S[l]; i + 1 < S[l + 1]; i++) {
    const [seg, sc] = parts[+(undisturbed(U[i]) && undisturbed(U[i + 1]))];
    seg.push(P[i * 3], P[i * 3 + 1], P[i * 3 + 2], P[i * 3 + 3], P[i * 3 + 4], P[i * 3 + 5]);
    sc.push(cols[i * 3], cols[i * 3 + 1], cols[i * 3 + 2], cols[i * 3 + 3], cols[i * 3 + 4], cols[i * 3 + 5]);
  }
  parts.forEach(([seg, sc], quiet) => {
    if (!seg.length) return;
    const g = new LineSegmentsGeometry();
    g.setPositions(seg); g.setColors(sc);
    const mat = new LineMaterial({ linewidth: 1.8, vertexColors: true, transparent: true, opacity: 0.8 });
    mat.resolution.set(canvas.clientWidth, canvas.clientHeight);
    const lines = new LineSegments2(g, mat);
    stage.add(lines);
    if (quiet) { calmLines = lines; setCalm(calm); }
  });
  if (still.matches) return;

  // Dots drift along the lines at the local air speed
  const time = new Float32Array(U.length);
  let longest = 0;
  for (let l = 0; l + 1 < S.length; l++) {
    for (let i = S[l] + 1; i < S[l + 1]; i++) {
      const s = Math.hypot(P[i * 3] - P[i * 3 - 3], P[i * 3 + 1] - P[i * 3 - 2], P[i * 3 + 2] - P[i * 3 - 1]);
      time[i] = time[i - 1] + s / Math.max(0.08, (U[i] + U[i - 1]) / 2);
    }
    longest = Math.max(longest, time[S[l + 1] - 1]);
  }
  const per = 3, n = (S.length - 1) * per;
  const pg = new THREE.BufferGeometry();
  pg.setAttribute('position', new THREE.BufferAttribute(new Float32Array(n * 3), 3));
  const size = 5;
  const dots = new THREE.Points(pg, new THREE.PointsMaterial({
    color: dark.matches ? '#ffffff' : '#191919', size, sizeAttenuation: false }));
  dots.frustumCulled = false;
  stage.add(dots);
  particles = { P, U, S, time, per, attr: pg.attributes.position, rate: longest / 6, at: new Uint32Array(n) };
}
function drift(t) {
  const { P, U, S, time, per, attr, rate, at } = particles, A = attr.array;
  for (let l = 0; l + 1 < S.length; l++) {
    const a = S[l], b = S[l + 1] - 1, total = time[b];
    for (let k = 0; k < per; k++) {
      const j = l * per + k, now = (t * rate + total * (k / per + (l * 0.618) % 1)) % total;
      let i = at[j];
      if (i < a || i >= b || time[i] > now) i = a;
      while (i < b - 1 && time[i + 1] < now) i++;
      at[j] = i;
      const f = Math.min(1, (now - time[i]) / Math.max(1e-9, time[i + 1] - time[i]));
      if (calm < 0.5 && undisturbed(U[i])) { A[j * 3] = A[j * 3 + 1] = A[j * 3 + 2] = 1e9; continue; }   // no dot on a faded line
      for (let c = 0; c < 3; c++) A[j * 3 + c] = P[i * 3 + c] + f * (P[i * 3 + 3 + c] - P[i * 3 + c]);
    }
  }
  attr.needsUpdate = true;
}

/** Push of the air on each spot along one axis: its pressure, times how squarely it faces that way. */
function push(cp, normals, axis) {       // the solver's faces point into the model
  return cp.map((p, i) => p * normals[i * 3 + axis]);
}
/** The air left slowed down behind the model, on the middle slice, in the colours of the live wind. */
function wake(d, box) {
  const P = d.side_pos, U = d.side_u, c = new Float32Array(U.length * 4), a = new THREE.Color(), hi = new THREE.Color();
  hi.setRGB(0.93, 0.27, 0.25, THREE.SRGBColorSpace);
  const s = THREE.MathUtils.smoothstep, from = (box.min.x + box.max.x) / 2;
  for (let i = 0; i < U.length; i++) {
    const lost = Math.max(0, 1 - U[i] * U[i]);
    a.setRGB(0.95, 0.65, 0.2, THREE.SRGBColorSpace).lerp(hi, s(lost, 0.35, 0.9));
    c.set([a.r, a.g, a.b, 0.7 * s(lost, 0.12, 0.7) * s(P[i * 3], from, box.max.x)], i * 4);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(P, 3));
  g.setIndex(new THREE.BufferAttribute(d.side_idx, 1));
  g.setAttribute('color', new THREE.BufferAttribute(c, 4));
  stage.add(new THREE.Mesh(g, new THREE.MeshBasicMaterial({ vertexColors: true, transparent: true, depthWrite: false, side: THREE.DoubleSide })));
}
/** more: { axles, say } for the downforce arrows and the wing map. */
export function showResult(d, mode, onGround, refit, more = {}) {
  clear();
  partDrag.moved = null;
  wheelDrag.moved = null;            // these wheels are part of the picture, not something to grab
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(d.body_pos, 3));
  g.setIndex(new THREE.BufferAttribute(d.body_idx, 1));
  g.computeVertexNormals();
  g.computeBoundingBox();
  const mat = grey();
  const skin = { pressure: 0.8, drag: 0.5, down: 0.8 }[mode];
  if (skin) {
    const top = skin, v = mode === 'pressure' ? d.body_cp : push(d.body_cp, g.attributes.normal.array, mode === 'drag' ? 0 : 2);
    g.setAttribute('color', new THREE.BufferAttribute(paint(v, -top, 0, top), 3));
    mat.vertexColors = true;
    mat.color.set('#ffffff');
  }
  stage.add(new THREE.Mesh(g, mat));
  const box = g.boundingBox.clone();
  if (onGround && mode !== 'side') ground(box, 0);
  if (mode === 'lines') airflow(d);
  if ((mode === 'side' || mode === 'top') && d[mode + '_pos']) {
    const s = new THREE.BufferGeometry();
    s.setAttribute('position', new THREE.BufferAttribute(d[mode + '_pos'], 3));
    s.setIndex(new THREE.BufferAttribute(d[mode + '_idx'], 1));
    s.setAttribute('color', new THREE.BufferAttribute(paint(d[mode + '_u'], 0, 1, 1.6, true), 3));
    stage.add(new THREE.Mesh(s, new THREE.MeshBasicMaterial({ vertexColors: true, side: THREE.DoubleSide })));
  }
  if (skin) windArrow(box);
  if (mode === 'down' && more.axles) axleArrows(more.axles, box);
  if (mode === 'wing') wingMap(d, box, more.say);
  if (mode === 'drag' && d.side_pos) wake(d, box);
  focus = box.clone();
  const L = box.max.x - box.min.x;
  if (mode === 'drag') focus.max.x += L * 0.25;
  else if (mode !== 'wing') focus.min.x -= L * 0.3;
  if (mode === 'wing') focus.max.z += L * 0.08;
  else if (!skin) focus.max.x += L * 0.6;
  if (mode === 'down' && more.axles) focus.max.z += L * 0.2;
  if (refit) fit(mode);
}

function resize() {
  const w = canvas.parentElement.clientWidth, h = canvas.parentElement.clientHeight;
  if (!w || !h) return;
  renderer.setSize(w, h, false);
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
  stage.traverse(o => o.material?.resolution?.set(w, h));
}
new ResizeObserver(resize).observe(canvas.parentElement);
resize();
export function onTheme(fn) { dark.addEventListener('change', () => { buildRamp(); fn(); stir(); }); }
const rgb = c => { const k = new THREE.Color(c).convertLinearToSRGB(); return [k.r, k.g, k.b]; };
// The picture is only redrawn when something on it could have changed, so an idle window costs next to nothing
const stir = () => { awake = performance.now() + 700; };
for (const k of ['pointermove', 'pointerdown', 'pointerup', 'wheel', 'keydown', 'input', 'change', 'click', 'resize', 'focus']) addEventListener(k, stir, { capture: true, passive: true });
let prev = 0;
renderer.setAnimationLoop(t => {
  const dt = (t - prev) / 1000;
  prev = t;
  controls.update();
  if (live) {
    live.calm = calm;
    live.tick(camera, liveSpeed(), dark.matches ? { bg: rgb('#101113'), model: rgb('#b4bac0') }
      : { bg: rgb('#f3f4f5'), model: rgb('#c9ced3') }, dt);
    partDrag.frame();
    return;
  }
  if (particles) drift(t / 1000);
  if (tween) {
    const w = tween, was = pose.at;
    w.t = Math.min(1, w.t + dt / 0.28);
    const s = 1 - (1 - w.t) ** 3;
    setPose({ scale: w.to.scale, q: w.from.q.clone().slerp(w.to.q, s),
      at: w.from.at.clone().lerp(w.to.at, s), pivot: w.from.pivot.clone().lerp(w.to.pivot, s) });
    const step = pose.at.clone().sub(was);         // keep the model still on screen while it settles
    camera.position.add(step); controls.target.add(step);
    if (w.t === 1) tween = null;
  }
  const view = camera.matrixWorld.elements.join() + camera.position.toArray().join() + camera.quaternion.toArray().join() + canvas.width + ',' + canvas.height;
  if (view !== lastView || tween || particles) stir();
  lastView = view;
  if (performance.now() > awake && performance.now() - drawn < 1000) return;      // once a second regardless, in case something was missed
  drawn = performance.now();
  arranger.frame(!!tween);
  wheelDrag.frame(); partDrag.frame();
  if (floor) for (const p of floor.parts) p.visible = camera.position.z > floor.z;
  renderer.render(scene, camera);
});
