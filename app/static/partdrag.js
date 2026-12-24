// Dragging a part in the 3D view. It follows the pointer in whichever plane faces you best.
import * as THREE from 'three';

export class PartDrag {
  /** parts(): the parts that can be grabbed, each with its meshes. moved(id, start, by): put it that far from where it was, in the tunnel's axes, and answer what to say. */
  constructor({ host, canvas, camera, controls, parts, body }) {
    Object.assign(this, { host, canvas, camera, controls, parts, body, moved: null, drag: null, over: null });
    this.ray = new THREE.Raycaster();
    this.tag = document.createElement('div');
    this.tag.className = 'dragTag'; this.tag.hidden = true;
    host.append(this.tag);
    // Added before the wheels' own, so a part in front of a wheel is what gets grabbed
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
  hit(e) {
    const list = this.moved && this.parts();
    if (!list?.length || e.target !== this.canvas) return null;
    const h = this.aim(e).intersectObjects(list.flatMap(p => p.meshes), false)[0];
    if (!h) return null;
    const wall = this.body() && this.ray.intersectObject(this.body(), false)[0], p = list.find(q => q.meshes.includes(h.object));
    return wall && wall.distance < h.distance - 0.02 * h.distance ? null : { id: p.id, point: h.point, side: h.object === p.meshes[1] ? -1 : 1 };
  }
  down(e) {
    if (e.button !== 0) return;
    const h = this.hit(e);
    if (!h) return;
    e.stopPropagation(); e.preventDefault();
    // Up and along the car unless that plane is close to edge-on
    const d = this.camera.getWorldDirection(new THREE.Vector3()), look = [Math.abs(d.x), 2.2 * Math.abs(d.y), Math.abs(d.z)];
    const k = look.indexOf(Math.max(...look));
    this.drag = { ...h, k, start: this.moved(h.id, null), x: e.clientX, y: e.clientY,
      plane: new THREE.Plane().setFromNormalAndCoplanarPoint(new THREE.Vector3().setComponent(k, 1), h.point) };
    this.controls.enabled = false; this.canvas.style.cursor = 'grabbing';
  }
  end() {
    if (this.drag) this.frame();
    this.over = null;
    if (!this.drag) return;
    const { id, start, live } = this.drag;
    this.drag = null; this.controls.enabled = true; this.tag.hidden = true; this.canvas.style.cursor = '';
    if (live) this.moved?.(id, start, null);        // let go
  }
  /** Once per picture, so fast mice don't queue up work. */
  frame() {
    const e = this.over, g = this.drag;
    if (!e) return;
    this.over = null;
    if (!g) {
      if (e.buttons) return;
      const on = !!this.hit(e);
      if (on || this.hot) this.canvas.style.cursor = on ? 'grab' : '';
      this.hot = on;
      return;
    }
    if (!g.live && Math.hypot(e.clientX - g.x, e.clientY - g.y) < 4) return;        // a click only selects it
    g.live = true;
    const to = this.aim(e).ray.intersectPlane(g.plane, new THREE.Vector3());
    if (!to) return;
    const by = to.sub(g.point);
    this.tag.textContent = this.moved(g.id, g.start, [by.x, by.y * g.side, by.z]);
    const b = this.host.getBoundingClientRect();
    this.tag.style.left = e.clientX - b.left + 'px'; this.tag.style.top = e.clientY - b.top + 'px';
    this.tag.hidden = false;
  }
}
