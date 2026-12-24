// Positioning: rings to turn the model with, and a box whose sides can be picked as front or top.
import * as THREE from 'three';
import { LineSegments2 } from '/vendor/lines/LineSegments2.js';
import { LineSegmentsGeometry } from '/vendor/lines/LineSegmentsGeometry.js';
import { LineMaterial } from '/vendor/lines/LineMaterial.js';

const V3 = (x, y, z) => new THREE.Vector3(x, y, z);
const RINGS = {
  turn: { axis: V3(0, 0, 1), label: 'Turn', color: '#e58a1f', what: 'left or right' },
  tilt: { axis: V3(0, 1, 0), label: 'Tilt', color: '#2fa463', what: 'nose up or down' },
  roll: { axis: V3(1, 0, 0), label: 'Roll', color: '#a274e8', what: 'onto its side' },
};
const STEP = Math.PI / 12;

export class Arranger {
  /** host: the element holding the canvas. pose(): what is on screen. spin(q): show it turned by q. */
  constructor({ host, canvas, camera, controls, pose, spin, onTurn, onPick }) {
    Object.assign(this, { host, canvas, camera, controls, pose, spin, onTurn, onPick });
    this.group = new THREE.Group();
    this.on = false; this.pick = null; this.hover = null; this.drag = null; this.side = -1;
    this.layer = document.createElement('div');
    this.layer.id = 'tags'; this.layer.hidden = true;
    host.append(this.layer);
    this.tags = {};
    for (const [k, r] of Object.entries(RINGS)) {
      const b = this.tag(k, r.label, 'button');
      b.className = 'ring'; b.style.setProperty('--ring', r.color);
      b.title = `Drag to turn it ${r.what}. Click for a quarter turn.`;
      b.setAttribute('aria-label', `${r.label} ${r.what}. Press Enter for a quarter turn, or use the arrow keys.`);
      b.onpointerdown = e => { if (e.button === 0) { e.preventDefault(); b.focus({ preventScroll: true }); this.grab(k, e, true); } };
      b.onpointerenter = () => { this.hover = k; };
      b.onpointerleave = () => { if (!this.drag) this.hover = null; };
      b.onkeydown = e => {
        const s = { ArrowLeft: 1, ArrowUp: 1, ArrowRight: -1, ArrowDown: -1 }[e.key];
        if (s) { e.preventDefault(); this.commit(k, s * STEP); }
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); this.commit(k, Math.PI / 2); }
      };
    }
    this.tag('front', 'Nose here'); this.tag('wind', 'Wind'); this.tag('angle', '');
    // Ahead of the camera controls, so grabbing a ring never also swings the view
    host.addEventListener('pointerdown', e => this.down(e), true);
    addEventListener('pointermove', e => this.move(e));
    addEventListener('pointerup', e => this.up(e));
    addEventListener('pointercancel', () => { if (this.drag) { this.spin(new THREE.Quaternion()); this.drag = null; this.controls.enabled = true; } });
  }

  tag(name, text, el = 'span') {
    const t = document.createElement(el);
    t.textContent = text; t.dataset.tag = name;
    this.layer.append(t);
    return this.tags[name] = t;
  }

  /** Rebuild for a model of this size. R: ring radius, box: extents on screen, file: extents in the file's own axes. */
  build(R, box, file) {
    this.R = R; this.box = box;
    this.group.traverse(o => { o.geometry?.dispose(); [o.material].flat().forEach(m => m?.dispose()); });
    this.group.clear();
    this.lines = {};
    for (const [k, r] of Object.entries(RINGS)) {
      const pts = [], u = V3(r.axis.y, r.axis.z, r.axis.x), v = r.axis.clone().cross(u);
      Object.assign(r, { u, v });
      for (let i = 0; i < 128; i++) for (const j of [i, i + 1]) {
        const a = j / 128 * Math.PI * 2;
        pts.push(...u.clone().multiplyScalar(Math.cos(a) * R).addScaledVector(v, Math.sin(a) * R).toArray());
      }
      const g = new LineSegmentsGeometry().setPositions(pts);
      this.lines[k] = [true, false].map(solid => {
        const m = new LineMaterial({ color: r.color, linewidth: 3, transparent: true, depthTest: solid, opacity: solid ? 0.95 : 0.25 });
        m.resolution.set(this.canvas.clientWidth, this.canvas.clientHeight);
        const l = new LineSegments2(g, m);
        l.renderOrder = solid ? 3 : 2; l.frustumCulled = false;
        this.group.add(l);
        return m;
      });
    }
    // The pickable box sits in the file's own axes and follows the model
    const pad = Math.max(...file.size) * 0.03, s = file.size.map(x => x + 2 * pad);
    const g = new THREE.BoxGeometry(...s);
    this.sides = new THREE.Mesh(g, Array.from({ length: 6 }, () => new THREE.MeshBasicMaterial({
      color: '#338ced', transparent: true, opacity: 0.06, depthWrite: false, side: THREE.FrontSide })));
    this.sides.position.set(...file.mid);
    this.edges = new THREE.LineSegments(new THREE.EdgesGeometry(g), new THREE.LineBasicMaterial({ color: '#338ced' }));
    this.edges.position.copy(this.sides.position);
    this.cage = new THREE.Group();
    this.cage.matrixAutoUpdate = false;
    this.cage.add(this.sides, this.edges);
    this.group.add(this.cage);
  }

  setPick(what) { this.pick = what; this.side = -1; this.canvas.style.cursor = ''; }

  screen(p) {
    const q = p.clone().project(this.camera), r = this.canvas.getBoundingClientRect();
    return { x: (q.x + 1) / 2 * r.width, y: (1 - q.y) / 2 * r.height, w: r.width, h: r.height, front: q.z < 1 };
  }
  local(e) { const r = this.canvas.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top, w: r.width, h: r.height }; }
  ray(e) {
    const m = this.local(e), c = new THREE.Raycaster();
    c.setFromCamera(new THREE.Vector2(m.x / m.w * 2 - 1, 1 - m.y / m.h * 2), this.camera);
    return c;
  }
  onRing(k, a) {
    const r = RINGS[k];
    return this.pose().at.clone().addScaledVector(r.u, Math.cos(a) * this.R).addScaledVector(r.v, Math.sin(a) * this.R);
  }
  /** The ring under the pointer, if any: the nearest on screen, and of those the one closest to the viewer. */
  hit(e, only, reach = 11) {
    const m = this.local(e);
    let best = null;
    for (const k of only ? [only] : Object.keys(RINGS)) for (let i = 0; i < 160; i++) {
      const a = i / 160 * Math.PI * 2, p = this.onRing(k, a), s = this.screen(p);
      const d = Math.hypot(s.x - m.x, s.y - m.y);
      if (d > reach) continue;
      const cost = d + 6 * p.distanceTo(this.camera.position) / this.R;
      if (!best || cost < best.cost) best = { k, a, cost };
    }
    return best;
  }

  angleAt(e, k) {
    const r = RINGS[k], at = this.pose().at, c = this.ray(e).ray;
    const p = c.intersectPlane(new THREE.Plane().setFromNormalAndCoplanarPoint(r.axis, at), V3());
    return p ? Math.atan2(p.clone().sub(at).dot(r.v), p.clone().sub(at).dot(r.u)) : null;
  }
  grab(k, e, tag) {
    const at = this.pose().at, look = this.camera.position.clone().sub(at).normalize();
    const d = this.drag = { k, tag, angle: 0, raw: 0, x: e.clientX, y: e.clientY, moved: false,
      flat: Math.abs(look.dot(RINGS[k].axis)) > 0.3 };
    if (d.flat) d.last = this.angleAt(e, k);
    if (d.last == null) {
      // Ring seen nearly edge-on: follow the pointer along the ring's direction on screen instead
      d.flat = false;
      const a = this.hit(e, k, Infinity).a, p = this.screen(this.onRing(k, a)), q = this.screen(this.onRing(k, a + 0.01));
      const dx = (q.x - p.x) / 0.01, dy = (q.y - p.y) / 0.01, L = Math.max(400, dx * dx + dy * dy);
      d.dir = [dx / L, dy / L];
    }
    this.controls.enabled = false;
    this.hover = k;
  }

  down(e) {
    if (!this.on || e.button !== 0 || e.target !== this.canvas) return;
    if (this.pick) { this.press = [e.clientX, e.clientY]; return; }
    const h = this.hit(e);
    if (h) this.grab(h.k, e, false);
  }
  move(e) {
    if (!this.on) return;
    const d = this.drag;
    if (!d) {
      if (e.buttons || e.target !== this.canvas) { this.side = e.buttons ? this.side : -1; return; }
      if (this.pick) {
        this.side = this.ray(e).intersectObject(this.sides)[0]?.face.materialIndex ?? -1;
        this.canvas.style.cursor = this.side >= 0 ? 'pointer' : '';
      } else {
        this.hover = this.hit(e)?.k || null;
        this.canvas.style.cursor = this.hover ? 'grab' : '';
      }
      return;
    }
    if (!d.moved && Math.hypot(e.clientX - d.x, e.clientY - d.y) < 4) return;
    d.moved = true;
    this.canvas.style.cursor = 'grabbing';
    if (d.flat) {
      const a = this.angleAt(e, d.k);
      if (a != null) { let s = a - d.last; s -= Math.round(s / (2 * Math.PI)) * 2 * Math.PI; d.raw += s; d.last = a; }
    } else d.raw = (e.clientX - d.x) * d.dir[0] + (e.clientY - d.y) * d.dir[1];
    d.angle = e.shiftKey ? d.raw : Math.round(d.raw / STEP) * STEP;
    this.spin(new THREE.Quaternion().setFromAxisAngle(RINGS[d.k].axis, d.angle));
    const m = this.local(e), t = this.tags.angle;
    t.textContent = `${Math.round(Math.abs(d.angle) * 180 / Math.PI)}°`;
    d.tip = [m.x + 18, m.y - 26];
  }
  up(e) {
    const d = this.drag;
    if (d) {
      this.drag = null; this.controls.enabled = true; this.canvas.style.cursor = '';
      if (d.moved) d.angle ? this.commit(d.k, d.angle) : this.spin(new THREE.Quaternion());
      else if (d.tag) this.commit(d.k, Math.PI / 2);
      return;
    }
    if (this.on && this.pick && this.press) {
      const still = Math.hypot(e.clientX - this.press[0], e.clientY - this.press[1]) < 5;
      this.press = null;
      if (!still || e.target !== this.canvas) return;
      const s = this.ray(e).intersectObject(this.sides)[0]?.face.materialIndex;
      if (s != null) this.onPick(this.pick, s >> 1, s & 1 ? -1 : 1);
    }
  }
  commit(k, angle) {
    const e = new THREE.Matrix4().makeRotationAxis(RINGS[k].axis, angle).elements;
    const clean = x => Math.abs(x - Math.round(x)) < 1e-9 ? Math.round(x) + 0 : x;
    this.onTurn([0, 1, 2].map(i => [0, 1, 2].map(j => clean(e[j * 4 + i]))));
  }

  put(name, p, show = true) {
    const t = this.tags[name], s = show && this.screen(p);
    t.hidden = !s || !s.front;
    if (s) t.style.transform = `translate(${Math.max(34, Math.min(s.w - 34, s.x)).toFixed(1)}px, ${Math.max(16, Math.min(s.h - 16, s.y)).toFixed(1)}px) translate(-50%, -50%)`;
  }
  frame(moving) {
    this.group.visible = this.on; this.layer.hidden = !this.on;
    if (!this.on || !this.lines) return;
    const { at, matrix } = this.pose(), cam = this.camera.position.clone().sub(at), R = this.R;
    for (const [k, [solid, ghost]] of Object.entries(this.lines)) {
      const hot = this.hover === k, off = this.drag && this.drag.k !== k;
      solid.linewidth = ghost.linewidth = hot ? 5 : 3;
      solid.opacity = off ? 0.2 : 0.95; ghost.opacity = off ? 0.08 : 0.25;
      solid.visible = ghost.visible = !this.pick;
      this.tags[k].classList.toggle('hot', hot);
    }
    for (const l of this.group.children) if (l !== this.cage) l.position.copy(at);
    this.cage.visible = !!this.pick;
    this.cage.matrix.copy(matrix);
    this.cage.matrixWorldNeedsUpdate = true;
    this.sides.material.forEach((m, i) => { m.opacity = i === this.side ? 0.5 : 0.06; });
    const az = Math.atan2(cam.y, cam.x) + 0.55, rings = !this.pick && !this.drag;
    this.put('turn', at.clone().add(V3(Math.cos(az) * R, Math.sin(az) * R, 0)), rings || this.drag?.k === 'turn');
    this.put('tilt', at.clone().add(V3(0.75 * R, 0, 0.66 * R)), rings || this.drag?.k === 'tilt');
    this.put('roll', at.clone().add(V3(0, (cam.x * cam.y < 0 ? -1 : 1) * 0.6 * R, 0.8 * R)), rings || this.drag?.k === 'roll');
    const calm = !this.drag && !moving && !this.pick, b = this.box;
    this.put('front', V3(Math.min(b.min.x - 0.1 * R, at.x - 0.8 * R), 0, (b.min.z + b.max.z) / 2), calm);
    this.put('wind', V3(at.x - 1.78 * R, 0, at.z), !this.pick);
    const t = this.tags.angle, tip = this.drag?.moved && this.drag.tip;
    t.hidden = !tip;
    if (tip) t.style.transform = `translate(${tip[0]}px, ${tip[1]}px)`;
  }
}
