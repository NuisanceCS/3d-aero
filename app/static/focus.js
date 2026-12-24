// The focus box: click a part to move it there, pull the dots to size it.
import * as THREE from 'three';

const SIDES = [[0, -1], [0, 1], [1, -1], [1, 1], [2, -1], [2, 1]];
export class FocusBox {
  /** busy(): true while the view is used for something else. body(): the model, to click on. changed(box, done): called while it changes and when let go. */
  constructor({ host, canvas, camera, controls, body, changed, busy }) {
    Object.assign(this, { host, canvas, camera, controls, body, changed, busy, box: null, drag: null });
    this.ray = new THREE.Raycaster();
    // Ahead of the camera and the wheels, so a dot is always what gets grabbed
    host.addEventListener('pointerdown', e => this.down(e), true);
    addEventListener('pointermove', e => this.move(e));
    addEventListener('pointerup', e => this.up(e));
    addEventListener('pointercancel', () => this.end());
  }
  aim(e) {
    const b = this.canvas.getBoundingClientRect();
    this.ray.setFromCamera(new THREE.Vector2((e.clientX - b.left) / b.width * 2 - 1, 1 - (e.clientY - b.top) / b.height * 2), this.camera);
    return this.ray;
  }
  /** Draw it in a scene. limits: the model's box, which it stays close to. color: of the lines. */
  show(stage, box, limits, color) {
    this.box = box.clone(); this.limits = limits;
    this.group = new THREE.Group();
    this.edges = new THREE.LineSegments(new THREE.EdgesGeometry(new THREE.BoxGeometry(1, 1, 1)), new THREE.LineBasicMaterial({ color }));
    this.fill = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0.1, depthWrite: false }));
    this.dots = SIDES.map(() => new THREE.Mesh(new THREE.SphereGeometry(1, 20, 12), new THREE.MeshBasicMaterial({ color, depthTest: false })));
    for (const d of this.dots) d.renderOrder = 5;
    this.group.add(this.fill, this.edges, ...this.dots);
    stage.add(this.group);
    this.place();
  }
  hide() { this.end(); this.box = null; }
  place() {
    const c = this.box.getCenter(new THREE.Vector3()), s = this.box.getSize(new THREE.Vector3());
    for (const o of [this.edges, this.fill]) { o.position.copy(c); o.scale.copy(s); }
    const r = this.limits.getSize(new THREE.Vector3()).length() * 0.0085;
    SIDES.forEach(([k, sign], i) => {
      this.dots[i].position.copy(c).setComponent(k, c.getComponent(k) + sign * s.getComponent(k) / 2);
      this.dots[i].scale.setScalar(r);
    });
  }
  hit(e) {
    if (!this.box || this.busy() || e.target !== this.canvas) return -1;
    this.aim(e);
    let best = -1, near = 14;                 // pixels, so they're easy to hit from any distance
    const b = this.canvas.getBoundingClientRect();
    this.dots.forEach((d, i) => {
      const p = d.position.clone().project(this.camera);
      const far = Math.hypot((p.x + 1) / 2 * b.width + b.left - e.clientX, (1 - p.y) / 2 * b.height + b.top - e.clientY);
      if (far < near) { near = far; best = i; }
    });
    return best;
  }
  /** How far along an axis the pointer is, for a line through a point. */
  along(e, from, k) {
    const { origin, direction: d } = this.aim(e).ray, o = from.clone().sub(origin), b = d.getComponent(k), q = 1 - b * b;
    return q < 1e-3 ? 0 : (b * o.dot(d) - o.getComponent(k)) / q;
  }
  down(e) {
    if (e.button !== 0 || !this.box) return;
    this.pressed = { x: e.clientX, y: e.clientY, on: e.target === this.canvas };
    const i = this.hit(e);
    if (i < 0) return;
    e.stopPropagation(); e.preventDefault();
    const at = this.dots[i].position.clone(), k = SIDES[i][0];
    this.drag = { i, at, start: this.along(e, at, k) };
    this.pressed = null;
    this.controls.enabled = false; this.canvas.style.cursor = 'grabbing';
  }
  move(e) {
    if (!this.box) return;
    if (!this.drag) {
      if (e.buttons) return;
      const on = this.hit(e) >= 0;
      if (on || this.hot) this.canvas.style.cursor = on ? 'grab' : '';
      this.hot = on;
      return;
    }
    const { i, at, start } = this.drag, [k, sign] = SIDES[i], size = this.limits.getSize(new THREE.Vector3()), least = size.x * 0.03;
    const room = [0.15 * size.x, 0.15 * size.x, 0.3 * size.x][k];
    let x = at.getComponent(k) + this.along(e, at, k) - start;
    if (sign > 0) x = Math.min(Math.max(x, this.box.min.getComponent(k) + least), this.limits.max.getComponent(k) + room);
    else x = Math.max(Math.min(x, this.box.max.getComponent(k) - least), this.limits.min.getComponent(k) - (k === 2 ? 0 : room));
    this.box[sign > 0 ? 'max' : 'min'].setComponent(k, x);
    this.place(); this.changed(this.box, false);
  }
  up(e) {
    if (this.drag) { this.end(); this.changed(this.box, true); return; }
    const p = this.pressed; this.pressed = null;
    if (!this.box || this.busy() || !p?.on || Math.hypot(e.clientX - p.x, e.clientY - p.y) > 4) return;      // turning the view isn't a click
    const h = this.aim(e).intersectObject(this.body(), false)[0];
    if (!h) return;
    const c = this.box.getCenter(new THREE.Vector3()), s = this.box.getSize(new THREE.Vector3()), all = this.limits.getSize(new THREE.Vector3());
    const wide = s.y > 0.9 * all.y;             // a box right across the car stays in the middle
    this.box.setFromCenterAndSize(new THREE.Vector3(h.point.x, wide ? c.y : h.point.y, Math.max(h.point.z, this.limits.min.z + 0.3 * s.z)), s);
    this.place(); this.changed(this.box, true);
  }
  end() {
    if (!this.drag) return;
    this.drag = null; this.controls.enabled = true; this.canvas.style.cursor = '';
  }
}
