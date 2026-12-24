"""Run one shape through the tunnel from the command line.
python tests/tunnel.py model.stl speed quality [cores] [key=value ...]   keys: ground, clearance, aoa, moving, wheels (JSON), own, out"""
import json
import sys
import threading
import time
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "app"))
import foam  # noqa: E402
import geometry as g  # noqa: E402


def run(path, speed, quality, cores=foam.CORES, ground=0, clearance=0.0, aoa=0.0, moving=1, wheels="[]", own=0, out=None, quiet=False):
    v, f, rep = g.prepare(path)
    a = np.radians(float(aoa))       # nose up
    rot = [[np.cos(a), 0, np.sin(a)], [0, 1, 0], [-np.sin(a), 0, np.cos(a)]]
    r = foam.Run(Path(out or ROOT / "runs/_cli" / Path(path).stem), v, f,
                 dict(scale=rep["unit"], rotation=rot, speed=float(speed), ground=int(ground),
                      clearance=float(clearance), quality=quality, moving_ground=int(moving),
                      wheels=json.loads(wheels), wheels_own=int(own)), int(cores))
    box = {}

    def go():
        try:
            box["res"] = r.execute()
        except Exception as e:
            box["err"] = e
    th = threading.Thread(target=go)
    t0 = time.time()
    th.start()
    seen = None
    while th.is_alive():
        if r.stage != seen and not quiet:
            seen = r.stage
            print(f"{time.time() - t0:6.1f}s {seen}", flush=True)
        time.sleep(0.2)
    if "err" in box:
        raise box["err"]
    return box["res"]


if __name__ == "__main__":
    pos = [a for a in sys.argv[1:] if "=" not in a]
    kw = dict(a.split("=", 1) for a in sys.argv[1:] if "=" in a)
    res = run(*pos, **kw)
    res.pop("history")
    print(json.dumps(res, indent=1))
