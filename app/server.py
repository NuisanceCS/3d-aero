"""Air Drag: local web server, model library and run queue.

Only listens on this computer. Start it with the "Air Drag" shortcut. It has no window of
its own (messages go to app.log) and quits by itself once the app window is closed.
"""
from __future__ import annotations

import json
import mimetypes
import os
import queue
import re
import secrets
import shutil
import subprocess
import sys
import threading
import time
import traceback
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlparse

import numpy as np

import foam
import geometry as geo
import window

ROOT = Path(__file__).resolve().parent.parent
STATIC = Path(__file__).resolve().parent / "static"
MODELS = ROOT / "library"
RUNS = ROOT / "runs"
PORT = int(os.environ.get("AIRDRAG_PORT", "8765"))
MAX_UPLOAD = 4 << 30

lock = threading.RLock()
models: dict[str, dict] = {}
runs: dict[str, dict] = {}
live: dict[str, foam.Run] = {}
imports = queue.Queue()
jobs = queue.Queue()
mimetypes.add_type("text/javascript", ".js")
seen = {"idle": 0}      # checks in a row without hearing from an app window


class Bad(Exception):
    def __init__(self, msg, code=400):
        super().__init__(msg)
        self.code = code


def save(folder: Path, meta):
    tmp = folder / "meta.tmp"
    tmp.write_text(json.dumps(meta))
    os.replace(tmp, folder / "meta.json")


def load_all():
    MODELS.mkdir(exist_ok=True)
    RUNS.mkdir(exist_ok=True)
    for base, store in ((MODELS, models), (RUNS, runs)):
        for mf in base.glob("*/meta.json"):
            try:
                m = json.loads(mf.read_text())
                if m["status"] in ("working", "queued", "running"):
                    m.update(status="failed", error="The app was closed before this finished.")
                    save(mf.parent, m)
                if store is models and m["status"] == "ready" and "mid" not in m:      # from before parts were added
                    v = np.load(mf.parent / "mesh.npz")["v"]
                    m["mid"] = ((v.max(0) + v.min(0)) / 2).tolist()
                    save(mf.parent, m)
                store[m["id"]] = m
            except (ValueError, KeyError, OSError):
                print("Skipping unreadable", mf)


# ---------------------------------------------------------------- workers

def import_worker():
    while True:
        mid, opts = imports.get()
        with lock:
            m = models.get(mid)
        if not m:
            continue
        folder = MODELS / mid

        def progress(msg, frac=0):
            m["stage"], m["progress"] = msg, frac

        try:
            src = next(folder.glob("source.*"))
            v, f, rep = geo.prepare(str(src), mode=opts.get("mode", "keep"), res=opts.get("res", 320),
                                    progress=progress, floor=opts.get("floor"), strong=opts.get("strong", False), fill=opts.get("fill", False))
            np.savez(folder / "mesh.npz", v=v, f=f)
            c = (v.max(0) + v.min(0)) / 2
            with open(folder / "mesh.bin", "wb") as fh:
                fh.write(np.array([len(v), len(f)], np.uint32).tobytes())
                fh.write((v - c).astype(np.float32).tobytes())
                fh.write(f.astype(np.uint32).tobytes())
            m.update(status="ready", report=rep, mid=c.tolist(), options=opts, error=None, version=m.get("version", 0) + 1)
        except geo.GeometryError as e:
            m.update(status="failed", error=str(e))
        except MemoryError:
            m.update(status="failed", error="This model is too big for the memory available.")
        except Exception as e:
            traceback.print_exc()
            m.update(status="failed", error=f"This model couldn't be read ({type(e).__name__}: {e}).")
        with lock:
            if mid in models:
                save(folder, m)


def run_worker():
    while True:
        rid = jobs.get()
        with lock:
            r = runs.get(rid)
            if not r or r["status"] != "queued":
                continue
            r["status"] = "running"
        folder = RUNS / rid
        try:
            d = np.load(MODELS / r["model"] / "mesh.npz")
            parts = [(m["v"], m["f"], q) for q in r["params"].get("parts") or [] for m in [np.load(MODELS / q["model"] / "mesh.npz")]]
            sim = foam.Run(folder, d["v"], d["f"], r["params"], parts=parts)
            with lock:
                live[rid] = sim
            r["result"] = sim.execute()
            r["status"] = "done"
        except foam.Cancelled:
            r["status"] = "cancelled"
        except Exception as e:
            traceback.print_exc()
            msg = str(e)
            r.update(status="failed", error=msg.split("\n")[0], detail=msg[:4000])
        with lock:
            live.pop(rid, None)
            if rid in runs:
                save(folder, r)


# ---------------------------------------------------------------- requests

def num(d, key, lo, hi, default=None):
    x = d.get(key, default)
    if isinstance(x, bool) or not isinstance(x, (int, float)) or not lo <= x <= hi:
        raise Bad(f"{key} has to be a number between {lo:g} and {hi:g}.")
    return float(x)


def get(store, i):
    if i not in store:
        raise Bad("That item doesn't exist any more.", 404)
    return store[i]


def clean_wheels(d):
    """Up to 8 wheels: hub position, axle direction, radius and width, in metres."""
    out = []
    for w in (d.get("wheels") or [])[:8]:
        try:
            c, a = [float(x) for x in w["c"]], [float(x) for x in w["axis"]]
            r, t, rim = float(w["r"]), float(w["w"]), float(w.get("rim") or 0)
        except (KeyError, TypeError, ValueError):
            raise Bad("The wheel sizes don't make sense.")
        if len(c) != 3 or len(a) != 3 or not np.isfinite([*c, *a, r, t, rim]).all() or not (1e-4 < r < 100 and 1e-4 < t < 100) \
                or max(map(abs, c)) > 1e4 or abs(np.hypot(a[0], a[1]) - 1) > 1e-3 or a[2]:
            raise Bad("The wheel sizes don't make sense.")
        if rim and not 0.2 * r < rim < 0.97 * r:
            raise Bad("The tire doesn't fit on that wheel size.")
        out.append(dict(c=c, axis=a, r=r, w=t, rim=rim, side=1 if float(w.get("side") or 1) > 0 else -1))
    return out


def clean_focus(d):
    """The box to put the detail in: two corners, in metres."""
    q = d.get("focus")
    if not q:
        return None
    try:
        a, b = np.array(q["min"], float), np.array(q["max"], float)
    except (KeyError, TypeError, ValueError):
        raise Bad("The focus box isn't valid.")
    if a.shape != (3,) or b.shape != (3,) or not np.isfinite([*a, *b]).all() or np.abs([*a, *b]).max() > 1e4 or (b - a).min() < 1e-4:
        raise Bad("The focus box isn't valid.")
    return dict(min=a.tolist(), max=b.tolist())


def clean_rotation(d):
    try:
        rot = np.array(d.get("rotation"), dtype=float)
    except (TypeError, ValueError):
        raise Bad("The model's rotation isn't valid.")
    if rot.shape != (3, 3) or not np.allclose(rot @ rot.T, np.eye(3), atol=1e-4) or np.linalg.det(rot) < 0:
        raise Bad("The model's rotation isn't valid.")
    return rot.tolist()


def clean_parts(d):
    """Up to 16 separate parts: which one, and how it sits in the tunnel, in metres. flip: its mirror image."""
    out = []
    for q in (d.get("parts") or [])[:16]:
        if not isinstance(q, dict):
            raise Bad("The part's position isn't valid.")
        m = get(models, q.get("model"))
        if m["status"] != "ready":
            raise Bad(f"{m['name']} isn't ready yet.", 409)
        try:
            at = [float(x) for x in q["at"]]
        except (KeyError, TypeError, ValueError):
            raise Bad("The part's position isn't valid.")
        if len(at) != 3 or not np.isfinite(at).all() or max(map(abs, at)) > 1e4:
            raise Bad("The part's position isn't valid.")
        out.append(dict(model=m["id"], name=m["name"], rotation=clean_rotation(q), scale=num(q, "scale", 1e-7, 1e5), at=at, flip=bool(q.get("flip"))))
    return out


def clean_group(g):
    """Tests of the same part in different spots belong together. spot: None for the one without the part."""
    if not g:
        return None
    if not isinstance(g, dict) or not re.fullmatch(r"[0-9a-z]{4,20}", str(g.get("id"))):
        raise Bad("That set of tests isn't valid.")
    s = g.get("spot")
    spot = {k: num(s, k, -1e4, 1e4) for k in ("x", "y", "z", "angle", "height")} if isinstance(s, dict) else None
    return dict(id=g["id"], name=str(g.get("name") or "Spots")[:80], part=str(g.get("part") or "")[:20], spot=spot)


def clean_params(d):
    if d.get("quality") not in foam.QUALITY:
        raise Bad("Unknown quality setting.")
    if d.get("kind") not in ("car", "plane", "other"):
        raise Bad("Unknown vehicle type.")
    wing = d.get("wing_area")
    return dict(rotation=clean_rotation(d), quality=d["quality"], kind=d["kind"],
                scale=num(d, "scale", 1e-7, 1e5), speed=num(d, "speed", 0.5, 100),
                density=num(d, "density", 0.05, 10, foam.RHO),
                clearance=num(d, "clearance", 0, 100, 0), ground=bool(d.get("ground")),
                moving_ground=bool(d.get("moving_ground", True)),
                wheels=clean_wheels(d) if d.get("ground") else [], wheels_own=bool(d.get("wheels_own")), focus=clean_focus(d), parts=clean_parts(d),
                pitch=num(d, "pitch", -90, 90, 0), yaw=num(d, "yaw", -180, 180, 0),
                wing_area=num(d, "wing_area", 1e-8, 1e6) if wing else None)


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *a):
        pass

    def reply(self, body, code=200, ctype="application/json"):
        if not isinstance(body, bytes):
            body = json.dumps(body).encode()
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        self.wfile.write(body)

    def send_path(self, path: Path, ctype=None):
        if not path.is_file():
            raise Bad("Not found.", 404)
        self.reply(path.read_bytes(), ctype=ctype or mimetypes.guess_type(path.name)[0] or "application/octet-stream")

    def guard(self, write):
        """Other websites open in the browser must not be able to use this server."""
        ok = {f"127.0.0.1:{PORT}", f"localhost:{PORT}"}
        if self.headers.get("Host") not in ok:
            raise Bad("Not allowed.", 403)
        o = self.headers.get("Origin")
        if write and (self.headers.get("X-Air-Drag") != "1" or (o and o.split("://")[-1] not in ok)):
            raise Bad("Not allowed.", 403)

    def body(self):
        return self._body

    def read_body(self):
        n = int(self.headers.get("Content-Length") or 0)
        if n > 1 << 20:
            raise Bad("Request too large.", 413)
        try:
            d = json.loads(self.rfile.read(n) or b"{}")
        except ValueError:
            raise Bad("Bad request.")
        if not isinstance(d, dict):
            raise Bad("Bad request.")
        return d

    def handle_any(self, method):
        try:
            self.guard(method != "GET")
            u = urlparse(self.path)
            parts = [unquote(p) for p in u.path.strip("/").split("/")]
            # Always take the body off the connection, or it corrupts the next request
            self._body = {}
            if method != "GET" and parts != ["api", "models"]:
                self._body = self.read_body()
            if parts[0] == "api":
                self.api(method, parts[1:], parse_qs(u.query))
            elif method == "GET":
                p = (STATIC / (u.path.lstrip("/") or "index.html")).resolve()
                if STATIC not in p.parents:
                    raise Bad("Not found.", 404)
                self.send_path(p)
            else:
                raise Bad("Not found.", 404)
        except Bad as e:
            self.close_connection = True
            self.reply({"error": str(e)}, e.code)
        except (ConnectionError, TimeoutError):
            self.close_connection = True
        except Exception as e:
            traceback.print_exc()
            self.close_connection = True
            self.reply({"error": f"Something went wrong in the app ({type(e).__name__})."}, 500)

    def do_GET(self):
        self.handle_any("GET")

    def do_POST(self):
        self.handle_any("POST")

    def do_DELETE(self):
        self.handle_any("DELETE")

    def api(self, method, p, query):
        key = (method, p[0], len(p))
        if key == ("GET", "state", 1):
            seen["idle"] = 0
            with lock:
                rs = []
                for r in runs.values():
                    r = dict(r)
                    s = live.get(r["id"])
                    if s:
                        r.update(stage=s.stage, progress=s.progress, history=s.history[-1000:])
                    rs.append(r)
                return self.reply({"models": list(models.values()), "runs": rs, "app": "air-drag", "build": build()})
        if key == ("POST", "models", 1):
            return self.upload(query.get("name", ["model"])[0], bool(query.get("fill")), "part" if query.get("part") else None)
        if key == ("POST", "samples", 1):
            return self.sample(self.body().get("name"))
        if p[0] == "models" and len(p) >= 2:
            m = get(models, p[1])
            folder = MODELS / m["id"]
            if method == "GET" and p[2:] == ["mesh"]:
                return self.send_path(folder / "mesh.bin", "application/octet-stream")
            if method == "POST" and p[2:] == ["repair"]:
                d = self.body()
                fl = d.get("floor")
                if fl is not None and not (isinstance(fl, list) and len(fl) == 2 and fl[0] in (0, 1, 2) and fl[1] in (1, -1)):
                    raise Bad("Bad floor direction.")
                if self.busy(m["id"]):
                    raise Bad("Wait for this model's tests to finish first.", 409)
                m.update(status="working", stage="Waiting", progress=0)
                imports.put((m["id"], dict(mode="wrap" if d.get("wrap") else "keep", fill=bool(d.get("fill")), floor=fl,
                                           strong=bool(d.get("strong")), res=440 if d.get("detail") else 320)))
                return self.reply(m)
            if method == "DELETE" and len(p) == 2:
                if m["status"] == "working" or self.busy(m["id"]):
                    raise Bad("This model is in use. Wait for it to finish first.", 409)
                with lock:
                    models.pop(m["id"])
                shutil.rmtree(folder, ignore_errors=True)
                return self.reply({})
        if key == ("POST", "runs", 1):
            d = self.body()
            m = get(models, d.get("model"))
            if m["status"] != "ready":
                raise Bad("This model isn't ready yet.", 409)
            r = dict(id=secrets.token_hex(5), model=m["id"], name=str(d.get("name") or m["name"])[:80],
                     params=clean_params(d), group=clean_group(d.get("group")), created=time.time(), status="queued")
            (RUNS / r["id"]).mkdir()
            save(RUNS / r["id"], r)
            with lock:
                runs[r["id"]] = r
            jobs.put(r["id"])
            return self.reply(r)
        if p[0] == "runs" and len(p) >= 2:
            r = get(runs, p[1])
            folder = RUNS / r["id"]
            if method == "GET" and p[2:] == ["view"]:
                return self.send_path(folder / "view.bin", "application/octet-stream")
            if method == "POST" and p[2:] in (["cancel"], ["finish"]):
                with lock:
                    s = live.get(r["id"])
                    if r["status"] == "queued" and p[2] == "cancel":
                        r["status"] = "cancelled"
                        save(folder, r)
                if s:
                    s.cancel() if p[2] == "cancel" else s.finish_early()
                return self.reply({})
            if method == "POST" and p[2:] == ["rename"]:
                r["name"] = str(self.body().get("name") or r["name"]).strip()[:80] or r["name"]
                save(folder, r)
                return self.reply(r)
            if method == "DELETE" and len(p) == 2:
                if r["status"] in ("running", "queued"):
                    raise Bad("Stop this test before deleting it.", 409)
                with lock:
                    runs.pop(r["id"])
                shutil.rmtree(folder, ignore_errors=True)
                return self.reply({})
        raise Bad("Not found.", 404)

    @staticmethod
    def busy(mid):
        with lock:
            return any(r["status"] in ("queued", "running") and mid in (r["model"], *(q["model"] for q in r["params"].get("parts") or [])) for r in runs.values())

    def add_model(self, name, ext, fill, opts=None, role=None):
        mid = secrets.token_hex(5)
        folder = MODELS / mid
        folder.mkdir()
        try:
            fill(folder / f"source{ext}")
        except BaseException:
            shutil.rmtree(folder, ignore_errors=True)
            raise
        m = dict(id=mid, name=name[:80] or "Model", created=time.time(), status="working",
                 stage="Waiting", progress=0, role=role)
        save(folder, m)
        with lock:
            models[mid] = m
        imports.put((mid, opts or {}))
        self.reply(m)

    def upload(self, name, patch=False, role=None):
        name = re.sub(r"[\x00-\x1f<>:\"/\\|?*]", "", name)
        stem, ext = os.path.splitext(name)
        ext = ext.lower()
        if ext not in geo.SUPPORTED:
            raise Bad(f"{ext or 'That file type'} isn't supported. Use " +
                      ", ".join(e[1:].upper() for e in geo.SUPPORTED) + ".", 415)
        n = int(self.headers.get("Content-Length") or 0)
        if not 0 < n <= MAX_UPLOAD:
            raise Bad("That file is empty or too large (4 GB is the limit).", 413)

        def fill(path):
            left = n
            with open(path, "wb") as fh:
                while left:
                    b = self.rfile.read(min(1 << 20, left))
                    if not b:
                        raise ConnectionError("upload interrupted")
                    fh.write(b)
                    left -= len(b)
        self.add_model(stem, ext, fill, {"fill": True} if patch else None, role)

    def sample(self, name):
        import samples
        if name not in samples.SAMPLES:
            raise Bad("Unknown sample.", 404)
        self.add_model(name, ".stl", lambda p: samples.SAMPLES[name]().export(p), role="part" if name == "Simple wing" else None)


in_job = False


def tie_children():
    """Make Windows end the solver whenever this app ends, however it's closed."""
    global in_job
    import ctypes
    from ctypes import wintypes as w

    class Basic(ctypes.Structure):
        _fields_ = [("a", ctypes.c_int64), ("b", ctypes.c_int64), ("flags", w.DWORD), ("c", ctypes.c_size_t),
                    ("d", ctypes.c_size_t), ("e", w.DWORD), ("f", ctypes.c_size_t), ("g", w.DWORD), ("h", w.DWORD)]

    class Ext(ctypes.Structure):
        _fields_ = [("basic", Basic), ("io", ctypes.c_uint64 * 6), ("m", ctypes.c_size_t * 4)]

    k = ctypes.WinDLL("kernel32", use_last_error=True)
    k.CreateJobObjectW.restype = w.HANDLE
    k.GetCurrentProcess.restype = w.HANDLE
    k.SetInformationJobObject.argtypes = [w.HANDLE, ctypes.c_int, ctypes.c_void_p, w.DWORD]
    k.AssignProcessToJobObject.argtypes = [w.HANDLE, w.HANDLE]
    job = k.CreateJobObjectW(None, None)
    info = Ext()
    info.basic.flags = 0x2000 | 0x800      # end with the app; the browser window may opt out
    in_job = bool(job and k.SetInformationJobObject(job, 9, ctypes.byref(info), ctypes.sizeof(info))
                  and k.AssignProcessToJobObject(job, k.GetCurrentProcess()))


def open_window(url):
    """Open in its own window if Edge or Chrome is around, else a browser tab."""
    for base in ("PROGRAMFILES(X86)", "PROGRAMFILES", "LOCALAPPDATA"):
        for exe in (r"Microsoft\Edge\Application\msedge.exe", r"Google\Chrome\Application\chrome.exe"):
            p = Path(os.environ.get(base, "")) / exe
            if p.is_file():
                before = window.app_windows()
                cmd = [str(p), f"--app={url}", "--window-size=1500,950"]
                try:
                    subprocess.Popen(cmd, creationflags=subprocess.CREATE_BREAKAWAY_FROM_JOB if in_job else 0)
                except OSError:      # not allowed to leave the job it was started in
                    subprocess.Popen(cmd)
                window.widen_new(before)
                return
    webbrowser.open(url)


def already_running(url):
    import socket
    import urllib.request
    try:
        socket.create_connection(("127.0.0.1", PORT), timeout=0.3).close()   # Windows takes 2 s to refuse
        with urllib.request.urlopen(url + "/api/state", timeout=2) as r:
            return json.load(r).get("app") == "air-drag"
    except (OSError, ValueError):
        return False


class Server(ThreadingHTTPServer):
    allow_reuse_address = False

    def handle_error(self, request, client_address):
        if not isinstance(sys.exc_info()[1], ConnectionError):     # a closed window is normal
            super().handle_error(request, client_address)


def build():
    """Changes whenever the interface is updated, so open windows know to reload."""
    return str(max(p.stat().st_mtime_ns for p in STATIC.glob("*.*")))


def quit_when_closed():
    """Windows in the background check in at least once a minute, so allow three."""
    while True:
        time.sleep(5)
        with lock:
            busy = live or any(r["status"] in ("queued", "running") for r in runs.values()) \
                or any(m["status"] == "working" for m in models.values())
        seen["idle"] = 0 if busy else seen["idle"] + 1
        if seen["idle"] > 36:
            print("The window was closed, so the app is quitting.")
            sys.stdout.flush()
            os._exit(0)


def main():
    if sys.stdout is None:          # started without a console
        sys.stdout = sys.stderr = open(ROOT / "app.log", "w", encoding="utf-8", buffering=1)
    url = f"http://127.0.0.1:{PORT}"
    show = "--no-window" not in sys.argv
    if already_running(url):
        if show:
            open_window(url)
        return
    if not (foam.BIN / "simpleFoam.exe").exists():
        msg = f"The solver folder is missing. Expected it at {foam.BIN}"
        print(msg)
        window.user.MessageBoxW(None, msg, "Air Drag", 0x10)
        sys.exit(1)
    tie_children()
    load_all()
    srv = Server(("127.0.0.1", PORT), Handler)
    srv.daemon_threads = True
    for fn in (import_worker, run_worker, quit_when_closed):
        threading.Thread(target=fn, daemon=True).start()
    print(f"Air Drag is running at {url}")
    if show:        # on its own thread: the page can't load until the server below is answering
        threading.Thread(target=open_window, args=(url,), daemon=True).start()
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        for s in list(live.values()):
            s.cancel()


if __name__ == "__main__":
    main()
