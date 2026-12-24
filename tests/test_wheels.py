"""Checks the wheel shapes, picking out a model's own wheels, and what the server lets through."""
import sys
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "app"))
import foam
import geometry as geo
import server

bad = 0


def check(name, ok, note=""):
    global bad
    bad += not ok
    print(f"{'ok  ' if ok else 'FAIL'} {name} {note}")


w = dict(c=[1.3, -0.8, 0.31], axis=[-np.sin(0.2), np.cos(0.2), 0], r=0.31, w=0.215)
v, f = foam.wheel_mesh(w)
check("wheel is a closed solid", geo.is_clean(v, f))
check("wheel volume", 0.95 < geo.volume(v, f) / (np.pi * w["r"] ** 2 * w["w"]) < 1, round(geo.volume(v, f), 4))
check("wheel stands on the road", abs(v[:, 2].min()) < 1e-6)

# A wheel and a floor plate that runs right past it: only the wheel may spin
p = np.array([[0, -2, 0.7], [3, -2, 0.7], [3, 0, 0.7], [0, 0, 0.7]])
V, F = np.concatenate([v, p]), np.concatenate([f, np.array([[0, 1, 2], [0, 2, 3]]) + len(v)])
got = foam.wheel_faces(V, F, w)
check("own wheel is picked out", got[:len(f)].all() and not got[len(f):].any())

check("good wheels pass", len(server.clean_wheels({"wheels": [w] * 4})) == 4)
check("no wheels pass", server.clean_wheels({"wheels": None}) == [])
for name, d in [("zero radius", {**w, "r": 0}), ("missing part", {"c": [0, 0, 0]}), ("text", {**w, "r": "wide"}),
                ("not a number", {**w, "c": [float("nan"), 0, 0]}), ("tilted axle", {**w, "axis": [0, 0.7, 0.7]})]:
    try:
        server.clean_wheels({"wheels": [d]})
        check(name + " refused", False)
    except server.Bad:
        check(name + " refused", True)

print("\nALL PASSED" if not bad else f"\n{bad} FAILED")
sys.exit(bool(bad))
