import * as V from '/viewer.js';
import { Live, cellsFor, supported } from '/live.js';
import { RIMS, tyresFor, tyreTall, pickTyre } from '/wheels.js';
import * as P from '/parts.js';
import { History } from '/history.js';

const $ = id => document.getElementById(id);
const api = async (path, opt = {}) => {
  const r = await fetch('/api/' + path, { ...opt, headers: { 'X-Air-Drag': '1', ...(opt.headers || {}) } });
  if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || 'The app didn\'t answer properly.');
  return r;
};
const post = (path, body) => api(path, { method: 'POST', body: JSON.stringify(body || {}) }).then(r => r.json());
const el = (tag, props = {}, ...kids) => {
  const e = Object.assign(document.createElement(tag), props);
  e.append(...kids);
  return e;
};
const fmt = (x, d = 3) => {
  if (x == null || !isFinite(x)) return '–';
  const a = Math.abs(x);
  if (a >= 1000) return Math.round(x).toLocaleString('en-US');
  if (a === 0) return '0';
  return String(+x.toPrecision(d));
};
const pct = x => (x > 0 ? '+' : x < 0 ? '−' : '') + Math.abs(x * 100).toFixed(1) + '%';

let state = { models: [], runs: [] };
let modelId = null, modelVer = null, runId = null, viewMode = 'drag', shown = null;
let focus = null, focusAt = null;       // on: the box around one part, { c, size }. focusAt: where it was last, to use again
try { focusAt = JSON.parse(localStorage.getItem('focus')); } catch { /* start fresh */ }
let last = localStorage.getItem('last-result');        // the result to go back to
let kind = 'car', quality = navigator.hardwareConcurrency > 8 ? 'quick' : 'draft', scale = 0.001, base = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
let picked = new Set(), metric = 'drag', nameTouched = false;
const cache = new Map();

// ---------------------------------------------------------------- set-up panel
const mul = (a, b) => a.map(r => b[0].map((_, j) => r.reduce((s, x, k) => s + x * b[k][j], 0)));
const rad = d => d * Math.PI / 180;
const n = id => { const x = parseFloat($(id).value); return isFinite(x) ? x : 0; };
function rotation(tilt = true) {
  if (!tilt) return base;
  const a = rad(n('pitch')), y = rad(n('yaw'));
  const P = [[Math.cos(a), 0, Math.sin(a)], [0, 1, 0], [-Math.sin(a), 0, Math.cos(a)]];
  const Y = [[Math.cos(y), -Math.sin(y), 0], [Math.sin(y), Math.cos(y), 0], [0, 0, 1]];
  return mul(Y, mul(P, base));
}
const grounded = () => kind === 'car';
const speedMs = () => n('speed') * parseFloat($('speedUnit').value);

let wheelMode = 'none', wheels = null;     // wheels: sizes and places, in the car's own frame and metres
const WHEEL = { none: 'Nothing spins.', add: 'Four hollow wheels that spin at road speed.', own: 'The ringed parts of your model spin at road speed.' };
const FLUSH = 0.008;                       // tyres sit this far inside the edge of the arch
/** Wheel sizes and places for the viewer. */
function wheelSpec() {
  if (!wheels || wheelMode === 'none' || !grounded()) return null;
  const own = wheelMode === 'own', d = own ? wheels.d : tyreTall(wheels.rim, wheels.tyre, wheels.side), width = own ? wheels.width : wheels.tyre / 1000;
  return { ...wheels, d, width, rim: own ? 0 : wheels.rim, rot: rotation(false), yaw: rad(n('yaw')), own };
}
/** Find where the wheels go. keep: leave the chosen tyre alone. */
function fitWheels(keep) {
  const own = wheelMode === 'own', g = V.fitWheels(rotation(false), scale, own), was = wheels;
  wheels = { ...g, inset: own ? 0 : FLUSH, fit: { front: g.front, rear: g.rear, inset: own ? 0 : FLUSH } };
  if (!own) Object.assign(wheels, keep && was?.rim ? { rim: was.rim, tyre: was.tyre, side: was.side, custom: was.custom } : pickTyre(g.d, g.width), { miss: 0 });
  seat();
}
/** Ride height that puts the tyres on the road and the axles in the middle of the arches. */
function seat() {
  if (wheelMode === 'add') $('gap').value = Math.max(0, Math.round((wheelSpec().d / 2 - wheels.z) * 1000));
}
/** Wheels dragged in the view: by so much along the car (axle 0 front, 1 rear) and inwards. */
function moveWheels(start, axle, along, inward) {
  if (!start) return { ...wheels };
  const F = start.fit, snap = (x, to) => Math.abs(x - to) < 0.012 * start.length ? to : x;
  if (along != null) {
    const k = axle ? 'rear' : 'front', to = snap(start[k] + along, F[k]), by = to - start[k];
    wheels.front = start.front + ($('whLink').checked || !axle ? by : 0);
    wheels.rear = start.rear + ($('whLink').checked || axle ? by : 0);
  } else wheels.inset = snap(start.inset + inward, F.inset);
  syncWheels(); preview(false); remember();
  const at = Math.abs((axle ? wheels.rear - F.rear : wheels.front - F.front)), mm = x => Math.round(Math.abs(x) * 1000);
  if (along == null) return wheels.inset === F.inset ? 'Level with the bodywork' : wheels.inset > F.inset ? `${mm(wheels.inset)} mm sunk in` : `${mm(wheels.inset - F.inset)} mm further out`;
  return wheels.sure && at < 1e-6 ? 'Centered in the arch' : `Wheelbase ${mm(wheels.rear - wheels.front)} mm`;
}
function wheelTrouble() {
  if (wheelMode === 'none' || !wheels) return '';
  if (!wheels.sure) return ' I couldn\'t find where they go, so drag them into place.';
  const d = wheelSpec().d;
  if (wheelMode === 'add' && (d > 2.02 * wheels.arch || d < 1.45 * wheels.arch)) return d > 2 * wheels.arch ? ' This tire is too big for the arches.' : ' This tire is small for the arches. If no size fits, check the car\'s size below.';
  return '';
}
function wheelHint() {
  $('whHint').textContent = shown || live ? 'Go back to setup to drag the wheels.'
    : `Drag a ${wheelMode === 'own' ? 'ring' : 'wheel'} to move it. The other side always matches.`;
}
function syncWheels() {
  if (!wheels) return;
  const own = wheelMode === 'own', mm = x => Math.round(x * 1000), put = (id, v) => { if (document.activeElement !== $(id)) $(id).value = v; };
  $('tyreOpts').hidden = $('whIn').hidden = own; $('ownOpts').hidden = !own;
  wheelHint();
  $('whFit').textContent = own ? 'Find the wheels again' : 'Center in the arches';
  put('whB', mm(wheels.rear - wheels.front)); put('whI', mm(wheels.inset));
  $('wheelNote').textContent = WHEEL[wheelMode] + wheelTrouble();
  if (own) { put('whOD', mm(wheels.d)); put('whOW', mm(wheels.width)); return; }
  if (!$('whRim').length) $('whRim').replaceChildren(...RIMS.map(r => new Option(`${r} in`, r)));
  $('whRim').value = wheels.rim;
  const is = `${wheels.tyre}/${wheels.side}`, list = tyresFor(wheels.rim).map(t => t.join('/'));
  $('whTyre').replaceChildren(...list.map(t => new Option(`${t} R${wheels.rim}`, t)), new Option('Other…', 'own'));
  $('whTyre').value = wheels.custom || !list.includes(is) ? 'own' : is;
  $('tyreOwn').hidden = $('whTyre').value !== 'own';
  put('whTW', wheels.tyre); put('whTS', wheels.side);
}
// ---- separate parts, such as a wing. Places are in the car's own frame, see parts.js
let parts = [], sel = null, groupId = null, goal = 'down';
const fresh = new Set(), fetching = new Set();      // just added, still to be placed; and being loaded
const partModel = id => state.models.find(m => m.id === id && m.role === 'part');
const keyOf = id => `${id}:${partModel(id)?.version}`;
const ready = p => p.on && p.rot && partModel(p.id)?.status === 'ready' && V.hasPart(keyOf(p.id));
const spec = (p, more) => ({ key: keyOf(p.id), id: p.id, turn: P.partTurn(p), scale: p.scale, at: [p.x, p.y, p.z], mirror: p.mirror, on: p.id === sel, ...more });
const chosen = () => parts.find(p => p.id === sel && ready(p));
let carIs = {};
/** Length, width and height of the car, in metres. */
function carSize() {
  const key = JSON.stringify([modelId, modelVer, base, scale]);
  if (carIs.key !== key) carIs = { key, size: V.measure(rotation(false)).size.map(x => x * scale) };
  return carIs.size;
}
const heightOf = p => grounded() ? V.placeParts([spec(p)])[0]?.at[2] ?? p.z : p.z;
/** Keep a part out of the road. */
function lift(p) {
  if (!grounded()) return;
  const low = V.partBox(V.placeParts([spec(p)])).min[2];
  if (low < 0.005) p.z += 0.005 - low;
}
function toTail(p) {
  const [L, , H] = carSize(), g = V.partPoints(keyOf(p.id)), s = P.sizeOf(g.pos, P.partTurn(p)).size.map(x => x * p.scale);
  p.x = L / 2 - s[0] / 2; p.y = 0;
  p.z = Math.max(0.85 * H, V.topAt(p.x - s[0] / 2, p.x + s[0] / 2) + s[2] / 2 + 0.3 * s[0]);
}
/** Work out how a part that was just added goes on this car. */
function firstPlace(p) {
  const m = partModel(p.id), g = V.partPoints(keyOf(p.id)), car = state.models.find(x => x.id === modelId), [L, W, H] = carSize();
  const drawn = P.sizeOf(g.pos, base).size.map(x => x * scale);
  if (car?.mid && m.mid && m.report.unit === car.report.unit) {        // drawn in the same file as the car?
    const c = V.measure(rotation(false)), d = m.mid.map((x, k) => x - car.mid[k]);
    const at = base.map((r, k) => (r[0] * d[0] + r[1] * d[1] + r[2] * d[2] - (k < 2 ? (c.lo[k] + c.hi[k]) / 2 : c.lo[2])) * scale);
    if (P.drawnInPlace(at, drawn, m.mid.map(x => x * scale), [L, W, H])) {
      Object.assign(p, { rot: base, scale, x: at[0], y: at[1], z: at[2] });
      return `${m.name} is where it was drawn on the car.`;
    }
  }
  p.rot = drawn[1] > drawn[0] && drawn[0] > drawn[2] && m.report.unit === scale ? base : P.guessTurn(g.pos, g.idx);
  p.scale = P.guessScale(P.sizeOf(g.pos, p.rot).size[1], m.report.unit, W, m.report.unit_known);
  toTail(p);
  return `${m.name} is above the tail. Check that it's the right way round, then drag it into place.`;
}
/** Fetch the shapes of the parts in use, then show them. */
async function loadParts() {
  if (modelVer == null || arranging) return;
  for (const p of [...parts]) {
    const m = partModel(p.id), key = keyOf(p.id);
    if (!p.on || m?.status !== 'ready') { if (m?.status === 'failed' && fresh.delete(p.id)) { partNote(m.error); p.on = false; } continue; }
    if ((V.hasPart(key) && p.rot) || fetching.has(key)) continue;
    fetching.add(key);
    const on = modelId;
    try {
      if (!V.hasPart(key)) V.loadPart(key, await (await api(`models/${p.id}/mesh`)).arrayBuffer(), m.report?.sealed !== false);
      if (on !== modelId) continue;
      if (!p.rot) { partNote(firstPlace(p)); sel = p.id; }
      if (live || starting) refreshParts();
      else if (!shown) preview(fresh.has(p.id));
      fresh.delete(p.id); remember(); drawPartList();
    } catch (e) { partNote(e.message); } finally { fetching.delete(key); }
  }
}
const partNote = text => { $('partNote').textContent = text; };
const PARTS = 'Add a wing, splitter or anything else as its own file, then drag it into place.';
async function addPart(file) {
  partNote(`Copying ${file.name} into the app…`);
  try { usePart(await (await api('models?part=1&name=' + encodeURIComponent(file.name) + ($('autoFill').checked ? '&fill=1' : ''), { method: 'POST', body: file })).json()); }
  catch (e) { partNote(e.message); }
}
async function usePart(m) {
  const had = parts.find(p => p.id === m.id);
  if (had) { had.on = true; sel = m.id; drawPartList(); return; }        // never twice
  parts.push({ id: m.id, on: true, rot: null, scale: 1, x: 0, y: 0, z: 0, angle: 0, mirror: false });
  fresh.add(m.id); sel = m.id;
  partNote('Getting the part ready…'); drawPartList();
  await poll();
}
$('pickPart').onclick = () => $('partFile').click();
$('partFile').onchange = () => { if ($('partFile').files[0]) addPart($('partFile').files[0]); $('partFile').value = ''; };
/** Back to the setup if something else is on screen, so changes can be seen. Wind that's playing carries on. */
function showSetup() { runId = null; if (live || starting) refreshParts(); else preview(false); render(); }
const partsOn = () => arranging ? [] : parts.filter(ready);
let inAir = null;           // the parts the live wind knows about
const airKey = () => JSON.stringify(partsOn().map(p => spec(p, { on: 0 })));
/** Show the parts as they are now. In the live wind the air is told too, once a part is let go. */
async function refreshParts(done = true) {
  if (!live && !starting) return preview(false);
  const on = partsOn(), flat = V.setParts(on.map(p => spec(p)));
  V.onParts(on.length ? movePart : null, pickPart);
  syncPart(); focusNote();
  if (!live) return;                    // startLive looks again when it's ready
  live.showParts(flat);
  if (!done || airKey() === inAir) return;
  inAir = airKey();
  const sim = live;
  try { if (!await sim.reshape(liveModel()) && sim === live) { stopLive(); startLive(); } }
  catch (e) { if (sim === live) { stopLive(); notice(e.message, 'bad'); preview(false); } }
}
const liveModel = () => ({ ...V.liveScene(), still: grounded() && !$('moving').checked });
function drawPartList() {
  const all = state.models.filter(m => m.role === 'part').sort((a, b) => a.created - b.created);
  $('partList').replaceChildren(...all.map(m => {
    const p = parts.find(q => q.id === m.id);
    const li = item(m.name, m.status === 'ready' ? '' : m.status === 'failed' ? 'failed' : 'preparing', p?.on && m.id === sel, () => {
      if (!p?.on) return c.click();
      sel = m.id; showSetup(); drawPartList();
    }, () => remove('models/' + m.id, m.name));
    const c = el('input', { type: 'checkbox', checked: !!p?.on, ariaLabel: `Put ${m.name} on this model` });
    c.onchange = async () => {
      const p = parts.find(q => q.id === m.id);
      if (!p) return void usePart(m);
      p.on = c.checked; sel = p.on ? p.id : sel === p.id ? null : sel;
      await loadParts(); showSetup(); drawPartList(); remember();
    };
    li.prepend(c);
    return li;
  }));
  if (!all.length) { partNote(PARTS); $('partNote').append(' Or try a ', el('button', { className: 'link', textContent: 'simple wing', onclick: () => post('samples', { name: 'Simple wing' }).then(usePart).catch(e => partNote(e.message)) }), '.'); }
  syncPart();
}
function syncPart() {
  const p = chosen();
  $('partOpts').hidden = !p || !!shown || arranging;
  $('focusRow').hidden = parts.some(ready);
  $('partPick').hidden = !!p || !!shown || arranging || !parts.some(ready);
  if (!p) return;
  const mm = x => Math.round(x * 1000), put = (id, v) => { if (document.activeElement !== $(id)) $(id).value = v; }, [L] = carSize();
  put('ptZ', mm(heightOf(p))); put('ptX', mm(p.x < 0 ? p.x + L / 2 : L / 2 - p.x)); put('ptY', mm(p.y)); put('ptA', +p.angle.toFixed(1));
  put('ptW', mm(P.sizeOf(V.partPoints(keyOf(p.id)).pos, p.rot).size[1] * p.scale));
  $('ptZName').textContent = grounded() ? 'Height above the road' : 'Height above the underside';
  $('ptXName').textContent = p.x < 0 ? 'Behind the nose' : 'Ahead of the tail';
  $('ptM').checked = p.mirror;
  trySync();
}
function partChanged(done = true) { const p = chosen(); if (p) lift(p); refreshParts(done); if (done) remember(); }
for (const [id, fn] of Object.entries({
  ptZ: (p, x) => { p.z += x / 1000 - heightOf(p); }, ptX: (p, x) => { const L = carSize()[0]; p.x = p.x < 0 ? x / 1000 - L / 2 : L / 2 - x / 1000; },
  ptY: (p, x) => { p.y = x / 1000; }, ptA: (p, x) => { p.angle = Math.max(-90, Math.min(90, x)); },
  ptW: (p, x) => { if (x > 0) p.scale = x / 1000 / P.sizeOf(V.partPoints(keyOf(p.id)).pos, p.rot).size[1]; } }))
  $(id).onchange = () => { const p = chosen(); if (p && $(id).value !== '') fn(p, n(id)); $(id).blur(); partChanged(); };
$('ptM').onchange = () => { const p = chosen(); p.mirror = $('ptM').checked; if (p.mirror && !p.y) p.y = 0.4 * carSize()[1]; partChanged(); };
for (const [id, q] of [['ptSpin', [[0, -1, 0], [1, 0, 0], [0, 0, 1]]], ['ptRoll', [[1, 0, 0], [0, 0, -1], [0, 1, 0]]], ['ptTip', [[0, 0, -1], [0, 1, 0], [1, 0, 0]]]])
  $(id).onclick = () => { const p = chosen(); p.rot = mul(q, p.rot); partChanged(); };
$('ptTail').onclick = () => { toTail(chosen()); partChanged(); };
/** A part clicked in the view, or null for a click beside it. */
function pickPart(id) { sel = id; showSetup(); drawPartList(); }
/** A part dragged in the view, see PartDrag. */
function movePart(id, start, by) {
  const p = parts.find(q => q.id === id);
  if (!start) { sel = id; drawPartList(); return { x: p.x, y: p.y, z: p.z }; }
  if (!by) return void (partChanged(), drawPartList());
  const d = V.inCar(by), y = start.y + d[1];
  Object.assign(p, { x: start.x + d[0], y: !p.mirror && Math.abs(y) < 0.03 * carSize()[1] ? 0 : y, z: start.z + d[2] });
  partChanged(false);
  const mm = x => `${Math.round(x * 1000).toLocaleString('en-US')} mm`, tail = carSize()[0] / 2 - p.x;
  return `${mm(heightOf(p))} up, ${p.x < 0 ? `${mm(p.x + carSize()[0] / 2)} behind the nose` : tail < 0 ? `${mm(-tail)} behind the tail` : `${mm(tail)} ahead of the tail`}${p.y ? `, ${mm(Math.abs(p.y))} off center` : ''}`;
}
// ---- trying it in several spots
/** Every spot to test, as copies of the part. */
function spots() {
  const p = chosen(), get = k => P.spread(+$('tr' + k).value, Math.max(0, n(`tr${k}s`)));
  return p ? get('Z').flatMap(z => get('X').flatMap(x => get('A').map(a => ({ ...p, z: p.z + z / 1000, x: p.x + x / 1000, angle: p.angle + a })))) : [];
}
const lowest = list => Math.min(...list.map(p => V.partBox(V.placeParts([spec(p)])).min[2]));
function trySync() {
  const list = spots(), k = list.length, one = k === 1;
  for (const a of 'ZXA') $(`tr${a}s`).disabled = $('tr' + a).value === '1';
  const took = state.runs.filter(r => r.status === 'done' && r.params.quality === quality && (r.params.focus || r.params.parts?.length)).map(r => r.result.seconds).sort((a, b) => a - b);
  const each = took.length ? took[took.length >> 1] : { quick: 240, draft: 80 }[quality] ?? null, min = each && Math.max(1, Math.round((k + 1) * each / 60));
  const trouble = k > 30 ? 'That\'s more than 30 spots. Try fewer.' : grounded() && lowest(list) < 0 ? 'The lowest spot is in the road. Raise the part or put the heights closer together.' : '';
  $('trNote').textContent = trouble || `${one ? 'Runs the model with the part and without it' : `Runs all ${k} spots, plus one without the part`}, so you see what the part changes.`
    + (min ? ` About ${min < 90 ? `${min} min` : `${fmt(min / 60, 2)} hours`} at ${quality[0].toUpperCase() + quality.slice(1)}.` : '');
  $('trGo').textContent = one ? 'Test with and without it' : `Test ${k} spots`;
  $('trGo').disabled = !!trouble;
}
for (const id of ['trZ', 'trX', 'trA', 'trZs', 'trXs', 'trAs']) $(id).onchange = () => { if (live || starting) trySync(); else preview(false); };
const KIND = {
  car: 'Sits on a road.',
  plane: 'Flies in open air. Drag and lift are rated against wing area.',
  other: 'Hangs in open air with nothing around it.',
};
const QUAL = {
  draft: 'A first look, in a minute or two. Can be off by a fifth.',
  quick: 'A rough answer, for checking the setup.',
  standard: 'Good for comparing designs.',
  fine: 'For final numbers. Uses several GB of memory.',
};
function press(group, v) {
  for (const b of $(group).children) b.setAttribute('aria-pressed', b.dataset.v === v);
}
function syncPanel() {
  press('kind', kind); press('quality', quality);
  $('kindNote').textContent = KIND[kind];
  focusNote();
  $('groundOpts').hidden = !grounded();
  $('wingRow').hidden = kind !== 'plane';
  $('wheelSec').hidden = !grounded(); $('wheelOpts').hidden = wheelMode === 'none';
  syncWheels();
  press('wheels', wheelMode); $('wheelNote').textContent = WHEEL[wheelMode] + wheelTrouble();
  $('pitchName').textContent = kind === 'plane' ? 'Angle of attack' : 'Nose up';
}
const lenUnit = () => parseFloat($('lenUnit').value);
function syncSize(fromLen) {
  const s = V.measure(rotation(false)).size;
  if (fromLen) {
    const L = n('len') * lenUnit();
    if (L > 0) { scale = L / s[0]; $('unit').value = 'custom'; }
  } else $('len').value = +(s[0] * scale / lenUnit()).toPrecision(4);
  const f = x => fmt(x * scale / lenUnit()), u = $('lenUnit').selectedOptions[0].text;
  $('dims').textContent = `${f(s[0])} ${u} long, ${f(s[1])} ${u} wide, ${f(s[2])} ${u} tall`;
}
function moveFocus(spec, done) {
  focus = focusAt = spec;
  focusNote();
  if (done) { localStorage.setItem('focus', JSON.stringify(spec)); remember(); }
}
function focusNote() {
  const own = parts.some(ready);
  $('focus').checked = !!focus; $('focusNote').hidden = !focus && !own;
  $('qualityNote').textContent = QUAL[quality];
  if (own) return void ($('focusNote').textContent = 'Most of the detail goes to the part you added, and the rest of the model is done roughly.');
  if (!focus) return;
  const s = focus.size.map(x => fmt(x / lenUnit()));
  $('focusNote').textContent = `Click the part to put the box on it, then pull the dots to fit. Most of the detail goes there, and the rest of the model is done roughly. You also get the drag and lift of the inside by itself. `
    + `Box: ${s[0]} long, ${s[1]} wide, ${s[2]} tall (${$('lenUnit').selectedOptions[0].text}).`;
}
$('focus').onchange = () => { focus = $('focus').checked ? focusAt || {} : null; if (focus && !focus.c) focus = { c: [NaN, NaN, NaN], size: [1, 1, 1] }; preview(false); render(); focusNote(); remember(); };
function preview(refit) {
  if (!modelId || modelVer == null) return;
  stopLive();
  shown = null;
  const on = partsOn().map(p => spec(p)), p = on.length && chosen(), many = p ? spots() : [];
  const ghosts = many.length > 1 && many.length <= 30 ? many.filter(q => q.x !== p.x || q.z !== p.z || q.angle !== p.angle).map(q => spec(q, { ghost: true })) : [];
  V.showModel({ rot: rotation(!arranging), base: rotation(false), scale, onGround: grounded(), gap: n('gap') / 1000, wheel: arranging ? null : wheelSpec(), parts: [...on, ...ghosts] }, refit);
  V.onParts(on.length ? movePart : null, pickPart);
  syncPart();
  V.onWheels(arranging || !wheels ? null : moveWheels);
  if (focus && !arranging && !on.length) V.showFocus(focus, moveFocus);
  $('modes').hidden = $('legend').hidden = true;
  backButton();
}
function suggestName() {
  if (nameTouched || !modelId) return;
  const m = state.models.find(x => x.id === modelId);
  let s = `${m?.name || 'Model'}, ${$('speed').value} ${$('speedUnit').selectedOptions[0].text}`;
  if (n('pitch')) s += `, ${n('pitch')}°`;
  $('name').value = s;
}

for (const g of ['kind', 'quality']) $(g).onclick = e => {
  const v = e.target.dataset.v;
  if (!v) return;
  if (g === 'kind') kind = v; else quality = v;
  syncPanel();
  if (g === 'kind') preview(true); else syncPart();
};
// ---- positioning the model
let arranging = false, past = [], guessed = null;
const HINT = 'Point the nose into the wind. Drag a ring to turn the model, or click its label for a quarter turn.';
function setArranging(on, show = true) {
  if (on && (!modelId || modelVer == null)) return;
  const changed = on !== arranging;
  arranging = on;
  if (on) { stopLive(); runId = null; if (changed) past = []; }
  V.arrange(on, R => reposition(mul(R, base)), pickSide);
  $('arrange').hidden = !on;
  $('position').setAttribute('aria-pressed', on);
  $('position').textContent = on ? 'Done positioning' : 'Position model';
  picking(null);
  if (!on && changed) {
    if (past.length && wheels) { fitWheels(true); syncPanel(); }      // the car was turned, so its arches moved
    remember(past.length ? 'same' : false);
  }
  if (show && changed) { preview(true); render(); }
}
function picking(what) {
  V.setPick(what);
  $('setFront').setAttribute('aria-pressed', what === 'front');
  $('setTop').setAttribute('aria-pressed', what === 'top');
  $('arrHint').textContent = what ? `Click the side that is the ${what} of your model. Drag to look around it first.`
    : guessed && !guessed.sure && !past.length ? 'I couldn\'t tell which end is the front, so check it. ' + HINT : HINT;
  $('undo').disabled = !past.length;
}
function reposition(next, keep = true) {
  if (keep) past.push(base);
  base = next;
  picking(null);
  syncSize(); preview(false); remember(!keep);
}
/** Turn the model so the picked side of the file faces the wind, or up. */
function pickSide(what, axis, sign) {
  const d = base.map(r => r[axis] * sign), to = what === 'front' ? [-1, 0, 0] : [0, 0, 1];
  const c = d.reduce((s, x, k) => s + x * to[k], 0);
  if (c > 0.9999) return picking(null);
  if (c < -0.9999) return reposition(mul(what === 'front' ? [[-1, 0, 0], [0, -1, 0], [0, 0, 1]] : [[1, 0, 0], [0, -1, 0], [0, 0, -1]], base));
  const [x, y, z] = [d[1] * to[2] - d[2] * to[1], d[2] * to[0] - d[0] * to[2], d[0] * to[1] - d[1] * to[0]], k = 1 / (1 + c);
  reposition(mul([[x * x * k + c, x * y * k - z, x * z * k + y], [x * y * k + z, y * y * k + c, y * z * k - x], [x * z * k - y, y * z * k + x, z * z * k + c]], base));
}
$('position').onclick = () => setArranging(!arranging);
$('arrDone').onclick = () => setArranging(false);
for (const [id, what] of [['setFront', 'front'], ['setTop', 'top']]) $(id).onclick = () => picking($(id).getAttribute('aria-pressed') === 'true' ? null : what);
$('around').onclick = () => reposition(mul([[-1, 0, 0], [0, -1, 0], [0, 0, 1]], base));
$('undo').onclick = () => { if (past.length) reposition(past.pop(), false); };
$('startOver').onclick = () => reposition((guessed ??= V.guessPosition()).rot);
addEventListener('keydown', e => {
  if (!arranging || e.target.matches('input, select')) return;
  if (e.key === 'Escape') $('setFront').getAttribute('aria-pressed') === 'true' || $('setTop').getAttribute('aria-pressed') === 'true' ? picking(null) : setArranging(false);
  if (e.key.toLowerCase() === 'z' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); $('undo').click(); }
});

// The slider and its number box move together
for (const id of ['pitch', 'yaw']) {
  $(id + 'Slide').oninput = () => { $(id).value = $(id + 'Slide').value; angles(); };
  $(id).oninput = angles;
}
function angles() {
  for (const id of ['pitch', 'yaw']) $(id + 'Slide').value = n(id);
  if (arranging) setArranging(false); else preview(false);
  suggestName();
}
$('gap').oninput = () => preview(false);
$('wheels').onclick = e => {
  const v = e.target.dataset.v;
  if (!v || v === wheelMode) return;
  if (v === 'none' && wheelMode === 'add') $('gap').value = 0;
  wheelMode = v; wheels = null;
  if (v !== 'none') fitWheels();
  syncPanel(); preview(false); remember();
};
$('whFit').onclick = () => { fitWheels(true); syncPanel(); preview(false); remember(); };
$('whRim').onchange = () => {
  // A different wheel keeps the tyre as close as it can to the same height, the way people really swap them
  const d = wheelSpec().d;
  Object.assign(wheels, pickTyre(d, wheels.tyre / 1000, +$('whRim').value), { custom: false });
  seat(); syncWheels(); preview(false);
};
$('whTyre').onchange = () => {
  const v = $('whTyre').value;
  wheels.custom = v === 'own';
  if (!wheels.custom) [wheels.tyre, wheels.side] = v.split('/').map(Number);
  seat(); syncWheels(); preview(false);
};
for (const [id, k] of [['whTW', 'tyre'], ['whTS', 'side']]) $(id).onchange = () => { if (n(id) > 0) { wheels[k] = n(id); seat(); } syncWheels(); preview(false); };
for (const [id, k] of [['whOD', 'd'], ['whOW', 'width']]) $(id).oninput = () => { if (n(id) > 0) { wheels[k] = n(id) / 1000; preview(false); } };
$('whB').oninput = () => {
  const b = n('whB') / 1000, c = (wheels.front + wheels.rear) / 2;
  if (b > 0) { wheels.front = c - b / 2; wheels.rear = c + b / 2; preview(false); }
};
$('whI').oninput = () => { wheels.inset = n('whI') / 1000; preview(false); };
$('air').onchange = () => { if ($('air').value === 'custom') $('rho').focus(); else $('rho').value = $('air').value; };
$('rho').oninput = syncAir;
function syncAir() { $('air').value = [...$('air').options].find(o => +o.value === n('rho'))?.value || 'custom'; }

// How visible undisturbed air is, in the live wind and the airflow view
$('calm').value = localStorage.getItem('calm') ?? 30;
$('calm').oninput = () => { V.setCalm($('calm').value / 100); localStorage.setItem('calm', $('calm').value); };
V.setCalm($('calm').value / 100);
$('sway').value = localStorage.getItem('sway') ?? 30;
$('sway').oninput = () => { if (live) live.sway = $('sway').value / 100; localStorage.setItem('sway', $('sway').value); };
$('moving').onchange = () => { remember(); if (live) { stopLive(); startLive(); } };
$('count').value = localStorage.getItem('count') ?? (+localStorage.getItem('cardSpeed') < 6e8 && localStorage.getItem('cardSpeed') ? 15000 : 40000);
$('detail').value = localStorage.getItem('detail') ?? 'auto';
$('detail').onchange = () => { localStorage.setItem('detail', $('detail').value); if (live) { stopLive(); startLive(); } };
const showCount = () => { $('countText').textContent = (+$('count').value).toLocaleString('en-US'); };
$('count').oninput = () => { live?.setCount(+$('count').value); localStorage.setItem('count', $('count').value); showCount(); };
showCount();

$('lenUnit').onchange = () => syncSize();
for (const id of ['speed', 'speedUnit']) $(id).addEventListener('input', suggestName);
$('unit').onchange = () => {
  if ($('unit').value === 'custom') return $('len').focus();
  scale = parseFloat($('unit').value); syncSize(); resized();
};
$('len').onchange = () => { syncSize(true); resized(); };
function resized() { if (wheels) { fitWheels(); syncPanel(); } preview(true); }
$('name').oninput = () => { nameTouched = $('name').value.trim() !== ''; };

// Each model's setup is remembered on this PC
const KEEP = ['pitch', 'yaw', 'gap', 'speed', 'speedUnit', 'wing', 'lenUnit', 'rho'];
function setupNow() {
  const o = { kind, base, scale, wheelMode, wheels, focus, parts: parts.filter(p => p.rot), moving: $('moving').checked };
  for (const k of KEEP) o[k] = $(k).value;
  return o;
}
/** how: true takes back the last step, 'same' makes this part of it. */
function remember(how) {
  if (!modelId || modelVer == null) return;
  localStorage.setItem('setup-' + modelId, JSON.stringify(setupNow()));
  if (how === true && history.past.length) history.back();
  if (how === true || how === 'same') history.now = moment();
  if (!V.dragging() && !fresh.size) history.note(moment());        // a whole drag is one step
}
// ---- undo and redo
const history = new History(), TRIES = ['trZ', 'trX', 'trA', 'trZs', 'trXs', 'trAs'];
const moment = () => JSON.stringify({ ...setupNow(), quality, tries: TRIES.map(id => $(id).value) });
addEventListener('pointerup', () => setTimeout(remember));
/** Put a remembered setup back into the panel. */
function restore(o) {
  ({ kind, base, scale, wheelMode = 'none', wheels = null, focus = null, parts = [] } = o);
  parts = parts.filter((p, i) => parts.findIndex(q => q.id === p.id) === i);
  for (const k of KEEP) if (o[k] != null) $(k).value = o[k];
  $('moving').checked = o.moving ?? true;
  for (const k of ['pitch', 'yaw']) $(k + 'Slide').value = n(k);
  syncAir();
  $('unit').value = [...$('unit').options].find(u => +u.value === scale)?.value || 'custom';
}
let told;
function tell(text) {
  $('toast').textContent = text; $('toast').hidden = false;
  clearTimeout(told); told = setTimeout(() => { $('toast').hidden = true; }, 1400);
}
function travel(forward) {
  if (!modelId || modelVer == null || V.dragging()) return;
  document.activeElement?.blur();                // a field being typed in keeps its text otherwise
  const was = JSON.stringify({ ...setupNow(), ...APART }), kindWas = kind, state = forward ? history.forward() : history.back();
  if (!state) return tell(forward ? 'Nothing to redo' : 'Nothing to undo');
  const o = JSON.parse(state), sel0 = sel;
  parts = []; restore(o);
  parts = parts.filter(p => partModel(p.id));
  quality = o.quality; TRIES.forEach((id, i) => { $(id).value = o.tries[i]; });
  sel = parts.find(p => p.on && p.id === sel0)?.id ?? parts.find(p => p.on)?.id ?? null;
  localStorage.setItem('setup-' + modelId, JSON.stringify(setupNow()));
  runId = null;
  syncPanel(); syncSize(); suggestName();
  const wind = live && was !== JSON.stringify({ ...setupNow(), ...APART });
  if (live && !wind || starting) refreshParts(); else preview(kind !== kindWas);
  if (wind) startLive();                         // the model itself changed, so the air starts again
  drawPartList(); render(); loadParts();
  tell(forward ? 'Redone' : 'Undone');
}
let typed = null;             // what the field in use held when it was last settled
addEventListener('focusin', e => { typed = e.target.value; });
addEventListener('change', e => { typed = e.target.value; });
addEventListener('keydown', e => {
  const key = e.key.toLowerCase(), redo = key === 'y' || key === 'z' && e.shiftKey;
  if (!(e.ctrlKey || e.metaKey) || e.altKey || key !== 'z' && key !== 'y' || arranging && !redo) return;
  // Half-typed text and names are the field's own to undo
  if (e.target.matches?.('input:not([type]), input[type=text], textarea') || e.target.matches?.('input[type=number]') && e.target.value !== typed) return;
  e.preventDefault();
  if (!arranging) travel(redo);
});
function recall(id) {
  try { return JSON.parse(localStorage.getItem('setup-' + id)); } catch { return null; }
}
$('setup').addEventListener('change', remember);
$('setup').addEventListener('click', () => setTimeout(remember));

// ---------------------------------------------------------------- models
function notice(text, cls = '') { $('notice').textContent = text; $('notice').className = 'note ' + cls; }
async function addFile(file) {
  if (!file) return;
  notice(`Copying ${file.name} into the app…`);
  try {
    const m = await (await api('models?name=' + encodeURIComponent(file.name) + ($('autoFill').checked ? '&fill=1' : ''), { method: 'POST', body: file })).json();
    selectModel(m.id);
    await poll();
  } catch (e) { notice(e.message, 'bad'); }
}
$('pick').onclick = () => $('file').click();
$('autoFill').checked = localStorage.getItem('autoFill') === '1';
$('autoFill').onchange = () => localStorage.setItem('autoFill', $('autoFill').checked ? '1' : '0');
const showFix = o => {
  $('fxFill').checked = !!o.fill; $('fxFloor').checked = !!o.floor; $('fxWrap').checked = o.mode === 'wrap';
  $('fxStrong').checked = !!o.strong; $('fxDetail').checked = o.res > 320; $('fxMore').hidden = !$('fxWrap').checked;
};
$('fxWrap').onchange = () => { $('fxMore').hidden = !$('fxWrap').checked; };
$('file').onchange = () => { addFile($('file').files[0]); $('file').value = ''; };
let depth = 0;
addEventListener('dragenter', e => { e.preventDefault(); depth++; document.body.classList.add('dragging'); });
addEventListener('dragleave', () => { if (--depth <= 0) { depth = 0; document.body.classList.remove('dragging'); } });
addEventListener('dragover', e => e.preventDefault());
addEventListener('drop', e => {
  e.preventDefault(); depth = 0; document.body.classList.remove('dragging');
  const f = e.dataTransfer.files[0];
  if (f && e.target.closest?.('#partSec')) addPart(f); else addFile(f);
});
document.querySelectorAll('[data-sample]').forEach(b => b.onclick = async () => {
  kind = b.dataset.sample.includes('plane') ? 'plane' : 'car';
  $('speed').value = kind === 'plane' ? 120 : 60;
  try { selectModel((await post('samples', { name: b.dataset.sample })).id); await poll(); }
  catch (e) { notice(e.message, 'bad'); }
});

function selectModel(id) {
  if (id !== modelId) {
    setArranging(false, false);
    base = [[1, 0, 0], [0, 1, 0], [0, 0, 1]]; guessed = null;
    $('pitch').value = $('yaw').value = $('pitchSlide').value = $('yawSlide').value = 0;
    nameTouched = false; modelVer = null; wheelMode = 'none'; wheels = null; focus = null; parts = []; sel = null; $('gap').value = 0;
    showFix(state.models.find(x => x.id === id)?.options || {});
  } else if (modelVer != null) { runId = null; preview(true); }
  if (id !== modelId) history.start(null);
  modelId = id; runId = groupId = null;
  render();
  loadModel();
}
let loading = null;
async function loadModel() {
  const m = state.models.find(x => x.id === modelId);
  if (!m || m.status !== 'ready' || m.version === modelVer || loading === m.id + m.version) return;
  loading = m.id + m.version;
  try {
    const buf = await (await api(`models/${m.id}/mesh`)).arrayBuffer();
    if (m.id !== modelId) return;
    const first = modelVer == null, kept = first && recall(m.id);
    V.setModel(buf, m.report?.sealed !== false);
    modelVer = m.version;
    if (first) {
      scale = m.report.unit;
      if (kept) {
        restore(kept);
        sel = parts.find(p => p.on)?.id ?? null;
        if (wheelMode !== 'none' && !wheels) fitWheels();       // saved before wheels had real sizes
      } else {
        guessed = V.guessPosition();
        base = guessed.rot;
        const [l, w, h] = V.measure(rotation(false)).size;       // wide and flat: probably a plane
        kind = w > 0.6 * l && h < 0.45 * w ? 'plane' : 'car';
      }
      $('unit').value = [...$('unit').options].find(o => +o.value === scale)?.value || 'custom';
    }
    syncPanel(); syncSize(); suggestName(); preview(true); drawPartList(); render();
    loadParts();
    if (first) history.start(moment());
    if (first && !kept) setArranging(true);          // a new model: check it before anything else
  } catch (e) { notice(e.message, 'bad'); } finally { loading = null; }
}
$('fxGo').onclick = async () => {
  // "Down" on screen, translated back to the file's own axes
  const up = base[2], axis = [0, 1, 2].reduce((a, k) => Math.abs(up[k]) > Math.abs(up[a]) ? k : a, 0);
  try {
    await post(`models/${modelId}/repair`, {
      wrap: $('fxWrap').checked, fill: $('fxFill').checked, floor: $('fxFloor').checked ? [axis, Math.sign(up[axis])] : null,
      strong: $('fxWrap').checked && $('fxStrong').checked, detail: $('fxDetail').checked });
    runId = null;
    await poll();
  } catch (e) { notice(e.message, 'bad'); }
};

// ---------------------------------------------------------------- runs
/** Check the settings and collect what a test needs, or say what's wrong and return nothing. */
function testParams() {
  $('runError').textContent = '';
  setArranging(false);
  const sp = speedMs();
  if (!(sp > 0)) return void ($('runError').textContent = 'Enter a wind speed above zero.');
  if (sp > 100) return void ($('runError').textContent =
    'That\'s over 224 mph. Above that, air starts to compress and these results would be wrong.');
  if (!(n('rho') >= 0.05 && n('rho') <= 10)) return void ($('runError').textContent = 'Air density has to be between 0.05 and 10 kg/m³. Normal air is 1.225.');
  if (shown || live) { runId = null; preview(false); }       // something else is on screen, so the parts and the box aren't
  const on = parts.filter(ready);
  return {
      model: modelId, name: $('name').value.trim(), parts: sendParts(on), rotation: rotation(), scale, speed: sp, density: n('rho'), kind, quality,
      ground: grounded(), moving_ground: $('moving').checked, clearance: grounded() ? n('gap') / 1000 : 0,
      wheels: wheelMode === 'none' ? null : V.wheelList(), wheels_own: wheelMode === 'own', focus: focus && !on.length ? V.focusCorners() : null,
      pitch: n('pitch'), yaw: n('yaw'), wing_area: kind === 'plane' && n('wing') > 0 ? n('wing') : null };
}
const sendParts = list => V.placeParts(list.map(p => spec(p))).map(({ id, rotation, scale, at, flip }) => ({ model: id, rotation, scale, at, flip }));
$('trGo').onclick = async () => {
  const p = chosen(), list = spots(), params = testParams();
  if (!params) return void $('runError').scrollIntoView({ block: 'nearest' });
  // Every test gets the same box, big enough for all the spots, so only the part differs
  const rest = parts.filter(q => ready(q) && q !== p), b = V.partBox(V.placeParts([...list, ...rest].map(q => spec(q)))), pad = 0.03 * Math.max(...b.max.map((x, k) => x - b.min[k]));
  const box = { min: b.min.map(x => x - pad), max: b.max.map(x => x + pad) };
  const name = partModel(p.id).name, group = { id: Math.random().toString(36).slice(2, 12).padEnd(10, '0'), name: `${name} on ${state.models.find(m => m.id === modelId).name}`, part: p.id };
  $('trGo').disabled = true;
  try {
    for (const q of [null, ...list]) {
      const spot = q && { x: q.x, y: q.y, z: q.z, angle: q.angle, height: heightOf(q) };
      await post('runs', { ...params, focus: box, parts: sendParts(q ? [q, ...rest] : rest), name: q ? `${name}, ${spotName(spot)}` : `Without ${name}`, group: { ...group, spot } });
    }
  } catch (e) { partNote(e.message); }
  groupId = group.id; runId = null;
  await poll();
  $('trGo').disabled = false;
};
$('run').onclick = async () => {
  const params = testParams();
  if (!params) return;
  $('run').disabled = true;
  try {
    const r = await post('runs', params);
    groupId = null; runId = r.id; nameTouched = false; suggestName();
    await poll();
  } catch (e) { $('runError').textContent = e.message; } finally { $('run').disabled = false; }
};
$('cancel').onclick = () => { const r = active(); if (r) post(`runs/${r.id}/cancel`).then(poll); };
$('finish').onclick = () => { const r = active(); if (r) { post(`runs/${r.id}/finish`); $('finish').disabled = true; } };
const active = () => state.runs.find(r => r.status === 'running') || state.runs.find(r => r.status === 'queued');

async function selectRun(id, refit = true) {
  setArranging(false, false);
  runId = id;
  const r = state.runs.find(x => x.id === id);
  if (r?.status === 'done') {
    try {
      if (!cache.has(id)) {
        const b = await (await api(`runs/${id}/view`)).arrayBuffer();
        if (cache.size > 4) cache.delete(cache.keys().next().value);
        cache.set(id, V.unpack(b));
      }
      if (runId !== id) return;
      stopLive();
      shown = id; remind(id);
      if (viewMode === 'wing' && !r.params.ground) viewMode = 'drag';
      const ax = axles(r);
      legend(r);
      V.showResult(cache.get(id), viewMode, r.params.ground, refit, { say: p => wingNote(p, ax),
        axles: ax?.map(a => ({ ...a, text: `${fmt(Math.abs(a.lift))} N ${a.lift > 0 ? 'lift' : 'down'}` })) });
    } catch (e) { notice(e.message, 'bad'); }
  }
  render();
}
$('modes').onclick = e => {
  if (!e.target.dataset.v) return;
  const flat = v => v === 'side' || v === 'top' || v === 'wing', turn = flat(viewMode) || flat(e.target.dataset.v);
  viewMode = e.target.dataset.v;
  if (shown) selectRun(shown, turn);       // slices need their own angle, the rest keep yours
};
/** Remember which result the back button leads to. */
function remind(id) { last = id; localStorage.setItem('last-result', id); }
/** From a result back to the setup, or from the setup back to the last result. */
function backButton() {
  const r = state.runs.find(x => x.id === last && x.status === 'done');
  $('back').hidden = arranging || (shown ? !modelId || modelVer == null : !r);
  $('back').textContent = shown ? '← Setup' : '← Last result';
  $('back').title = shown ? '' : r?.name || '';
  if (wheels) wheelHint();
}
$('back').onclick = () => {
  if (!shown) return void selectRun(last);
  runId = null; preview(true); render();
};
$('fit').onclick = () => V.fit(shown ? viewMode : undefined);
/** How much the air lifts each axle, from the total lift and how it tips the car. Null without wheels. */
function axles(r) {
  const xs = (r.params.ground && r.params.wheels || []).map(w => w.c[0]);
  if (xs.length < 2) return null;
  const a = Math.min(...xs), b = Math.max(...xs), { lift_n: F, pitch_moment_nm: M } = r.result;
  if (b - a < 0.1 || M == null) return null;
  const rear = (-M - a * F) / (b - a);
  return [{ name: 'Front wheels', x: a, lift: F - rear }, { name: 'Rear wheels', x: b, lift: rear }];
}
/** What the air is like where the wing is. */
function wingNote(p, ax) {
  const box = $('legNote'), mm = x => `${Math.round(x * 1000).toLocaleString('en-US')} mm`;
  if (!p) return void box.replaceChildren('This test was run before the app recorded the air for wings. Press Measure drag again to get the map.');
  const tilt = Math.round(p.angle), share = ax && Math.round((p.x - ax[0].x) / (ax[1].x - ax[0].x) * 100);
  box.replaceChildren(el('b', { textContent: `${Math.round(p.q * 100)}% strength, ${mm(p.z)} above the road.` }),
    ` The air here ${tilt ? `${tilt < 0 ? 'comes down' : 'rises'} at ${Math.abs(tilt)}°` : 'is level'}.`
    + (share == null ? '' : share > 100 ? ` Every 100 N made here puts ${share} N on the rear wheels and takes ${share - 100} N off the front.`
      : share < 0 ? ` Every 100 N made here puts ${100 - share} N on the front wheels and takes ${-share} N off the rear.`
        : ` Every 100 N made here puts ${share} N on the rear wheels and ${100 - share} N on the front.`)
    + ' Drag the wing to try other spots. Above the line, a wing gets at least 95% of its full strength.');
}
function legend(r) {
  $('modes').hidden = $('legend').hidden = false;
  press('modes', viewMode);
  $('calmRow').hidden = viewMode !== 'lines'; $('countRow').hidden = $('swayRow').hidden = $('detailRow').hidden = true;
  V.drawLegend($('legBar'));
  const plane = r.params.kind === 'plane';
  document.querySelector('#modes [data-v=down]').textContent = r.params.ground ? 'Downforce' : 'Lift';
  document.querySelector('#modes [data-v=wing]').hidden = !r.params.ground;
  const [title, lo, mid, hi, note] = {
    drag: ['Where the drag comes from', 'Cuts drag', 'None', 'Adds drag', 'Blue spots are sucked forward, which cancels some of the drag. The haze behind is slowed air.'],
    down: [plane ? 'Where the lift comes from' : 'Where the air presses down or lifts', 'Presses down', 'None', 'Lifts', ''],
    pressure: ['Air pressure on the surface', 'Suction', 'Neutral', 'Push', ''],
    lines: ['Air speed, compared with the wind', 'Faster', 'Same', 'Slower', ''],
    wing: ['How well a wing would work', 'Stronger', 'Full strength', 'None', ' '],
  }[viewMode] || ['Air speed, compared with the wind', 'Faster', 'Same', 'Still', ''];
  $('legNote').hidden = !note; $('legNote').textContent = note;
  $('legTitle').textContent = title; $('legLo').textContent = lo; $('legMid').textContent = mid; $('legHi').textContent = hi;
}
V.onTheme(() => { if (shown) selectRun(shown, false); else preview(false); });

// ---------------------------------------------------------------- live wind
let live = null, starting = false, liveTimer;
function liveButtons() {
  const on = !!live;
  $('play').hidden = !modelId || modelVer == null;
  $('play').disabled = starting;
  $('play').textContent = starting ? 'Starting…' : !on ? '▶ Play wind' : live.running ? '❚❚ Pause' : '▶ Play';
  $('replay').hidden = $('leave').hidden = $('readout').hidden = !on;
  backButton();
}
function stopLive() {
  clearInterval(liveTimer);
  if (!live) return;
  live.destroy(); live = null;
  V.setLive(null);
  $('live3d').hidden = $('legend').hidden = true;
  // A canvas keeps its old GPU context, so swap in a fresh one
  const c = $('live3d').cloneNode(); $('live3d').replaceWith(c);
  liveButtons();
}
// What the wind doesn't have to be started again for
const APART = { parts: 0, focus: 0, speed: 0, speedUnit: 0, lenUnit: 0, wing: 0 };
async function startLive() {
  if (starting) return;
  let began, trouble;
  if (!supported()) return notice('Play needs an up-to-date Edge or Chrome with graphics acceleration on.', 'bad');
  setArranging(false);
  runId = null;
  preview(!!shown);
  starting = true; liveButtons();
  await new Promise(r => setTimeout(r, 30));           // let the button repaint first
  try {
    $('live3d').hidden = false;
    inAir = airKey(); began = JSON.stringify({ ...setupNow(), ...APART });
    const most = kind === 'plane' ? 7e6 : 6e6;           // wings are thin, so they need smaller cells
    const want = $('detail').value, known = +localStorage.getItem('cardSpeed');
    const make = budget => Live.create($('live3d'), liveModel(), {
      count: +$('count').value,
      budget,
      grip: kind !== 'plane', speed: speedMs(), nu: 1.48e-5 * 1.225 / Math.max(0.05, n('rho')),
      onLost: () => { stopLive(); notice('The graphics card stopped the live wind. Press Play to try again.', 'bad'); } });
    let sim = await make(want === 'low' ? 7e5 : want === 'high' ? most : known ? cellsFor(known, most) : 1e6);
    if (want === 'auto' && !known) {           // the first time: see how fast this computer is
      const speed = await sim.trial();
      localStorage.setItem('cardSpeed', Math.round(speed));
      sim.destroy(); sim = await make(cellsFor(speed, most));
      if (speed < 6e8 && !localStorage.getItem('count')) { $('count').value = 15000; showCount(); sim.setCount(15000); }
    }
    live = sim;
    if ((+localStorage.getItem('cardSpeed') || 1e9) < 6e8) live.sharp = 1;            // fewer pixels on a slow card
    live.running = true; live.sway = $('sway').value / 100;
    V.setLive(live, speedMs);
    live.showParts(V.setParts(partsOn().map(p => spec(p))));
    $('modes').hidden = true; $('legend').hidden = $('calmRow').hidden = $('countRow').hidden = $('swayRow').hidden = $('detailRow').hidden = false; $('legNote').hidden = true;
    $('legTitle').textContent = 'Energy the air has lost to drag';
    $('legLo').textContent = 'None'; $('legMid').textContent = 'Half'; $('legHi').textContent = 'All';
    const g = $('legBar').getContext('2d'), k = g.createLinearGradient(0, 0, $('legBar').width, 0);
    k.addColorStop(0, '#338ced'); k.addColorStop(0.5, matchMedia('(prefers-color-scheme: dark)').matches ? '#f2b84d' : '#cc850d'); k.addColorStop(1, '#ed4540');
    g.fillStyle = k; g.fillRect(0, 0, $('legBar').width, 10);
    liveTimer = setInterval(readout, 300);
  } catch (e) {
    $('live3d').hidden = true;
    trouble = e.message;
  }
  starting = false; liveButtons(); render();
  if (trouble) notice(trouble, 'bad');           // after render, which has a notice of its own
  if (!live) return;
  // Changed while it was getting ready?
  if (JSON.stringify({ ...setupNow(), ...APART }) !== began) { stopLive(); startLive(); } else refreshParts();
}
let wingSays = [];           // which way each wing is being pushed right now
function readout() {
  if (!live) return;
  const sim = live;
  sim.wings().then(list => { if (sim === live) wingSays = list.map(w => ({ id: sim.scene.ids?.[w.part], lift: w.lift })); });
  const v = speedMs(), slow = live.slowdown(v), dl = $('roStats');
  dl.replaceChildren();
  const row = (a, b) => dl.append(el('dt', { textContent: a }), el('dd', { textContent: b }));
  row('Wind', `${fmt(n('speed'))} ${$('speedUnit').selectedOptions[0].text}`);
  if (slow) row('Slow motion', slow > 1.5 ? `${fmt(slow, 2)}× slower` : 'real time');
  for (const id of new Set(wingSays.map(w => w.id))) {
    const m = partModel(id), lift = Math.max(...wingSays.filter(w => w.id === id).map(w => w.lift)), low = Math.min(...wingSays.filter(w => w.id === id).map(w => w.lift));
    if (m && live.formed) row(m.name, low < -0.08 ? 'pushes down ↓' : lift > 0.08 ? 'lifts up ↑' : 'hardly pushes');
  }
  $('roMsg').textContent = live.formed ? 'Live view is for seeing the flow. For numbers, press Measure drag.' : live.since ? 'The air is settling around the change.' : 'The flow is still forming.';
}
$('play').onclick = () => { if (!live) startLive(); else { live.running = !live.running; liveButtons(); } };
$('replay').onclick = () => { stopLive(); startLive(); };
$('leave').onclick = () => { stopLive(); preview(false); };

// ---------------------------------------------------------------- numbers
// Coefficients for planes use wing area, everything else the frontal area.
function figures(r) {
  const q = r.result, p = r.params, plane = p.kind === 'plane';
  const ref = plane ? (p.wing_area || q.top_area) : q.frontal_area;
  const k = q.frontal_area / ref;
  return { ref, plane, cd: q.cd * k, cl: q.cl * k, wob: q.cd_wobble / Math.max(1e-9, Math.abs(q.cd)),
    drag: q.drag_n, area: q.cd * q.frontal_area, lift: q.lift_n };
}
const rho = r => r.params.density || 1.225;
const mph = r => `${fmt(r.params.speed / 0.44704)} mph (${fmt(r.params.speed)} m/s)`;

const spotName = s => `${Math.round(s.height * 1000).toLocaleString('en-US')} mm up${s.angle ? `, ${+s.angle.toFixed(1)}°` : ''}`;
/** The tests of one part in several spots, best first. */
function ranking(id) {
  const box = $('one'), rs = state.runs.filter(r => r.group?.id === id).sort((a, b) => a.created - b.created), g = rs[0].group;
  const bare = rs.find(r => !r.group.spot), car = bare?.params.ground, busy = rs.filter(r => /queued|running/.test(r.status));
  const nums = r => {
    const ax = axles(r), q = r.result, A = q.drag_n / q.cd;
    return { drag: q.drag_n, lift: q.lift_n, front: ax?.[0].lift ?? 0, rear: ax?.[1].lift ?? 0, dragOff: q.cd_wobble * A, liftOff: (q.cl_wobble || 0) * A };
  };
  box.replaceChildren(el('h2', { textContent: g.name }));
  const tried = rs.filter(r => r.group.spot), done = bare?.status === 'done' ? tried.filter(r => r.status === 'done') : [];
  if (busy.length) {
    const stop = el('button', { className: 'link', textContent: 'Stop them all' });
    // The waiting ones first, so the next doesn't start
    stop.onclick = async () => { for (const r of [...busy].reverse()) await post(`runs/${r.id}/cancel`); poll(); };
    box.append(el('p', { className: 'hint' }, `${rs.length - busy.length} of ${rs.length} tests finished. `, stop));
  }
  if (!done.length) {
    if (!busy.length) box.append(el('p', { className: 'error', textContent: bare?.status === 'done' ? 'None of the spots finished.' : 'The test without the part didn\'t finish, so there\'s nothing to compare with.' }));
    else box.append(el('p', { className: 'hint', textContent: 'The ranking starts once the model without the part and the first spot are done.' }));
  } else {
    const all = done.map(r => ({ r, ...P.change(nums(r), nums(bare)) })), goals = Object.entries(P.GOALS).filter(([k]) => car ? k === 'down' || k === 'save' || k === 'worth' || axles(bare) : k === 'down' || k === 'save');
    if (!goals.some(([k]) => k === goal)) goal = 'down';
    const pick = el('select', { ariaLabel: 'Rank by' }, ...goals.map(([k, v]) => new Option(v[0], k, false, k === goal)));
    pick.onchange = () => { goal = pick.value; ranking(id); };
    const list = P.rank(all, goal), best = list[0], sign = x => `${x < 0 ? '−' : '+'}${fmt(Math.abs(x))}`;
    const mid = goal === 'rear' || goal === 'front' ? goal : 'down', cells = s => [`${sign(s[mid])}`, `${sign(s.drag)}`];
    const say = `${best.down < 0 ? 'takes off' : 'adds'} ${fmt(Math.abs(best.down))} N of downforce and ${best.drag < 0 ? 'cuts ' : best.down < 0 ? 'adds ' : ''}${fmt(Math.abs(best.drag))} N of drag`;
    const where = r => { const s = r.group.spot, xs = new Set(tried.map(q => q.group.spot.x.toFixed(4))); return { a: spotName(s), b: xs.size > 1 ? along(s, tried) : '' }; };
    box.append(el('label', { className: 'field' }, 'Rank by', pick),
      el('p', {}, el('b', { textContent: `${list.length > 1 ? 'Best' : 'At'}${busy.length && list.length > 1 ? ' so far' : ''}${list.length > 1 ? ':' : ''} ${spotName(best.r.group.spot)}.` }), ` It ${say}.`));
    const table = el('table', { className: 'spots' }, el('tr', {}, el('th', { textContent: 'Spot' }), el('th', { textContent: { rear: 'Down on rear, N', front: 'Down on front, N' }[mid] || 'Downforce, N' }), el('th', { textContent: 'Drag, N' })));
    for (const [i, s] of list.entries()) {
      const { a, b } = where(s.r), open = el('button', { textContent: a, title: 'Open this test' });
      open.onclick = () => selectRun(s.r.id);
      const note = [b, s.tie ? 'too close to call' : ''].filter(Boolean).join(', '), [d, w] = cells(s);
      table.append(el('tr', { className: i ? '' : 'top' }, el('td', {}, open, note ? el('small', { textContent: note }) : ''), el('td', { textContent: d }), el('td', { textContent: w })));
    }
    box.append(table);
    const use = el('button', { className: 'wide', textContent: list.length > 1 ? 'Use the best spot' : 'Use this spot', disabled: bare.model !== modelId || !partModel(g.part) });
    use.onclick = () => {
      const { x, y, z, angle } = best.r.group.spot, p = parts.find(q => q.id === g.part);
      if (!p?.rot) return;
      Object.assign(p, { x, y, z, angle, on: true }); sel = p.id;
      for (const k of 'ZXA') $('tr' + k).value = '1';
      loadParts(); showSetup(); drawPartList(); remember();
    };
    box.append(use, el('p', { className: 'hint', style: 'margin-top:8px', textContent: 'Everything is compared with the same test without the part. A height is to the middle of the part.' }));
  }
  const bad = rs.filter(r => /failed|cancelled/.test(r.status));
  if (bad.length) box.append(el('p', { className: 'hint', textContent: `${bad.length} didn't finish${bad.find(r => r.error) ? `: ${bad.find(r => r.error).error}` : '.'}` }));
  if (bare?.status === 'done') { const open = el('button', { className: 'link', textContent: 'Open the test without the part' }); open.onclick = () => selectRun(bare.id); box.append(open); }
}
/** Where a spot is along the car, next to the others that were tried. */
function along(s, tried) {
  const xs = tried.map(q => q.group.spot.x), mid = (Math.min(...xs) + Math.max(...xs)) / 2, d = Math.round((s.x - mid) * 1000);
  return Math.abs(d) < 1 ? 'middle' : `${Math.abs(d)} mm ${d < 0 ? 'forward' : 'back'}`;
}

function results(r) {
  const box = $('one');
  if (!r && groupId) return void ranking(groupId);
  box.replaceChildren();
  if (r?.group) {
    const up = el('button', { className: 'link', textContent: '← All spots' });
    up.onclick = () => { groupId = r.group.id; showSetup(); };
    box.append(up);
  }
  if (!r) return void box.append(el('h2', { textContent: 'Results' }),
    el('p', { className: 'hint', textContent: 'Press Measure drag and the results show up here.' }));
  const nm = el('input', { value: r.name, maxLength: 80, ariaLabel: 'Test name' });
  nm.onchange = () => post(`runs/${r.id}/rename`, { name: nm.value }).then(poll);
  box.append(el('h2', {}, nm));
  if (r.status !== 'done') {
    const t = { running: 'Testing now…', queued: 'Waiting for the test before it to finish.', cancelled: 'Stopped before it finished.' };
    box.append(el('p', { className: r.status === 'failed' ? 'error' : 'hint', textContent: t[r.status] || r.error || 'This test failed.' }));
    if (r.detail) box.append(el('details', {}, el('summary', { textContent: 'Technical details' }),
      el('pre', { textContent: r.detail, style: 'white-space:pre-wrap;overflow-wrap:anywhere;font-size:11px' })));
    return;
  }
  const q = r.result, f = figures(r);
  box.append(el('div', { className: 'hero', textContent: `${fmt(q.drag_n)} N` }),
    el('p', { textContent: `of drag (${fmt(q.drag_n / 4.44822)} lbf) at ${mph(r)}${rho(r) === 1.225 ? '' : `, air density ${fmt(rho(r))} kg/m³`}` }));
  const dl = el('dl');
  const row = (a, b) => dl.append(el('dt', { textContent: a }), el('dd', { textContent: b }));
  row('Drag coefficient (Cd)', fmt(f.cd));
  if (f.plane) {
    row('Lift', `${fmt(q.lift_n)} N`);
    row('Lift coefficient (Cl)', fmt(f.cl));
    row('Lift ÷ drag', fmt(q.lift_n / q.drag_n));
    row(r.params.wing_area ? 'Wing area' : 'Area seen from above', `${fmt(f.ref)} m²`);
  } else {
    row(q.lift_n < 0 ? 'Downforce' : 'Lift', `${fmt(Math.abs(q.lift_n))} N`);
    for (const a of axles(r) || []) row(`On the ${a.name.toLowerCase()}`, `${fmt(Math.abs(a.lift))} N ${a.lift > 0 ? 'lift' : 'down'}`);
    row('Frontal area', `${fmt(q.frontal_area)} m²`);
  }
  row('Drag area (Cd × area)', `${fmt(f.area)} m²`);
  const give = x => x > 0.05 ? ` ±${fmt(x, 2)}` : '';
  if (q.part_drag_n != null) {
    const own = r.params.parts.length > 1 ? 'parts' : 'part';
    row(`Drag of the ${own}`, `${fmt(Math.abs(q.part_drag_n))} N${q.part_drag_n < 0 ? ' forward' : ''}${give(q.part_drag_wobble)}`);
    row(`${q.part_lift_n < 0 ? 'Downforce' : 'Lift'} of the ${own}`, `${fmt(Math.abs(q.part_lift_n))} N${give(q.part_lift_wobble)}`);
  } else if (q.spot_drag_n != null) {
    row('Drag inside the focus box', `${fmt(Math.abs(q.spot_drag_n))} N${q.spot_drag_n < 0 ? ' forward' : ''}${give(q.spot_drag_wobble)}`);
    row(`${q.spot_lift_n < 0 ? 'Downforce' : 'Lift'} inside the focus box`, `${fmt(Math.abs(q.spot_lift_n))} N${give(q.spot_lift_wobble)}`);
  }
  if (Math.abs(q.side_n) > 0.03 * Math.abs(q.drag_n)) row('Side force', `${fmt(q.side_n)} N`);
  row('From shape', `${Math.round(q.drag_pressure_n / q.drag_n * 100)}%`);
  row('From skin friction', `${Math.round(q.drag_friction_n / q.drag_n * 100)}%`);
  row('Power to push through', `${fmt(q.power_w / 745.7)} hp`);
  box.append(dl);
  const warn = [];
  if (!q.steady) warn.push(`The airflow never fully settled. Drag was still moving by about ±${(f.wob * 100).toFixed(1)}%, so treat small differences with care.`);
  if (q.reynolds < 1e5) warn.push('This is small or slow enough that real air may flow more smoothly than the test assumes. Expect less accurate numbers.');
  if (r.params.focus || r.params.parts?.length) warn.push('This was a focused test. Trust the difference between two tests with the same box more than the total, because the rest of the model was done roughly.');
  else if (r.params.quality === 'draft') warn.push('Draft quality is only a first look, and can be off by a fifth.');
  else if (r.params.quality === 'quick') warn.push('Quick quality is only a rough answer.');
  if (f.plane && !r.params.wing_area) warn.push('Cd and Cl use the whole area seen from above. Enter the wing area to match published figures.');
  if (warn.length) box.append(el('div', { className: 'warnbox' }, ...warn.map((w, i) =>
    el('p', { textContent: w, style: i === warn.length - 1 ? 'margin:0' : '' }))));
  box.append(el('details', {}, el('summary', { textContent: 'Test details' }), el('p', { className: 'hint', style: 'margin-top:6px',
    textContent: `${r.params.quality[0].toUpperCase() + r.params.quality.slice(1)} quality, ${q.cells.toLocaleString('en-US')} air cells, ` +
      `${q.steps} steps, ${Math.round(q.seconds)} seconds.${q.half ? ' Left and right match, so one half was tested and mirrored.' : ''} Air density ${fmt(rho(r), 4)} kg/m³. Reynolds number ${q.reynolds.toExponential(1)}.` })));
}

const METRICS = {
  drag: ['Drag', 'N', f => f.drag], cd: ['Drag coefficient', '', f => f.cd],
  area: ['Drag area', 'm²', f => f.area], lift: ['Lift', 'N', f => f.lift],
};
function compare() {
  const rs = state.runs.filter(r => picked.has(r.id) && r.status === 'done').sort((a, b) => a.created - b.created);
  $('compare').hidden = rs.length < 2;
  if (rs.length < 2) return;
  const box = $('cmp');
  box.replaceChildren();
  const sel = el('select', { ariaLabel: 'Compare by' });
  for (const [k, m] of Object.entries(METRICS)) sel.append(el('option', { value: k, textContent: m[0], selected: k === metric }));
  sel.onchange = () => { metric = sel.value; compare(); };
  box.append(sel);
  const [, unit, get] = METRICS[metric];
  const figs = rs.map(figures), vals = figs.map(get), max = Math.max(...vals.map(Math.abs)) || 1;
  rs.forEach((r, i) => {
    const d = (vals[i] - vals[0]) / Math.abs(vals[0]);
    const noise = Math.max(0.01, 2 * Math.hypot(figs[i].wob, figs[0].wob));
    const note = i === 0 ? 'Compared against this one' : metric !== 'lift' && Math.abs(d) < noise
      ? `${pct(d)}, too close to call` : pct(d);
    box.append(el('div', { className: 'crow', title: `${r.name}: ${fmt(vals[i], 4)} ${unit}` },
      el('div', {}, el('span', { textContent: r.name }), el('b', { textContent: `${fmt(vals[i])} ${unit}` })),
      el('div', { className: 'track' }, el('i', { style: `width:${Math.abs(vals[i]) / max * 100}%` })),
      el('small', { textContent: note })));
  });
  const w = [];
  if (metric === 'drag' && new Set(rs.map(r => r.params.speed.toFixed(2))).size > 1) w.push('These ran at different speeds. Compare drag area instead.');
  if (/drag|lift/.test(metric) && new Set(rs.map(rho)).size > 1) w.push('These ran in air of different density, which changes the forces. Compare drag area to judge the shapes alone.');
  if (new Set(rs.map(r => r.params.quality)).size > 1) w.push('These ran at different quality settings, which shifts the numbers. Rerun them at the same one.');
  if (new Set(rs.map(r => r.params.focus || r.params.parts?.length ? 'box' : '')).size > 1) w.push('Only some of these used a focus box, which shifts the numbers. Rerun them the same way.');
  if (new Set(rs.map(r => r.params.ground)).size > 1) w.push('Some of these ran on a road and some in open air.');
  if (w.length) box.append(el('div', { className: 'warnbox', textContent: w.join(' ') }));
}

function liveChart(h) {
  const svg = $('live');
  svg.toggleAttribute('hidden', !(h?.length > 15));
  if (!(h?.length > 15)) return;
  const y = h.slice(10), s = [...y].sort((a, b) => a - b), at = p => s[Math.floor(p * (s.length - 1))];
  let lo = at(0.03), hi = at(0.97);
  const pad = Math.max((hi - lo) * 0.2, Math.abs(hi) * 0.02, 1e-4);
  lo -= pad; hi += pad;
  const X = i => 2 + i / (y.length - 1) * 262, Y = v => 84 - (Math.max(lo, Math.min(hi, v)) - lo) / (hi - lo) * 62;
  const last = y[y.length - 1];
  svg.innerHTML = `<text x="2" y="11">Drag coefficient so far (frontal area)</text>
    <line x1="2" x2="264" y1="86" y2="86" stroke="var(--line)"/>
    <polyline fill="none" stroke="var(--series)" stroke-width="2" stroke-linejoin="round" points="${y.map((v, i) => X(i).toFixed(1) + ',' + Y(v).toFixed(1)).join(' ')}"/>
    <circle cx="${X(y.length - 1)}" cy="${Y(last)}" r="4" fill="var(--series)" stroke="var(--panel)" stroke-width="2"/>
    <text x="272" y="${Y(last) + 4}">${last.toFixed(3)}</text>`;
}

// ---------------------------------------------------------------- drawing
function item(label, small, on, click, del) {
  const x = el('button', { className: 'x', textContent: '✕', title: 'Delete', ariaLabel: 'Delete ' + label });
  x.onclick = del;
  const b = el('button', { className: 'name', textContent: label, title: label });
  b.onclick = click;
  return el('li', { className: on ? 'on' : '' }, b, el('small', { textContent: small }), x);
}
async function remove(path, label) {

  if (!confirm(`Delete "${label}"? This can't be undone.`)) return;
  try { await api(path, { method: 'DELETE' }); localStorage.removeItem('setup-' + path.split('/')[1]); await poll(); } catch (e) { alert(e.message); }
}
let lastDraw = '';
function render() {
  const m = state.models.find(x => x.id === modelId);
  $('after').hidden = $('repair').hidden = !(m && (m.status === 'ready' || m.version));
  document.querySelector('.samples').hidden = state.models.some(x => x.role !== 'part');
  $('empty').hidden = !!(m || shown);
  if (m) {
    if (m.status === 'failed') notice(m.error, 'bad');
    else if (m.status === 'working') notice('');
    else if (m.report?.wrapped) notice('Rebuilt as one sealed shape. Check that it still looks right.', 'warn');
    else if (m.report?.sealed === false) notice(m.report.filled
      ? 'Openings filled. Some gaps between panels are left, which is fine: tiny ones close by themselves in the wind.'
      : 'This model has openings, so air can get inside it. Tiny gaps don\'t matter. For a missing underside, look under Fix this model.');
    else notice('');
  }
  $('run').disabled = !m || m.status !== 'ready';
  liveButtons();

  const act = active(), w = m?.status === 'working';
  $('busy').hidden = !act && !w;
  if (w && !act) {
    $('busyText').textContent = `Preparing ${m.name}: ${m.stage?.toLowerCase() || 'waiting'}`;
    $('busyBar').style.width = (m.progress || 0) * 100 + '%';
    $('cancel').hidden = $('finish').hidden = true;
    liveChart(null);
  } else if (act) {
    const more = state.runs.filter(r => r.status === 'queued').length - (act.status === 'queued' ? 1 : 0);
    $('busyText').textContent = `${act.stage || 'Waiting'}: ${act.name}` + (more > 0 ? ` (${more} more waiting)` : '');
    $('busyBar').style.width = (act.progress || 0) * 100 + '%';
    $('cancel').hidden = false;
    $('finish').hidden = !(act.history?.length > 60);
    if (!act.history?.length) $('finish').disabled = false;
    liveChart(act.history);
  }

  // Rebuilding lists every poll would steal focus, so only do it on change
  const key = JSON.stringify([state.models.map(x => [x.id, x.name, x.status]), state.runs.map(r => [r.id, r.name, r.status]), modelId, runId, groupId, [...picked]]);
  if (key === lastDraw) return;
  lastDraw = key;
  $('models').replaceChildren(...state.models.filter(x => x.role !== 'part').sort((a, b) => b.created - a.created).map(x =>
    item(x.name, x.status === 'ready' ? '' : x.status === 'failed' ? 'failed' : 'preparing', x.id === modelId,
      () => selectModel(x.id), () => remove('models/' + x.id, x.name))));
  drawPartList();
  const done = [...state.runs].sort((a, b) => b.created - a.created), sets = new Set();
  $('testsHint').textContent = done.length ? 'Tick two or more to compare them.' : 'No tests yet.';
  $('runs').replaceChildren(...done.flatMap(r => {
    if (r.group) {            // one line for the whole set
      const id = r.group.id, all = done.filter(q => q.group?.id === id), left = all.filter(q => /queued|running/.test(q.status)).length;
      if (sets.has(id)) return [];
      sets.add(id);
      return [item(r.group.name, left ? `${all.length - left} of ${all.length}` : `${all.length - 1} spot${all.length > 2 ? 's' : ''}`, groupId === id || all.some(q => q.id === runId), () => { groupId = id; showSetup(); }, async () => {
        if (left) return alert('Stop these tests before deleting them.');
        if (!confirm(`Delete all ${all.length} tests of "${r.group.name}"? This can't be undone.`)) return;
        try { for (const q of all) await api('runs/' + q.id, { method: 'DELETE' }); } catch (e) { alert(e.message); }
        if (groupId === id) groupId = null;
        poll();
      })];
    }
    const li = item(r.name, r.status === 'done' ? `${fmt(r.result.drag_n)} N` : r.status, r.id === runId,
      () => selectRun(r.id), () => remove('runs/' + r.id, r.name));
    const c = el('input', { type: 'checkbox', checked: picked.has(r.id), disabled: r.status !== 'done', ariaLabel: 'Compare ' + r.name });
    c.onchange = () => { c.checked ? picked.add(r.id) : picked.delete(r.id); compare(); };
    li.prepend(c);
    return li;
  }));
  results(state.runs.find(r => r.id === runId));
  compare();
}

let was = {}, timer, version;
async function poll() {
  clearTimeout(timer);
  try {
    state = await (await api('state')).json();
    if (version && state.build !== version && !live) return void location.reload();
    version ??= state.build;
    if (modelId && !state.models.some(m => m.id === modelId)) { modelId = modelVer = null; }
    if (runId && !state.runs.some(r => r.id === runId)) { runId = shown = null; preview(true); }
    for (const id of [...picked]) if (!state.runs.some(r => r.id === id)) picked.delete(id);
    if (groupId && !state.runs.some(r => r.group?.id === groupId)) groupId = null;
    if (parts.some(p => !partModel(p.id))) { parts = parts.filter(p => partModel(p.id)); if (!shown) refreshParts(); }
    render();
    loadModel(); loadParts();
    for (const r of state.runs) {
      if (r.status === 'done' && was[r.id] && was[r.id] !== 'done' && (runId === r.id || !runId && !r.group && !groupId)) {
        // Don't pull the view away from something being done in it: the back button leads there
        if (live || starting || arranging || V.dragging()) { remind(r.id); backButton(); } else selectRun(r.id);
      }
      was[r.id] = r.status;
    }
  } catch { notice('The app has stopped. Start it again with "Air Drag".', 'bad'); }
  timer = setTimeout(poll, active() || state.models.some(m => m.status === 'working') ? 700 : 3000);
}
syncPanel();
poll().then(() => {
  const last = [...state.models].filter(m => m.status === 'ready' && m.role !== 'part').sort((a, b) => b.created - a.created)[0];
  if (last && !modelId) selectModel(last.id);
});
