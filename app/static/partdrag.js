// Moving a part in the 3D view. Click it to select it, then drag it, or pull one of its arrows to move it one way only.
// The outline and arrows are drawn over the picture, so they look the same in the setup and in the live wind.
import * as THREE from 'three';

const NS = 'http://www.w3.org/2000/svg', LONG = 58;          // arrow length in pixels
const WAYS = [{ v: [0, 0, 1], say: 'Up and down' }, { v: [1, 0, 0], say: 'Forward and back' }, { v: [0, 1, 0], say: 'Sideways' }];
const NEAR = [[0, 0], [0, -6], [0, 6], [-6, 0], [6, 0]];
const BOX = [0, 1, 2, 3, 4, 5, 6, 7].flatMap(i => [1, 2, 4].filter(b => !(i & b)).map(b => [i, i | b]));

export class PartDrag {
  /** parts(): the parts that can be grabbed, each with its meshes and whether it's picked. body(): what can hide them.
   *  moved(id, start, by): put it that far from where it was, in the tunnel's axes, and answer what to say. pick(id or null): select it. */
  constructor({ host, canvas, camera, controls, parts, body }) {
    Object.assign(this, { host, canvas, camera, controls, parts, body, moved: null, pick: null, drag: null, over: null, press: null });
    this.ray = new THREE.Raycaster();
    this.tag = document.createElement('div');
    this.tag.className = 'dragTag'; this.tag.hidden = true;
    const make = (name, on, cls) => { const e = document.createElementNS(NS, name); if (cls) e.setAttribute('class', cls); on.append(e); return e; };
    this.svg = document.createElementNS(NS, 'svg');
    this.svg.id = 'partGrip'; this.svg.setAttribute('aria-hidden', 'true'); this.svg.style.display = 'none';
    this.edge = make('path', this.svg, 'edge');
    this.arrows = WAYS.map(w => {
      const g = make('g', this.svg, 'arrow'); make('title', g).textContent = w.say;
      return { ...w, dir: new THREE.Vector3(...w.v), g, lines: [make('path', g, 'wide'), make('path', g, 'halo'), make('path', g, 'ink')] };
    });
    document.getElementById('live3d').after(this.svg); host.append(this.tag);
    // Added before the wheels' own, so a part in front of a wheel is what gets grabbed
    host.addEventListener('pointerdown', e => this.down(e), true);
    addEventListener('pointermove', e => { this.over = e; });
    addEventListener('pointerup', e => this.up(e));
    addEventListener('pointercancel', () => { this.press = null; this.end(); });
    addEventListener('keydown', e => { if (e.key === 'Escape' && !this.drag && this.moved && this.picked()) this.pick?.(null); });
  }
  picked() { return this.parts().find(p => p.picked) || null; }
  aim(e) {
    const b = this.canvas.getBoundingClientRect();
    this.ray.setFromCamera(new THREE.Vector2((e.clientX - b.left) / b.width * 2 - 1, 1 - (e.clientY - b.top) / b.height * 2), this.camera);
    return this.ray;
  }
  /** The part under the pointer, or right beside it: a wing seen edge-on is only a few pixels tall. */
  hit(e) {
    const list = this.moved && this.parts();
    if (!list?.length || e.target !== this.canvas) return null;
    for (const [x, y] of NEAR) {
      const h = this.exact({ clientX: e.clientX + x, clientY: e.clientY + y }, list);
      if (h) return h;
    }
    return null;
  }
  exact(e, list) {
    const h = this.aim(e).intersectObjects(list.flatMap(p => p.meshes), false)[0];
    if (!h) return null;
    const wall = this.body() && this.ray.intersectObject(this.body(), false)[0], p = list.find(q => q.meshes.includes(h.object));
    return wall && wall.distance < h.distance - 0.02 * h.distance ? null : { id: p.id, picked: p.picked, point: h.point, side: h.object === p.meshes[1] ? -1 : 1 };
  }
  down(e) {
    this.press = null;
    if (e.button !== 0 || !this.moved) return;
    const arrow = this.arrows.find(a => a.g.contains(e.target)), h = arrow ? null : this.hit(e);
    if (!arrow && !h?.picked) {           // turning the view, or a click that selects something
      if (e.target === this.canvas) this.press = { x: e.clientX, y: e.clientY, id: h?.id ?? null };
      return;
    }
    e.stopPropagation(); e.preventDefault();
    document.activeElement?.blur?.();
    const id = arrow ? this.picked().id : h.id;
    this.drag = { id, side: h?.side ?? 1, start: this.moved(id, null), x: e.clientX, y: e.clientY, arrow, from: arrow ? this.middle() : h.point };
    if (!arrow) {          // up and along the car, unless that's seen close to edge-on
      const d = this.camera.getWorldDirection(new THREE.Vector3()), look = [Math.abs(d.x), 1.5 * Math.abs(d.y), Math.abs(d.z)];
      this.drag.plane = new THREE.Plane().setFromNormalAndCoplanarPoint(new THREE.Vector3().setComponent(look.indexOf(Math.max(...look)), 1), h.point);
    }
    this.controls.enabled = false; this.canvas.style.cursor = 'grabbing';
  }
  up(e) {
    const p = this.press; this.press = null;
    if (p && this.moved && Math.hypot(e.clientX - p.x, e.clientY - p.y) <= 4 && (p.id ?? null) !== (this.picked()?.id ?? null)) this.pick?.(p.id);
    this.end();
  }
  end() {
    if (this.drag) this.follow();
    this.over = null;
    if (!this.drag) return;
    const { id, start, live } = this.drag;
    this.drag = null; this.controls.enabled = true; this.tag.hidden = true; this.canvas.style.cursor = '';
    if (live) this.moved?.(id, start, null);        // let go
  }
  /** Where the pointer is on what's being dragged: a point on the plane, or how far along the arrow. */
  reach(e, g) {
    const { origin, direction: d } = this.aim(e).ray;
    if (!g.arrow) return this.ray.ray.intersectPlane(g.plane, new THREE.Vector3());
    const o = g.from.clone().sub(origin), b = g.arrow.dir.dot(d), k = 1 - b * b;
    return k < 1e-3 ? null : g.from.clone().addScaledVector(g.arrow.dir, (b * o.dot(d) - o.dot(g.arrow.dir)) / k);
  }
  /** Once per picture, so fast mice don't queue up work. */
  frame() { this.follow(); this.draw(); }
  follow() {
    const e = this.over, g = this.drag;
    if (!e) return;
    this.over = null;
    if (!g) {
      if (e.buttons) return;
      const h = this.hit(e), on = h ? h.picked ? 'grab' : 'pointer' : '';
      if (on || this.hot) this.canvas.style.cursor = on;
      this.hot = on;
      return;
    }
    if (!g.live) {
      if (Math.hypot(e.clientX - g.x, e.clientY - g.y) < 4) return;        // just a click
      g.at = this.reach({ clientX: g.x, clientY: g.y }, g);
      if (!g.at) return;
      g.live = true;
    }
    const to = this.reach(e, g);
    if (!to) return;
    const by = to.sub(g.at);
    this.tag.textContent = this.moved(g.id, g.start, [by.x, by.y * g.side, by.z]);
    const b = this.host.getBoundingClientRect();
    this.tag.style.left = e.clientX - b.left + 'px'; this.tag.style.top = e.clientY - b.top + 'px';
    this.tag.hidden = false;
  }
  corners(m) {
    const g = m.geometry; if (!g.boundingBox) g.computeBoundingBox();
    const { min, max } = g.boundingBox;
    return [0, 1, 2, 3, 4, 5, 6, 7].map(i => new THREE.Vector3(i & 1 ? max.x : min.x, i & 2 ? max.y : min.y, i & 4 ? max.z : min.z).applyMatrix4(m.matrixWorld));
  }
  middle() { return new THREE.Box3().setFromPoints(this.corners(this.picked().meshes[0])).getCenter(new THREE.Vector3()); }
  /** The outline and arrows round the selected part. */
  draw() {
    const p = this.moved && this.picked();
    if (!p) { if (this.shown) { this.svg.style.display = 'none'; this.shown = ''; } return; }
    this.camera.updateMatrixWorld();
    const W = this.canvas.clientWidth, H = this.canvas.clientHeight;
    const key = [W, H, this.drag?.arrow?.say, ...this.camera.matrixWorld.elements, ...p.meshes.flatMap(m => m.matrixWorld.elements)].join();
    if (key === this.shown) return;
    this.shown = key; this.svg.style.display = '';
    const at = v => { const q = v.clone().project(this.camera); return q.z > 1 ? null : [(q.x + 1) / 2 * W, (1 - q.y) / 2 * H]; };
    const line = pts => pts.some(q => !q) ? '' : 'M' + pts.map(q => q.map(x => x.toFixed(1)).join(' ')).join('L');
    this.edge.setAttribute('d', p.meshes.flatMap(m => { const c = this.corners(m).map(at); return BOX.map(([a, b]) => line([c[a], c[b]])); }).join(''));
    const box = new THREE.Box3().setFromPoints(this.corners(p.meshes[0])), mid = box.getCenter(new THREE.Vector3()), half = box.getSize(new THREE.Vector3()).multiplyScalar(0.5);
    const far = this.camera.position.distanceTo(mid);
    for (const a of this.arrows) {
      const k = a.v.indexOf(1), sign = k === 2 ? 1 : Math.sign(this.camera.position.getComponent(k) - mid.getComponent(k)) || 1;      // on the side facing you
      const from = mid.clone().addScaledVector(a.dir, sign * half.getComponent(k)), s = at(from), t = at(from.clone().addScaledVector(a.dir, sign * 0.05 * far));
      const dx = s && t ? t[0] - s[0] : 0, dy = s && t ? t[1] - s[1] : 0, l = Math.hypot(dx, dy);
      const flat = l < 0.012 * H;             // pointing at you: there's no telling how far it's pulled
      a.g.style.display = flat ? 'none' : '';
      if (flat) continue;
      const u = [dx / l, dy / l], P = (f, w) => [s[0] + u[0] * f - u[1] * w, s[1] + u[1] * f + u[0] * w];
      const shaft = line([P(8, 0), P(LONG, 0)]), d = shaft + line([P(LONG - 11, -8), P(LONG, 0), P(LONG - 11, 8)]);
      a.lines[0].setAttribute('d', shaft); a.lines[1].setAttribute('d', d); a.lines[2].setAttribute('d', d);
      a.g.classList.toggle('on', this.drag?.arrow === a);
    }
  }
}
