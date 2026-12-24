"""Separate parts in the solver: where they end up, and whether their forces are right. Takes about 90 seconds.

python tests/test_parts.py [place] [road] [forces]"""
import json
import math
import shutil
import sys
from pathlib import Path

import numpy as np
import trimesh

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "app"))
import foam  # noqa: E402
import samples  # noqa: E402

fails = []


def truth(name, ok, say=""):
    print(f"{'ok  ' if ok else 'FAIL'} {name} {say}")
    if not ok:
        fails.append(name)


def arrays(m):
    return np.array(m.vertices), np.array(m.faces)


def tail_up(deg):
    a = math.radians(-deg)
    return [[math.cos(a), 0, math.sin(a)], [0, 1, 0], [-math.sin(a), 0, math.cos(a)]]


def place():
    v, f = arrays(samples.spoiler())
    p, _ = foam.place_part(v + [5, 6, 7], f, dict(scale=2, rotation=np.eye(3), at=[1, 0, 1.2]))
    truth("a part's middle goes where it's put", np.allclose((p.max(0) + p.min(0)) / 2, [1, 0, 1.2]))
    truth("  at its scale", np.allclose(np.ptp(p, axis=0), 2 * np.ptp(v, axis=0)))
    p, _ = foam.place_part(v, f, dict(scale=1, rotation=tail_up(10), at=[0, 0, 0]))
    truth("a steeper wing has its tail higher", p[p[:, 0] > .1][:, 2].mean() > p[p[:, 0] < -.1][:, 2].mean())
    c = math.cos(.3), math.sin(.3)
    lean = np.array([[1, 0, 0], [0, c[0], -c[1]], [0, c[1], c[0]]])
    one = foam.place_part(v, f, dict(scale=1, rotation=lean, at=[0, 2, 1]))
    two = foam.place_part(v, f, dict(scale=1, rotation=lean.T, at=[0, -2, 1], flip=True))
    m = trimesh.Trimesh(*two, process=False)
    truth("the mirror image is a solid facing the right way", m.is_watertight and np.isclose(m.volume, samples.spoiler().volume))
    truth("  and the pair is symmetric", foam.is_symmetric(np.concatenate([one[0], two[0]]), np.concatenate([one[1], two[1] + len(v)])))


def road():
    """The solver accepts a car on a road with wheels and a part. Stops once it has read the settings."""
    out = ROOT / "runs/_road"
    at = [dict(c=[x, y, .31], axis=[0, 1, 0], r=.31, w=.2, rim=.2, side=np.sign(y)) for x in (-1.3, 1.25) for y in (-.76, .76)]
    P = dict(scale=1, rotation=np.eye(3), speed=27, quality="quick", ground=True, kind="car", wheels=at)
    for name, parts in (("with a part", [(*arrays(samples.spoiler()), dict(scale=1, rotation=tail_up(5), at=[1.9, 0, 1.3]))]), ("without", [])):
        r = foam.Run(out, *arrays(samples.car()), {**P, "focus": dict(min=[1.7, -.8, .9], max=[2.1, .8, 1.5])}, parts=parts)
        sh, seen = r._sh, []

        def only(app, *a, **k):
            if app == "surfaceFeatureExtract":
                raise StopIteration
            seen.append(sh(app, *a, **k))
        r._sh = only
        try:
            r.execute()
        except StopIteration:
            pass
        truth(f"solver reads a car on a road, {name}", len(seen) == 1)
        text = (out / "case/system/controlDict").read_text()
        truth("  and measures the part by itself" if parts else "  and has no part to measure", ("piece {" in text) == bool(parts) and "patches (bodyspot" in text)
    shutil.rmtree(out, ignore_errors=True)


def forces():
    """A plain wing far from a small body has a known lift, and the body can't change it."""
    out = ROOT / "runs/_parts"
    shutil.rmtree(out, ignore_errors=True)
    ball = trimesh.creation.icosphere(3, 0.25)
    # Lifting line, aspect ratio 6, 6 degrees: about 0.45 (the same case as in validate.py)
    v, f = arrays(samples.wing(1.8, .3, .3))
    P = dict(scale=1, rotation=np.eye(3), speed=40, quality="quick", ground=False, kind="other")
    r = foam.Run(out, *arrays(ball), P, parts=[(v, f, dict(scale=1, rotation=tail_up(-6), at=[0, 0, 1.2]))]).execute()
    cl = r["part_lift_n"] / (0.5 * foam.RHO * 40 ** 2 * 1.8 * .3)
    truth("lift of a wing added as a part", abs(cl - .45) < .05, f"{cl:.3f}, theory 0.45")
    truth("  its drag is small and backwards", 0 < r["part_drag_n"] < .1 * r["part_lift_n"], f"{r['part_drag_n']:.1f} N of {r['part_lift_n']:.0f} N lift")
    print(json.dumps({k: r[k] for k in ("cells", "seconds", "surface_cell", "spot_cell", "part_lift_wobble")}))
    shutil.rmtree(out, ignore_errors=True)


for fn in (place, road, forces):
    if not sys.argv[1:] or fn.__name__ in sys.argv[1:]:
        fn()
print("\nFAILED" if fails else "\nALL PASSED", fails or "")
sys.exit(bool(fails))
