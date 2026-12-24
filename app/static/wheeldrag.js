// Dragging wheels in the 3D view: along the car to move an axle, or in and out of the arches.
import * as THREE from 'three';

export class WheelDrag {
  /** wheels(): the wheels on screen, each with a grip mesh. body(): the car, which can hide them. */
  constructor({ host, canvas, camera, controls, wheels, body }) {
    Object.assign(this, { host, canvas, camera, controls, wheels, body, moved: null, drag: null, over: null });
    this.ray = new THREE.Raycaster();
    this.tag = document.createElement('div');
    this.tag.id = 'wheelTag'; this.tag.hidden = true;
    host.append(this.tag);
    // Ahead of the camera controls, so grabbing a wheel never also swings the view
    host.addEventListener('pointerdown', e => this.down(e), true);
    addEventListener('pointermove', e => { this.over = e; });
    addEventListener('pointerup', () => this.end());
    addEventListener('pointercancel', () => this.end());
  }
  aim(e) {
    const b = this.canvas.getBoundingClientRect();
    this.ray.setFromCamera(new THREE.Vector2((e.clientX - b.left) / b.width * 2 - 1, 1 - (e.clientY - b.top) / b.height * 2), this.camera);
    return this.ray;
  }
  /** Which wheel is under the pointer, unless the car is in the way. */
  hit(e) {
    const list = this.moved && this.wheels();
    if (!list || e.target !== this.canvas) return -1;
    const h = this.aim(e).intersectObjects(list.map(w => w.grip), false)[0];
    if (!h) return -1;
    const k = list.findIndex(w => w.grip === h.object), wall = this.ray.intersectObject(this.body(), false)[0];
    return wall && wall.distance < h.distance - list[k].r * 0.6 ? -1 : k;       // the edge of the arch doesn't count
  }
  down(e) {
    if (e.button !== 0) return;
    const k = this.hit(e);
    if (k < 0) return;
    e.stopPropagation(); e.preventDefault();
    const w = this.wheels()[k];
    this.drag = { x: e.clientX, y: e.clientY, c: new THREE.Vector3(...w.c), axle: w.rear, start: this.moved(null), way: null,
      along: new THREE.Vector3(w.axis[1], -w.axis[0], 0), inward: new THREE.Vector3(...w.axis).multiplyScalar(-w.side) };
    this.controls.enabled = false;
    this.canvas.style.cursor = 'grabbing';
  }
  /** Distance along a line through the wheel to the point nearest the pointer. */
  reach(e, dir) {
    const { origin, direction: d } = this.aim(e).ray, o = this.drag.c.clone().sub(origin), b = dir.dot(d), k = 1 - b * b;
    return k < 1e-4 ? 0 : (b * o.dot(d) - o.dot(dir)) / k;
  }
  /** Direction and length on screen of 1 m along dir, in pixels. */
  onScreen(dir) {
    const p = v => { const q = v.clone().project(this.camera); return new THREE.Vector2(q.x * this.canvas.clientWidth / 2, -q.y * this.canvas.clientHeight / 2); };
    return p(this.drag.c.clone().addScaledVector(dir, 0.05)).sub(p(this.drag.c)).multiplyScalar(20);
  }
  end() {
    if (this.drag) this.frame();       // don't lose the last bit of a quick drag
    this.over = null;
    if (!this.drag) return;
    this.drag = null; this.controls.enabled = true; this.tag.hidden = true; this.canvas.style.cursor = '';
  }
  /** Once per picture, so fast mice don't queue up work. */
  frame() {
    const e = this.over, g = this.drag;
    if (!e) return;
    this.over = null;
    if (!g) {
      if (e.buttons) return;
      const on = this.hit(e) >= 0;
      if (on || this.hot) this.canvas.style.cursor = on ? 'grab' : '';
      this.hot = on;
      return;
    }
    if (!g.way) {          // the first few pixels decide which way it goes
      const m = new THREE.Vector2(e.clientX - g.x, e.clientY - g.y);
      if (m.length() < 5) return;
      const a = this.onScreen(g.along), b = this.onScreen(g.inward), la = a.length(), lb = b.length();
      const fit = (v, l) => l < 0.25 * Math.max(la, lb) ? -1 : Math.abs(m.dot(v)) / l;
      g.way = fit(a, la) >= fit(b, lb) ? 'along' : 'inward';
      g.from = this.reach({ clientX: g.x, clientY: g.y }, g[g.way]);
    }
    const by = this.reach(e, g[g.way]) - g.from;
    this.tag.textContent = this.moved(g.start, g.axle, g.way === 'along' ? by : null, g.way === 'inward' ? by : null);
    const b = this.host.getBoundingClientRect();
    this.tag.style.left = e.clientX - b.left + 'px'; this.tag.style.top = e.clientY - b.top + 'px';
    this.tag.hidden = false;
  }
}
