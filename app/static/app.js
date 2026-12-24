import * as V from '/viewer.js';
import { Live, supported } from '/live.js';
import { RIMS, tyresFor, tyreTall, pickTyre } from '/wheels.js';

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
let kind = 'car', quality = 'quick', scale = 0.001, base = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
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
const KIND = {
  car: 'Sits on a road.',
  plane: 'Flies in open air. Drag and lift are rated against wing area.',
  other: 'Hangs in open air with nothing around it.',
};
const QUAL = {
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
  $('focus').checked = !!focus; $('focusNote').hidden = !focus;
  $('qualityNote').textContent = QUAL[quality];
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
  V.showModel({ rot: rotation(!arranging), scale, onGround: grounded(), gap: n('gap') / 1000, wheel: arranging ? null : wheelSpec() }, refit);
  V.onWheels(arranging || !wheels ? null : moveWheels);
  if (focus && !arranging) V.showFocus(focus, moveFocus);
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
  if (g === 'kind') preview(true);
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
    remember();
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
  syncSize(); preview(false); remember();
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
$('count').value = localStorage.getItem('count') ?? 40000;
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
function remember() {
  if (!modelId || modelVer == null) return;
  const o = { kind, base, scale, wheelMode, wheels, focus, moving: $('moving').checked };
  for (const k of KEEP) o[k] = $(k).value;
  localStorage.setItem('setup-' + modelId, JSON.stringify(o));
}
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
  addFile(e.dataTransfer.files[0]);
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
    nameTouched = false; modelVer = null; wheelMode = 'none'; wheels = null; focus = null; $('gap').value = 0;
    showFix(state.models.find(x => x.id === id)?.options || {});
  } else if (modelVer != null) { runId = null; preview(true); }
  modelId = id; runId = null;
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
        ({ kind, base, scale, wheelMode = 'none', wheels = null, focus = null } = kept);
        for (const k of KEEP) if (kept[k] != null) $(k).value = kept[k];
        $('moving').checked = kept.moving ?? true;
        for (const k of ['pitch', 'yaw']) $(k + 'Slide').value = n(k);
        syncAir();
        if (wheelMode !== 'none' && !wheels) fitWheels();       // saved before wheels had real sizes
      } else {
        guessed = V.guessPosition();
        base = guessed.rot;
        const [l, w, h] = V.measure(rotation(false)).size;       // wide and flat: probably a plane
        kind = w > 0.6 * l && h < 0.45 * w ? 'plane' : 'car';
      }
      $('unit').value = [...$('unit').options].find(o => +o.value === scale)?.value || 'custom';
    }
    syncPanel(); syncSize(); suggestName(); preview(true); render();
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
$('run').onclick = async () => {
  $('runError').textContent = '';
  setArranging(false);
  const sp = speedMs();
  if (!(sp > 0)) return void ($('runError').textContent = 'Enter a wind speed above zero.');
  if (sp > 100) return void ($('runError').textContent =
    'That\'s over 224 mph. Above that, air starts to compress and these results would be wrong.');
  if (!(n('rho') >= 0.05 && n('rho') <= 10)) return void ($('runError').textContent = 'Air density has to be between 0.05 and 10 kg/m³. Normal air is 1.225.');
  if (focus && !V.focusCorners()) { runId = null; preview(false); }       // a result is on screen, so the box isn't
  const box = focus ? V.focusCorners() : null;
  $('run').disabled = true;
  try {
    const r = await post('runs', {
      model: modelId, name: $('name').value.trim(), rotation: rotation(), scale, speed: sp, density: n('rho'), kind, quality,
      ground: grounded(), moving_ground: $('moving').checked, clearance: grounded() ? n('gap') / 1000 : 0,
      wheels: wheelMode === 'none' ? null : V.wheelList(), wheels_own: wheelMode === 'own', focus: box,
      pitch: n('pitch'), yaw: n('yaw'), wing_area: kind === 'plane' && n('wing') > 0 ? n('wing') : null });
    runId = r.id; nameTouched = false; suggestName();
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
  $('calmRow').hidden = viewMode !== 'lines'; $('countRow').hidden = $('swayRow').hidden = true;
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
async function startLive() {
  if (starting) return;
  if (!supported()) return notice('Play needs an up-to-date Edge or Chrome with graphics acceleration on.', 'bad');
  setArranging(false);
  runId = null;
  preview(!!shown);
  starting = true; liveButtons();
  await new Promise(r => setTimeout(r, 30));           // let the button repaint first
  try {
    $('live3d').hidden = false;
    live = await Live.create($('live3d'), { ...V.liveScene(), still: grounded() && !$('moving').checked }, {
      count: +$('count').value,
      budget: kind === 'plane' ? 7e6 : 6e6,           // wings are thin, so they need smaller cells
      grip: kind !== 'plane', speed: speedMs(), nu: 1.48e-5 * 1.225 / Math.max(0.05, n('rho')),
      onLost: () => { stopLive(); notice('The graphics card stopped the live wind. Press Play to try again.', 'bad'); } });
    live.running = true; live.sway = $('sway').value / 100;
    V.setLive(live, speedMs);
    $('modes').hidden = true; $('legend').hidden = $('calmRow').hidden = $('countRow').hidden = $('swayRow').hidden = false; $('legNote').hidden = true;
    $('legTitle').textContent = 'Energy the air has lost to drag';
    $('legLo').textContent = 'None'; $('legMid').textContent = 'Half'; $('legHi').textContent = 'All';
    const g = $('legBar').getContext('2d'), k = g.createLinearGradient(0, 0, $('legBar').width, 0);
    k.addColorStop(0, '#338ced'); k.addColorStop(0.5, matchMedia('(prefers-color-scheme: dark)').matches ? '#f2b84d' : '#cc850d'); k.addColorStop(1, '#ed4540');
    g.fillStyle = k; g.fillRect(0, 0, $('legBar').width, 10);
    liveTimer = setInterval(readout, 300);
  } catch (e) {
    $('live3d').hidden = true;
    notice(e.message, 'bad');
  }
  starting = false; liveButtons(); render();
}
function readout() {
  if (!live) return;
  const v = speedMs(), slow = live.slowdown(v), dl = $('roStats');
  dl.replaceChildren();
  const row = (a, b) => dl.append(el('dt', { textContent: a }), el('dd', { textContent: b }));
  row('Wind', `${fmt(n('speed'))} ${$('speedUnit').selectedOptions[0].text}`);
  if (slow) row('Slow motion', slow > 1.5 ? `${fmt(slow, 2)}× slower` : 'real time');
  $('roMsg').textContent = live.time > live.flight ? 'Live view is for seeing the flow. For numbers, press Measure drag.' : 'The flow is still forming.';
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

function results(r) {
  const box = $('one');
  box.replaceChildren();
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
  if (q.spot_drag_n != null) {
    const give = x => x > 0.05 ? ` ±${fmt(x, 2)}` : '';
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
  if (r.params.focus) warn.push('This was a focused test. Trust the difference between two tests with the same box more than the total, because the rest of the model was done roughly.');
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
  if (new Set(rs.map(r => r.params.focus ? 'box' : '')).size > 1) w.push('Only some of these used a focus box, which shifts the numbers. Rerun them the same way.');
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
  document.querySelector('.samples').hidden = state.models.length > 0;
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
  const key = JSON.stringify([state.models.map(x => [x.id, x.name, x.status]), state.runs.map(r => [r.id, r.name, r.status]), modelId, runId, [...picked]]);
  if (key === lastDraw) return;
  lastDraw = key;
  $('models').replaceChildren(...[...state.models].sort((a, b) => b.created - a.created).map(x =>
    item(x.name, x.status === 'ready' ? '' : x.status === 'failed' ? 'failed' : 'preparing', x.id === modelId,
      () => selectModel(x.id), () => remove('models/' + x.id, x.name))));
  const done = [...state.runs].sort((a, b) => b.created - a.created);
  $('testsHint').textContent = done.length ? 'Tick two or more to compare them.' : 'No tests yet.';
  $('runs').replaceChildren(...done.map(r => {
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
    render();
    loadModel();
    for (const r of state.runs) {
      if (r.status === 'done' && was[r.id] && was[r.id] !== 'done' && (runId === r.id || !runId)) {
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
  const last = [...state.models].filter(m => m.status === 'ready').sort((a, b) => b.created - a.created)[0];
  if (last && !modelId) selectModel(last.id);
});
