"""Compare the tunnel with published figures. python tests/validate.py [quality] [case ...]

Cases run side by side on 2 cores each. Reference values:
  cube, disc  Hoerner, Fluid-Dynamic Drag (face-on, sharp edges, high Reynolds number)
  ahmed25     Ahmed et al. 1984, 25 degree slant: 0.285 (includes stilts, fixed floor)
  wing        lifting-line theory for an aspect ratio 6 NACA 0012 wing at 6 degrees
"""
import concurrent.futures as cf
import json
import os
import subprocess
import sys
from pathlib import Path

import trimesh

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "app"))
import samples  # noqa: E402

OUT = ROOT / "runs/_validation"


def disc():
    m = trimesh.creation.cylinder(0.5, 0.03, sections=96)
    return m.apply_transform(trimesh.transformations.rotation_matrix(1.5707963, (0, 1, 0)))


CASES = {   # shape, speed, options, reference Cd, reference Cl, use wing area
    "cube": (lambda: trimesh.creation.box((1, 1, 1)), 20, [], 1.05, 0, False),
    "disc": (disc, 20, [], 1.17, 0, False),
    "ahmed25": (samples.ahmed, 40, ["ground=1", "clearance=0.05", "moving=0"], 0.285, None, False),
    "wing": (lambda: samples.wing(6, 1, 1), 50, ["aoa=6"], 0.020, 0.45, True),
}


def one(name, quality):
    shape, speed, opts, cd, cl, wing = CASES[name]
    OUT.mkdir(parents=True, exist_ok=True)
    stl = OUT / f"{name}.stl"
    shape().export(stl)
    r = subprocess.run([sys.executable, str(ROOT / "tests/tunnel.py"), str(stl), str(speed), quality, "2",
                        *opts, f"out={OUT / f'{name}_{quality}'}"], capture_output=True, text=True)
    if r.returncode:
        return f"{name:9} FAILED {r.stderr[-600:]}"
    d = json.loads((OUT / f"{name}_{quality}/result.json").read_text())
    k = d["frontal_area"] / 6.0 if wing else 1
    s = f"{name:9} Cd {d['cd'] * k:.4f} (published {cd}, {d['cd'] * k / cd - 1:+.0%})"
    if cl is not None:
        s += f"  Cl {d['cl'] * k:.3f} (expected {cl})"
    return s + f"  wobble {d['cd_wobble'] * k:.4f} steady={d['steady']} steps={d['steps']}" \
               f" cells={d['cells']} y+={d['y_plus']} {d['seconds']}s"


if __name__ == "__main__":
    q = sys.argv[1] if len(sys.argv) > 1 else "standard"
    names = sys.argv[2:] or list(CASES)
    with cf.ThreadPoolExecutor(max(1, min(4, (os.cpu_count() or 2) // 4))) as ex:
        for fut in cf.as_completed([ex.submit(one, n, q) for n in names]):
            print(fut.result(), flush=True)
