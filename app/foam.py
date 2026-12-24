"""Runs one wind tunnel test with OpenFOAM and collects the results.

The model sits near the origin with the wind blowing towards +x and z up.
All lengths in here are metres.
"""
from __future__ import annotations

import json
import math
import os
import re
import shutil
import subprocess
import threading
import time
from pathlib import Path

import numpy as np

import geometry as geo

ROOT = Path(__file__).resolve().parent.parent
FOAM = ROOT / "solver/msys64/home/ofuser/OpenFOAM/OpenFOAM-v2512"
BIN = FOAM / "platforms/win64MingwDPInt32Opt/bin"
MPI = ROOT / "mpi"

RHO = 1.225        # air at sea level, 15 C, unless the test says otherwise
MU = RHO * 1.48e-5  # how sticky air is; barely changes with density
CORES = max(1, min(8, (os.cpu_count() or 2) // 4 * 2))   # physical cores, even number

# cells: rough mesh size to aim for. iters: most solver steps allowed. focus: cells for the box in a focused test.
QUALITY = {
    "draft": {"cells": 50_000, "iters": 140, "focus": 90_000},
    "quick": {"cells": 250_000, "iters": 300, "focus": 350_000},
    "standard": {"cells": 700_000, "iters": 500, "focus": 900_000},
    "fine": {"cells": 2_000_000, "iters": 800, "focus": 2_200_000},
}


class SimError(Exception):
    """A failed run, with a message worth showing to the user."""


class Cancelled(Exception):
    pass


def _env():
    e = dict(os.environ)
    e.update(WM_PROJECT="OpenFOAM", WM_PROJECT_VERSION="v2512",
             WM_PROJECT_DIR=FOAM.as_posix(), FOAM_SIGFPE="false")
    e["PATH"] = os.pathsep.join([str(MPI), str(BIN), e.get("PATH", "")])
    return e


def _head(cls, obj):
    return f"FoamFile {{ version 2.0; format ascii; class {cls}; object {obj}; }}\n"


def _vec(v):
    return "(" + " ".join(f"{float(x):.9g}" for x in v) + ")"


# ---------------------------------------------------------------- set-up

def place(v, f, scale, rot, ground, clearance):
    """Scale, turn and position the model."""
    p = (v * scale) @ np.asarray(rot, float).T
    p = p[np.unique(f)] if len(np.unique(f)) != len(p) else p
    lo, hi = p.min(0), p.max(0)
    mid = (lo + hi) / 2
    q = (v * scale) @ np.asarray(rot, float).T - mid
    if ground:
        q[:, 2] += mid[2] - lo[2] + clearance
    return q


def place_part(v, f, q):
    """A separate part, put where it goes in the tunnel. "at" is where its middle ends up."""
    p = (v - (v.max(0) + v.min(0)) / 2) * q["scale"]
    if q.get("flip"):            # the mirror image, for the other side of the car
        p, f = p * [1, -1, 1], f[:, ::-1]
    return p @ np.asarray(q["rotation"], float).T + q["at"], f


def wheel_mesh(w):
    """One hollow wheel as closed solids: tyre with its barrel, hub, spokes. Same shape as wheelMesh in wheels.js."""
    c, (ax, ay, _), r, W, rim, side = np.asarray(w["c"], float), w["axis"], w["r"], w["w"], w["rim"], w["side"]
    t, bore = r - rim, rim - 0.012 * r / 0.31
    hub, half, thick, reach, at = 0.24 * rim, 0.12 * rim, 0.17 * rim, rim + 0.1 * t, side * (0.44 * W - 0.15 * rim)
    V, F, count = [], [], 0

    def put(u, z, h):
        nonlocal count
        u, z, h = np.broadcast_arrays(np.asarray(u, float), z, h)
        V.append(c + np.stack([ay * u + ax * h, -ax * u + ay * h, z], 1))
        count += len(u)
        return np.arange(count - len(u), count)

    n = 64
    a = np.arange(n) / n * 2 * np.pi
    loop = [(bore, -.44), (rim, -.44), (rim + .25 * t, -.49), (rim + .6 * t, -.5), (r - .15 * t, -.46), (r, -.36),
            (r, .36), (r - .15 * t, .46), (rim + .6 * t, .5), (rim + .25 * t, .49), (rim, .44), (bore, .44)]
    rings = [put(q * np.cos(a), q * np.sin(a), h * W) for q, h in loop]
    for A, E in zip(rings, rings[1:] + rings[:1]):
        B, G = np.roll(A, -1), np.roll(E, -1)
        F.extend([np.stack([A, E, B], 1), np.stack([B, E, G], 1)])

    def slab(ring, deep):
        ring = np.asarray(ring, float)
        lo, hi = put(ring[:, 0], ring[:, 1], at - deep / 2), put(ring[:, 0], ring[:, 1], at + deep / 2)
        lo2, hi2, m = np.roll(lo, -1), np.roll(hi, -1), len(ring)
        F.extend([np.stack([lo, hi, lo2], 1), np.stack([lo2, hi, hi2], 1),
                  np.stack([np.full(m - 2, lo[0]), lo[1:-1], lo[2:]], 1), np.stack([np.full(m - 2, hi[0]), hi[2:], hi[1:-1]], 1)])

    k = np.arange(24) * np.pi / 12
    slab(np.stack([hub * np.cos(k), hub * np.sin(k)], 1), thick * 1.5)
    for k in range(5):
        C, D = math.cos(k * 0.4 * math.pi), math.sin(k * 0.4 * math.pi)
        slab([(C * u - D * z, D * u + C * z) for u, z in ((0.4 * hub, -half), (reach, -half), (reach, half), (0.4 * hub, half))], thick)
    return np.concatenate(V), np.concatenate(F)


def wheel_faces(v, f, w):
    """Faces of the model that lie wholly inside this wheel's cylinder."""
    d = v - np.asarray(w["c"], float)
    a = np.asarray(w["axis"], float)
    along = d @ a
    inside = (np.abs(along) < 0.55 * w["w"]) & (np.linalg.norm(d - along[:, None] * a, axis=1) < 1.04 * w["r"])
    return inside[f].all(1)


def plan(v, f, quality, ground, half=False, focus=None):
    """Tunnel size and cell sizes for this model. half: only the y > 0 side is simulated.
    focus: a box (low corner, high corner) that gets the detail, while the rest is done as in a Quick test, or Standard if quality is fine."""
    lo, hi = v.min(0), v.max(0)
    size = hi - lo
    area = geo.frontal_area(v, f)
    sa = math.sqrt(area)
    big = float(size.max())
    a, b, c = v[f[:, 0]], v[f[:, 1]], v[f[:, 2]]
    skin = float(np.linalg.norm(np.cross(b - a, c - a), axis=1).sum() / 2)

    # Far enough that the tunnel walls don't squeeze the flow
    side = max(2.5 * big, 5.5 * sa)
    x0, x1 = lo[0] - side, hi[0] + max(5 * big, 10 * sa)
    y1 = max(-lo[1], hi[1]) + side
    z0 = 0.0 if ground else lo[2] - side
    z1 = hi[2] + side

    # Mesh size is dominated by cells near the skin, so work back from that
    ds = math.sqrt(skin * (0.5 if half else 1) * 20 / QUALITY[quality if focus is None else {"fine": "standard", "draft": "draft"}.get(quality, "quick")]["cells"])
    light = quality == "draft"
    ds = min(ds, sa / (11 if light else 12))
    more = 0
    if focus is not None:
        # The box's cells come from its size alone, not from what's in it, so a car with and without a part gets the
        # same ones there. The rest of the cells are then whole doublings of those, as near to a Quick test as that allows.
        a = np.maximum(focus[1] - focus[0], 1e-9)
        skin_there, fine, coarse = 2 * max(a[0] * a[1], a[0] * a[2], a[1] * a[2]), 1e-5 * big, big
        for _ in range(60):
            h = math.sqrt(fine * coarse)
            over = 20 * skin_there / h ** 2 + 1.6 * a.prod() / (2 * h) ** 3 > QUALITY[quality]["focus"]
            fine, coarse = (h, coarse) if over else (fine, h)
        more = max(1, round(math.log2(ds / h)))
        ds = h * 2 ** more
    n = int(np.clip(round(math.log2(side / 9 / ds)), 3, 8))
    d0 = ds * 2 ** n
    cells = [max(4, math.ceil(L / d0)) for L in (x1 - x0, y1 if half else 2 * y1, z1 - z0)]
    x1 = x0 + cells[0] * d0
    y1 = cells[1] * d0 / (1 if half else 2)
    z1 = z0 + cells[2] * d0
    return dict(lo=lo, hi=hi, size=size, area=area, sa=sa, big=big, skin=skin,
                half=half, box=(x0, x1, 0.0 if half else -y1, y1, z0, z1), cells=cells, ds=ds, level=n, more=more, focus=focus, light=light,
                planform=geo.frontal_area(v[:, [2, 0, 1]], f))


def is_symmetric(v, f):
    """True if the left and right halves match (about y = 0) to 0.2% of the size."""
    big = float((v.max(0) - v.min(0)).max())
    pts, face, _ = geo._sample(v, f, big / 150)
    q = pts * [1, -1, 1]
    _, near = geo.cKDTree(pts).query(q, k=4, workers=geo.CPU)
    d = np.full(len(q), np.inf)
    for k in range(4):
        t = f[face[near[:, k]]]
        c, _ = geo._closest_on_triangle(q, v[t[:, 0]], v[t[:, 1]], v[t[:, 2]])
        d = np.minimum(d, np.linalg.norm(q - c, axis=1))
    return bool(np.quantile(d, 0.995) < 0.002 * big and d.max() < 0.008 * big)


def air_grid(p):
    """Points around a car where the air is recorded, to show where a wing would work: x, y and z values.
    They reach over most of the car's width, because a wing does too."""
    (x0, y0, _), (x1, y1, z1) = p["lo"], p["hi"]
    d, w = p["size"][0] / 80, max(abs(y0), abs(y1))
    ys = np.linspace(-0.8, 0.8, 7) * w
    if p["half"]:
        ys = ys[3:] + [0.02 * p["ds"], 0, 0, 0]
    return np.arange(x0 - 0.1 * p["size"][0], x1 + 0.25 * p["size"][0], d), ys, np.arange(d / 2, z1 + 0.45 * p["size"][2], d)


def write_case(case: Path, v, f, p, speed, ground, moving, iters, cores, rho=RHO, wheels=(), part=None, inner=()):
    """part: which wheel each face belongs to, or -1 for the body. One past the last wheel: the spot in focus. Two past: a separate part. inner: points inside the body that air mustn't reach."""
    for d in ("constant/triSurface", "system", "0.orig"):
        (case / d).mkdir(parents=True, exist_ok=True)
    part = np.full(len(f), -1) if part is None else part
    ids = {"body": -1, **{f"wheel{k}": k for k in range(len(wheels))}}
    for k, name in enumerate(("bodyspot", "bodypart")):
        if (part == len(wheels) + k).any():
            ids[name] = len(wheels) + k
    names = list(ids)
    close_up = [m for m in names if m in ("bodyspot", "bodypart")]
    for name, k in ids.items():
        geo.write_stl(case / f"constant/triSurface/{name}.stl", v, f[part == k], name)

    def w(rel, cls, text):
        (case / rel).write_text(_head(cls, Path(rel).name) + text, encoding="ascii", newline="\n")

    x0, x1, y0, y1, z0, z1 = p["box"]
    lo, hi, sa, ds, n = p["lo"], p["hi"], p["sa"], p["ds"], p["level"]
    gtype = "wall" if ground else "patch"
    w("system/blockMeshDict", "dictionary", f"""scale 1;
vertices (({x0} {y0} {z0}) ({x1} {y0} {z0}) ({x1} {y1} {z0}) ({x0} {y1} {z0})
          ({x0} {y0} {z1}) ({x1} {y0} {z1}) ({x1} {y1} {z1}) ({x0} {y1} {z1}));
blocks (hex (0 1 2 3 4 5 6 7) ({' '.join(map(str, p['cells']))}) simpleGrading (1 1 1));
edges ();
boundary (
  inlet  {{ type patch; faces ((0 4 7 3)); }}
  outlet {{ type patch; faces ((1 2 6 5)); }}
  ground {{ type {gtype}; faces ((0 3 2 1)); }}
  sides  {{ type patch; faces ({'' if p['half'] else '(0 1 5 4) '}(3 7 6 2) (4 5 6 7)); }}
  {'mirror { type symmetryPlane; faces ((0 1 5 4)); }' if p['half'] else ''}
);
""")

    def refine(pad, down):
        a, b = lo - pad * sa, hi + pad * sa
        b[0] = hi[0] + down * sa
        return f"min {_vec(a)}; max {_vec(b)};"

    deep, near = p["more"], ""
    if p["focus"] is not None:           # the air around the spot, reaching a bit behind it
        a, b = p["focus"]
        near = f"min {_vec(a - 0.05 * (b - a))}; max {_vec(b + [0.5, 0.05, 0.05] * (b - a))};"
    # Cell size on flat and curved surfaces, as halvings of the largest cell
    level = {m: {"body": (n, n + 2), "bodyspot": (n + deep, n + deep + 1),
                 "bodypart": (n + deep + p.get("part", 0), n + deep + p.get("part", 0) + 1)}.get(m, (n + 2, n + 2)) for m in names}
    w("system/snappyHexMeshDict", "dictionary", f"""
castellatedMesh true; snap true; addLayers true;
geometry {{
  {" ".join(f"{n}.stl {{ type triSurfaceMesh; name {n}; }}" for n in names)}
  near {{ type searchableBox; {refine(0.3, 2.5)} }}
  wake {{ type searchableBox; {refine(1.0, 7.0)} }}
}}
castellatedMeshControls {{
  maxLocalCells 4000000; maxGlobalCells 12000000; minRefinementCells {iters};
  maxLoadUnbalance 0.1; nCellsBetweenLevels 3; resolveFeatureAngle 18;
  allowFreeStandingZoneFaces true;
  features ( {" ".join(f'{{ file "{m}.eMesh"; level {level[m][0] if m in close_up else n}; }}' for m in names)} );
  refinementSurfaces {{ {" ".join(f"{m} {{ level ({level[m][0]} {level[m][1]}); patchInfo {{ type wall; }} }}" for m in names)} }}
  refinementRegions {{
    near {{ mode inside; levels ((1e15 {max(1, n - 2)})); }}
    wake {{ mode inside; levels ((1e15 {max(1, n - 3)})); }}
    {f'focus {{ mode inside; levels ((1e15 {n + deep - 1})); }}' if near else ''}
  }}
  locationInMesh ({x0 + 0.37 * ds * 2 ** n} {y0 + 0.41 * ds * 2 ** n} {z1 - 0.43 * ds * 2 ** n});
  {f"locationsOutsideMesh ({' '.join(_vec(q) for q in inner)}); useLeakClosure true;" if len(inner) else ""}
}}
snapControls {{ nSmoothPatch 3; tolerance 2.0; nSolveIter {25 if p["light"] else 50}; nRelaxIter 5;
  nFeatureSnapIter {5 if p["light"] else 10}; implicitFeatureSnap false; explicitFeatureSnap true; multiRegionFeatureSnap false; }}
addLayersControls {{
  relativeSizes true; layers {{ "(body.*|wheel.*)" {{ nSurfaceLayers {2 if p["light"] else 3}; }} }}
  expansionRatio 1.25; finalLayerThickness 0.45; minThickness 0.08;
  nGrow 0; featureAngle 160; slipFeatureAngle 30; nRelaxIter 3;
  nSmoothSurfaceNormals 1; nSmoothNormals 3; nSmoothThickness 10;
  maxFaceThicknessRatio 0.5; maxThicknessToMedialRatio 0.3; minMedialAxisAngle 90;
  nBufferCellsNoExtrude 0; nLayerIter {12 if p["light"] else 30}; nRelaxedIter {6 if p["light"] else 15};
}}
meshQualityControls {{
  maxNonOrtho 65; maxBoundarySkewness 20; maxInternalSkewness 4; maxConcave 80;
  minVol 1e-30; minTetQuality 1e-15; minArea -1; minTwist 0.02; minDeterminant 0.001;
  minFaceWeight 0.05; minVolRatio 0.01; minTriangleTwist -1; nSmoothScale 4; errorReduction 0.75;
  relaxed {{ maxNonOrtho 75; }}
}}
mergeTolerance 1e-6;
""")
    w("system/surfaceFeatureExtractDict", "dictionary", "".join(f"""
{m}.stl {{ extractionMethod extractFromSurface; includedAngle 145;
  extractFromSurfaceCoeffs {{ includedAngle 145; }} writeObj no; }}
""" for m in names))
    # Air inside a spinning rim is worked out in a frame that turns with the spokes, so they push it along
    if wheels and moving:
        zone = lambda q: 0.5 * (q["r"] + q["rim"]) if q["rim"] else 0.72 * q["r"]
        end = lambda q, s: _vec(np.asarray(q["c"], float) + 0.5 * s * q["w"] * np.asarray(q["axis"], float))
        w("system/topoSetDict", "dictionary", "actions (" + "".join(f"""
{{ name rimSet{k}; type cellSet; action new; source cylinderToCell; p1 {end(q, -1)}; p2 {end(q, 1)}; radius {zone(q):.6g}; }}
{{ name rim{k}; type cellZoneSet; action new; source setToCellZone; set rimSet{k}; }}""" for k, q in enumerate(wheels)) + "\n);\n")
        w("constant/MRFProperties", "dictionary", "".join(f"""
rim{k} {{ cellZone rim{k}; active yes; nonRotatingPatches ({' '.join(['body', *close_up])}); origin {_vec(q['c'])}; axis {_vec(q['axis'])}; omega {-speed / q['r']:.9g}; }}
""" for k, q in enumerate(wheels)))
    w("system/decomposeParDict", "dictionary",
      f"numberOfSubdomains {cores}; method hierarchical;\n"
      f"coeffs {{ n ({max(1, cores // 2)} 1 {2 if cores > 1 else 1}); order xyz; }}\n")

    # Seeds for the airflow lines: a sheet of points just upstream
    m = 0.12 * p["size"].max()
    ys = np.linspace(0.02 * p["size"][1], hi[1] + m, 9) if p["half"] else np.linspace(lo[1] - m, hi[1] + m, 17)
    zs = np.linspace(max(lo[2] - m, 0.02 * p["size"][2] if ground else -1e9), hi[2] + m, 11)
    sx = lo[0] - 0.6 * p["big"]
    seeds = " ".join(f"({sx:.6g} {y:.6g} {z:.6g})" for z in zs for y in ys)
    view = f"({lo[0] - 0.8 * p['big']} {lo[1] - 1.2 * p['big']} {max(z0, lo[2] - 0.8 * p['big'])})" \
           f"({hi[0] + 2.2 * p['big']} {hi[1] + 1.2 * p['big']} {hi[2] + 0.8 * p['big']})"
    zc = (lo[2] + hi[2]) / 2
    air = ""
    if ground:
        xs, yy, zz = air_grid(p)
        spots = " ".join(f"({x:.5g} {y:.5g} {z:.5g})" for y in yy for z in zz for x in xs)
        # As a cloud rather than probes: those can take most of a minute to find their cells
        air = "air { type sets; libs (sampling); writeControl onEnd; fields (U); interpolationScheme cellPoint; setFormat raw; " \
              f"sets {{ grid {{ type cloud; axis xyz; points ({spots}); }} }} }}"
    vtk = "surfaceFormat vtk; formatOptions { vtk { legacy true; format ascii; precision 5; } }"
    w("system/controlDict", "dictionary", f"""
application simpleFoam; startFrom latestTime; startTime 0; stopAt endTime; endTime {iters};
deltaT 1; writeControl timeStep; writeInterval 100000; purgeWrite 1; writeFormat binary;
writePrecision 8; timeFormat general; timePrecision 6; runTimeModifiable false;
functions {{
  forces {{ type forces; libs (forces); patches ("body.*" "wheel.*"); rho rhoInf; rhoInf {rho};
    CofR (0 0 0); writeControl timeStep; writeInterval 1; log false; }}
  {"".join(f"{k} {{ type forces; libs (forces); patches ({m}); rho rhoInf; rhoInf {rho}; CofR (0 0 0); writeControl timeStep; writeInterval 1; log false; }} "
           for k, m in (("spot", " ".join(close_up)), ("piece", "bodypart")) if (close_up if k == "spot" else "bodypart" in close_up))}
  stopper {{ type abort; libs (utilityFunctionObjects); file "<case>/STOP"; action writeNow; }}
  yPlus {{ type yPlus; libs (fieldFunctionObjects); writeFields false; writeControl onEnd; }}
  skin {{ type surfaces; libs (sampling); writeControl onEnd; fields (p); interpolationScheme cellPoint;
    {vtk}
    surfaces {{ body {{ type patch; patches ("body.*" "wheel.*"); interpolate true; triangulate false; }} }} }}
  slices {{ type surfaces; libs (sampling); writeControl onEnd; fields (p U); interpolationScheme cellPoint;
    {vtk}
    surfaces {{
      side {{ type cuttingPlane; planeType pointAndNormal; interpolate true; bounds {view};
        pointAndNormalDict {{ point (0 {(0.02 * ds if p['half'] else 1.3e-4 * p['big'])} 0); normal (0 1 0); }} }}
      top {{ type cuttingPlane; planeType pointAndNormal; interpolate true; bounds {view};
        pointAndNormalDict {{ point (0 0 {zc + 1.3e-4 * p['big']}); normal (0 0 1); }} }}
    }} }}
  lines {{ type streamLine; libs (fieldFunctionObjects); writeControl onEnd; U U; fields (U p);
    direction forward; lifeTime 6000; nSubCycle 4; cloud lines; setFormat vtk;
    formatOptions {{ vtk {{ legacy true; format ascii; precision 5; }} }}
    seedSampleSet {{ type cloud; axis xyz; points ({seeds}); }} }}
  {air}
}}
""")
    w("system/fvSchemes", "dictionary", """
ddtSchemes { default steadyState; }
gradSchemes { default Gauss linear; grad(U) cellLimited Gauss linear 1;
  grad(k) cellLimited Gauss linear 1; grad(omega) cellLimited Gauss linear 1; }
divSchemes { default none;
  div(phi,U) bounded Gauss linearUpwindV grad(U);
  div(phi,k) bounded Gauss upwind; div(phi,omega) bounded Gauss upwind;
  div((nuEff*dev2(T(grad(U))))) Gauss linear; div(div(phi,U)) Gauss linear; }
laplacianSchemes { default Gauss linear limited corrected 0.5; }
interpolationSchemes { default linear; }
snGradSchemes { default limited corrected 0.5; }
wallDist { method meshWave; }
""")
    w("system/fvSolution", "dictionary", """
solvers {
  p { solver GAMG; smoother GaussSeidel; tolerance 1e-7; relTol 0.05; }
  Phi { $p; tolerance 1e-8; relTol 0.01; }
  "(U|k|omega)" { solver smoothSolver; smoother symGaussSeidel; tolerance 1e-8; relTol 0.1; }
}
SIMPLE { nNonOrthogonalCorrectors 0; consistent yes; }
potentialFlow { nNonOrthogonalCorrectors 8; }
relaxationFactors { equations { U 0.85; k 0.7; omega 0.7; } }
""")
    w("constant/transportProperties", "dictionary", f"transportModel Newtonian; nu {MU / rho:.6g};\n")
    w("constant/turbulenceProperties", "dictionary",
      "simulationType RAS; RAS { RASModel kOmegaSST; turbulence on; printCoeffs off; }\n")

    k = 1.5 * (0.005 * speed) ** 2
    om = k / (5 * MU / rho)
    U = f"({speed} 0 0)"
    inc = '#includeEtc "caseDicts/setConstraintTypes"\n'
    floor_u = (f"type fixedValue; value uniform {U};" if moving else "type noSlip;") if ground else "type slip;"
    floor = lambda wall: wall if ground else "type slip;"

    def field(name, cls, dims, val, inlet, outlet, gnd, sides, body, wheel=None):
        w(f"0.orig/{name}", cls, f"""dimensions {dims}; internalField uniform {val};
boundaryField {{
{inc}  inlet {{ {inlet} }} outlet {{ {outlet} }} ground {{ {gnd} }}
  sides {{ {sides} }} "body.*" {{ {body} }}
  {" ".join(f"wheel{k} {{ {wheel(q) if wheel else body} }}" for k, q in enumerate(wheels))}
}}
""")

    fix = lambda val: f"type fixedValue; value uniform {val};"
    out = lambda val: f"type inletOutlet; inletValue uniform {val}; value uniform {val};"
    field("U", "volVectorField", "[0 1 -1 0 0 0 0]", U, fix(U), out("(0 0 0)"),
          floor_u, "type slip;", "type noSlip;",      # wheels roll with the road
          lambda q: f"type rotatingWallVelocity; origin {_vec(q['c'])}; axis {_vec(q['axis'])}; "
                    f"omega {-speed / q['r'] if moving else 0:.9g}; value uniform (0 0 0);")
    field("p", "volScalarField", "[0 2 -2 0 0 0 0]", 0, "type zeroGradient;", fix(0),
          floor("type zeroGradient;"), "type slip;", "type zeroGradient;")
    kw = f"type kqRWallFunction; value uniform {k};"
    field("k", "volScalarField", "[0 2 -2 0 0 0 0]", k, fix(k), out(k), floor(kw), "type slip;", kw)
    ow = f"type omegaWallFunction; blending binomial; n 2; value uniform {om};"
    field("omega", "volScalarField", "[0 0 -1 0 0 0 0]", om, fix(om), out(om), floor(ow), "type slip;", ow)
    nw = "type nutUSpaldingWallFunction; value uniform 0;"
    calc = "type calculated; value uniform 0;"
    field("nut", "volScalarField", "[0 2 -1 0 0 0 0]", 0, calc, calc, floor(nw), calc, nw)


# ---------------------------------------------------------------- results

def read_forces(case: Path, half=False, of="forces"):
    """Force and moment history: step, total xyz, pressure part xyz, moment xyz.
    half: turn one side's numbers into the whole model's."""
    def load(name):
        fs = sorted((case / "postProcessing" / of).glob(f"*/{name}.dat"))
        if not fs:
            return np.zeros((0, 10))
        rows = []
        for line in fs[-1].read_text(errors="ignore").splitlines():
            if line and line[0] != "#":
                try:
                    r = [float(x) for x in re.sub(r"[()]", " ", line).split()]
                except ValueError:
                    continue
                if len(r) >= 10:
                    rows.append(r[:10])
        return np.array(rows).reshape(-1, 10)
    a, m = load("force"), load("moment")
    n = min(len(a), len(m))
    r = np.hstack([a[:n, :7], m[:n, 1:4]])
    if half:
        r[:, 1:] *= [2, 0, 2, 2, 0, 2, 0, 2, 0]
    return r


def settled(drag, lift, scale):
    """True once drag and lift have stopped drifting."""
    n = len(drag)
    if n < 140:
        return False
    w = 40
    a = [np.mean(drag[n - w * (i + 1): n - w * i]) for i in range(3)]
    b = [np.mean(lift[n - w * (i + 1): n - w * i]) for i in range(3)]
    ref = max(abs(a[0]), 1e-12)
    return np.ptp(a) < 0.006 * ref and np.ptp(b) < max(0.01 * abs(b[0]), 0.01 * ref, 1e-4 * scale)


def read_vtk(path: Path):
    """Legacy ASCII VTK polydata: points, polygons or lines, and point fields."""
    t = path.read_text(errors="ignore").split()
    i, n = 0, len(t)
    out = {"points": np.zeros((0, 3)), "polys": [], "lines": [], "fields": {}}
    npts = 0
    nums = lambda a, c: np.array(t[a: a + c], dtype=np.float64)

    def cells(i):
        cnt = int(t[i + 1])
        tot = int(t[i + 2])
        i += 3
        if t[i] == "OFFSETS":            # VTK 5 layout
            off = np.array(t[i + 2: i + 2 + cnt], dtype=np.int64)
            i += 2 + cnt
            con = np.array(t[i + 2: i + 2 + tot], dtype=np.int64)
            return [con[a:b] for a, b in zip(off[:-1], off[1:])], i + 2 + tot
        raw = np.array(t[i: i + tot], dtype=np.int64)
        res, k = [], 0
        for _ in range(cnt):
            res.append(raw[k + 1: k + 1 + raw[k]])
            k += raw[k] + 1
        return res, i + tot

    where = None
    while i < n:
        w = t[i]
        if w == "POINTS":
            npts = int(t[i + 1])
            out["points"] = nums(i + 3, 3 * npts).reshape(-1, 3)
            i += 3 + 3 * npts
        elif w in ("POLYGONS", "LINES"):
            out["polys" if w == "POLYGONS" else "lines"], i = cells(i)
        elif w in ("POINT_DATA", "CELL_DATA"):
            where = w
            i += 2
        elif w == "FIELD":
            m = int(t[i + 2])
            i += 3
            for _ in range(m):
                name, nc, nt = t[i], int(t[i + 1]), int(t[i + 2])
                if where == "POINT_DATA":
                    a = nums(i + 4, nc * nt)
                    out["fields"][name] = a.reshape(-1, nc) if nc > 1 else a
                i += 4 + nc * nt
        else:
            i += 1
    return out


def _tris(polys):
    return np.array([(p[0], p[k], p[k + 1]) for p in polys for k in range(1, len(p) - 1)],
                    dtype=np.uint32).reshape(-1, 3)


def _latest(case, func, name):
    fs = list((case / "postProcessing" / func).glob(f"*/{name}"))
    return max(fs, key=lambda q: float(q.parent.name)) if fs else None


def export_view(case: Path, out: Path, speed, half=False, air=None):
    """Pack the 3D results into one binary file for the viewer."""
    q = 0.5 * speed ** 2
    head, blobs, pos = {}, [], 0

    def add(key, arr, dtype):
        nonlocal pos
        b = np.ascontiguousarray(arr, dtype=dtype).tobytes()
        head[key] = {"offset": pos, "length": int(np.size(arr)), "type": dtype}
        blobs.append(b)
        pos += len(b)

    def both(pts, tri, *fields):
        """Add the mirrored half back on."""
        if not half:
            return (pts, tri, *fields)
        return (np.concatenate([pts, pts * [1, -1, 1]]), np.concatenate([tri, tri[:, ::-1] + len(pts)]),
                *(np.concatenate([a, a]) for a in fields))

    s = _latest(case, "skin", "body.vtk")
    if s:
        d = read_vtk(s)
        pts, tri, pr = both(d["points"], _tris(d["polys"]), d["fields"]["p"])
        add("body_pos", pts, "float32")
        add("body_idx", tri, "uint32")
        add("body_cp", pr / q, "float32")
    for name in ("side", "top"):
        s = _latest(case, "slices", name + ".vtk")
        if s:
            d = read_vtk(s)
            pts, tri, sp = d["points"], _tris(d["polys"]), np.linalg.norm(d["fields"]["U"], axis=1)
            if name == "top":
                pts, tri, sp = both(pts, tri, sp)
            add(name + "_pos", pts, "float32")
            add(name + "_idx", tri, "uint32")
            add(name + "_u", sp / speed, "float32")
    fs = list((case / "postProcessing").glob("**/lines/**/*.vtk")) or \
        list((case / "postProcessing").glob("**/*track*.vtk"))
    if fs:
        d = read_vtk(fs[-1])
        P, uu = d["points"], d["fields"].get("U")
        pts, u, start = [], [], [0]
        for ln in d["lines"]:
            if len(ln) < 4:
                continue
            ln = ln[:: max(1, len(ln) // 220)]
            for flip in ([1, 1, 1], [1, -1, 1])[: 2 if half else 1]:
                pts.append(P[ln] * flip)
                u.append(np.linalg.norm(uu[ln], axis=1) / speed)
                start.append(start[-1] + len(ln))
        if pts:
            add("line_pos", np.concatenate(pts), "float32")
            add("line_u", np.concatenate(u), "float32")
            add("line_start", start, "uint32")
    s = _latest(case, "air", "grid_U.xy") if air else None
    if s:
        xs, ys, zs = air
        d = np.loadtxt(s, ndmin=2)            # x y z, then the wind there. Points inside the car are missing
        u = np.full((len(ys), len(zs), len(xs), 3), np.nan)
        at = [np.abs(d[:, k, None] - np.asarray(g)).argmin(1) for k, g in ((1, ys), (2, zs), (0, xs))]
        u[tuple(at)] = d[:, 3:6] / speed
        u[np.abs(u).max(-1) > 1e3] = np.nan
        add("air_grid", [len(xs), len(ys), len(zs), xs[0], zs[0], xs[1] - xs[0]], "float32")
        add("air_y", ys, "float32")
        add("air_ux", u[..., 0], "float32")
        add("air_uz", u[..., 2], "float32")
    h = json.dumps(head).encode()
    h += b" " * (-(len(h) + 4) % 4)
    with open(out, "wb") as fh:
        fh.write(np.uint32(len(h)).tobytes() + h)
        for b in blobs:
            fh.write(b)


# ---------------------------------------------------------------- run

class Run:
    """One test. Call execute() from a worker thread; read status from any thread."""

    def __init__(self, folder: Path, v, f, params, cores=CORES, parts=()):
        """parts: separate parts on the model, each as points, triangles and where it goes (see place_part)."""
        self.dir = Path(folder)
        self.case = self.dir / "case"
        self.v, self.f, self.params, self.cores, self.parts = v, f, params, cores, parts
        self.stage, self.progress, self.history = "Waiting", 0.0, []
        self._proc = None
        self._cancel = threading.Event()
        self._finish = threading.Event()

    def cancel(self):
        self._cancel.set()
        self._kill()

    def finish_early(self):
        """Stop iterating and report what we have."""
        self._finish.set()

    def _kill(self):
        p = self._proc
        if p and p.poll() is None:
            subprocess.run(["taskkill", "/T", "/F", "/PID", str(p.pid)],
                           capture_output=True, creationflags=subprocess.CREATE_NO_WINDOW)

    def _sh(self, app, *args, parallel=False, tick=None):
        if self._cancel.is_set():
            raise Cancelled()
        exe = str(BIN / f"{app}.exe")
        cmd = [exe, *args]
        if parallel and self.cores > 1:
            cmd = [str(MPI / "mpiexec.exe"), "-n", str(self.cores), exe, "-parallel", *args]
        log = self.case / f"log.{app}"
        with open(log, "wb") as fh:
            self._proc = subprocess.Popen(cmd, cwd=self.case, env=_env(), stdout=fh,
                                          stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL,
                                          creationflags=subprocess.CREATE_NO_WINDOW
                                          | subprocess.BELOW_NORMAL_PRIORITY_CLASS)
            while self._proc.poll() is None:
                time.sleep(0.25)
                if tick:
                    tick()
                if self._cancel.is_set():
                    self._kill()
        if self._cancel.is_set():
            raise Cancelled()
        if self._proc.returncode != 0:
            tail = log.read_text(errors="ignore")[-1500:]
            raise SimError(f"{app} stopped with an error (code {self._proc.returncode}).\n{tail}")
        return log

    def execute(self):
        P = self.params
        t0 = time.time()
        speed = float(P["speed"])
        rho = float(P.get("density") or RHO)
        ground = bool(P.get("ground"))
        self.stage, self.progress = "Setting up the tunnel", 0.02
        shutil.rmtree(self.case, ignore_errors=True)
        v = place(self.v, self.f, P["scale"], P["rotation"], ground, float(P.get("clearance", 0)))
        q = P.get("quality", "standard")
        f = self.f
        wheels, part, own = [dict(w) for w in P.get("wheels") or []], np.full(len(f), -1), bool(P.get("wheels_own"))
        half = is_symmetric(v, f) and float(P.get("yaw") or 0) == 0
        extra = None             # separate parts, all together
        for pv, pf, place_at in self.parts:
            pv, pf = place_part(pv, pf, place_at)
            extra = (pv, pf) if extra is None else (np.concatenate([extra[0], pv]), np.concatenate([extra[1], pf + len(extra[0])]))
        if extra:
            if ground and extra[0][:, 2].min() < 0:
                raise SimError("Part of what you added is below the road. Raise it and try again.")
            half = half and is_symmetric(*extra)
        inner = [] if geo.is_clean(v, f) else geo.hollows(v, f, half)
        if extra and not geo.is_clean(*extra):
            inner = [*inner, *geo.hollows(*extra, half)]
        if own:
            for k, w in enumerate(wheels):
                part[wheel_faces(v, f, w)] = k
        else:
            for k, w in enumerate(wheels):
                a, b = wheel_mesh(w)
                f = np.concatenate([f, b + len(v)])
                v = np.concatenate([v, a])
                part = np.concatenate([part, np.full(len(b), k)])
        keep = [k for k in range(len(wheels)) if (part == k).any()]
        if half:                 # the other side's wheels are mirror images
            keep = [k for k in keep if wheels[k]["c"][1] > 0]
        focus = P.get("focus")
        if focus:
            focus = np.array([focus["min"], focus["max"]], float)
        if extra:                # the detail goes to the parts
            a, b = extra[0].min(0), extra[0].max(0)
            pad = 0.02 * (b - a).max()
            focus = np.array([a - pad, b + pad]) if focus is None else np.array([np.minimum(focus[0], a - pad), np.maximum(focus[1], b + pad)])
        if focus is not None:
            if half:             # look at the side that's there
                y = np.abs(focus[:, 1])
                focus[:, 1] = [0 if focus[0, 1] < 0 < focus[1, 1] else y.min(), y.max()]
        p = plan(v, f, q, ground, half, focus)
        sunk = 0
        if ground and v[:, 2].min() < p["ds"] * 0.5:
            sunk = p["ds"] * 0.3
            v[:, 2] -= p["ds"] * 0.3      # press contact patches into the floor
            inner = [q - [0, 0, p["ds"] * 0.3] for q in inner]
            for w in wheels:
                w["c"] = [*w["c"][:2], w["c"][2] - p["ds"] * 0.3]
            p = plan(v, f, q, ground, half, focus)
        # Wheels that aren't kept have no patch of their own, so number the rest in order
        order = {k: i for i, k in enumerate(keep)}
        there = np.isin(part, [-1, *keep])
        case_f, part = f[there], np.array([order.get(k, -1) for k in part[there].tolist()])
        wheels = [wheels[k] for k in keep]
        if focus is not None:
            v, case_f, src, inside = geo.carve(v, case_f, *(focus if not half or focus[0, 1] else focus - [[0, 1e9, 0], [0, 0, 0]]))
            part = part[src]
            part[inside & (part < 0)] = len(wheels)
        if extra:                # the tunnel and the cells are chosen without it, so tests with it in other spots compare fairly
            pv, pf = extra[0] - [0, 0, sunk], extra[1]
            # About 40 cells along a wing, front to back, gets its lift right to 3%
            deep = min(np.sort(np.ptp(a, axis=0))[1] for a in (place_part(*q)[0] for q in self.parts))
            p["part"] = int(np.clip(round(math.log2(p["ds"] / 2 ** p["more"] * 40 / max(deep, 1e-9))), 0, 2))
            v, case_f, part = np.concatenate([v, pv]), np.concatenate([case_f, pf + len(v)]), np.concatenate([part, np.full(len(pf), len(wheels) + 1)])
            p["area"], p["planform"] = geo.frontal_area(v, case_f), geo.frontal_area(v[:, [2, 0, 1]], case_f)
        spot = bool((part >= len(wheels)).any()) and focus is not None
        iters = QUALITY[q]["iters"]
        write_case(self.case, v, case_f, p, speed, ground, bool(P.get("moving_ground", True)),
                   iters, self.cores, rho, wheels, part, inner)

        self.stage, self.progress = "Building the air mesh", 0.05
        self._sh("blockMesh")
        self._sh("surfaceFeatureExtract")
        par = self.cores > 1
        if par:
            self._sh("decomposePar", "-force")
        mesh_t = time.time()
        self._sh("snappyHexMesh", "-overwrite", parallel=True,
                 tick=lambda: setattr(self, "progress",
                                      min(0.38, 0.06 + 0.32 * (1 - math.exp(-(time.time() - mesh_t) / 40)))))
        txt = (self.case / "log.snappyHexMesh").read_text(errors="ignore")
        m = re.findall(r"cells:\s*(\d+)", txt)
        cells = int(m[-1]) if m else 0
        if (self.case / "system/topoSetDict").exists():
            self._sh("topoSet", parallel=True)
        for d in (sorted(self.case.glob("processor*")) if par else [self.case]):
            shutil.copytree(self.case / "0.orig", d / "0", dirs_exist_ok=True)

        self._sh("renumberMesh", "-overwrite", parallel=True)       # neighbours close together in memory: quicker steps
        self.stage, self.progress = "Starting the wind", 0.4
        self._sh("potentialFoam", "-writephi", parallel=True)
        self.stage = "Blowing air"
        qA = 0.5 * rho * speed ** 2 * p["area"]
        state = {"t": 0.0, "stop": False}

        def tick():
            if time.time() - state["t"] < 1.0:
                return
            state["t"] = time.time()
            r = read_forces(self.case, half)
            if len(r) == 0:
                return
            self.history = (r[:, 1] / qA).tolist()
            self.progress = 0.42 + 0.54 * min(1, len(r) / iters)
            if not state["stop"] and (settled(r[:, 1], r[:, 3], qA)
                                      or (self._finish.is_set() and len(r) > 40)):
                (self.case / "STOP").write_text("")
                state["stop"] = True

        self._sh("simpleFoam", parallel=True, tick=tick)
        self.stage, self.progress = "Collecting results", 0.97
        r = read_forces(self.case, half)
        if len(r) < 20 or not np.isfinite(r[-20:]).all():
            raise SimError("The simulation became unstable, so there's no trustworthy result. "
                           "Try the Fine quality setting, or check the model for very thin or stray parts.")
        self.history = (r[:, 1] / qA).tolist()
        n = max(20, min(120, int(len(r) * 0.35)))
        last = r[-n:]
        mean = last.mean(0)
        wob = float(last[:, 1].std())
        drag, lift = float(mean[1]), float(mean[3])
        ylog = (self.case / "log.simpleFoam").read_text(errors="ignore")
        yp = re.findall(r"patch body y\+ : min = (\S+), max = (\S+), average = ([\d.eE+-]+)", ylog)
        res = {
            "drag_n": drag, "side_n": float(mean[2]), "lift_n": lift,
            "drag_pressure_n": float(mean[4]), "drag_friction_n": drag - float(mean[4]),
            "pitch_moment_nm": float(mean[8]),
            "frontal_area": p["area"], "top_area": p["planform"],
            "cd": drag / qA, "cl": lift / qA, "cd_wobble": wob / qA, "cl_wobble": float(last[:, 3].std()) / qA,
            "power_w": drag * speed,
            "steady": bool(settled(r[:, 1], r[:, 3], qA)), "steps": len(r),
            "size": p["size"].tolist(), "cells": cells, "half": half, "surface_cell": p["ds"],
            "y_plus": float(yp[-1][2]) if yp else None,
            "reynolds": speed * float(p["size"][0]) * rho / MU,
            "box": list(p["box"]), "history": [round(x, 5) for x in self.history],
        }
        if spot:
            s = read_forces(self.case, half and focus[0, 1] == 0, "spot")[-n:]
            res["spot_drag_n"], res["spot_lift_n"] = float(s[:, 1].mean()), float(s[:, 3].mean())
            res["spot_drag_wobble"], res["spot_lift_wobble"] = float(s[:, 1].std()), float(s[:, 3].std())
            res["spot_last"] = [float(s[-1, 1]), float(s[-1, 3])]
        if extra:
            s = read_forces(self.case, half, "piece")[-n:]
            if not len(s):
                raise SimError("The part you added is completely inside the model, so no air reaches it.")
            res["part_drag_n"], res["part_lift_n"] = float(s[:, 1].mean()), float(s[:, 3].mean())
            res["part_drag_wobble"], res["part_lift_wobble"] = float(s[:, 1].std()), float(s[:, 3].std())
            res["part_size"] = (extra[0].max(0) - extra[0].min(0)).tolist()
        if focus is not None:
            res["spot_cell"] = p["ds"] / 2 ** p["more"]
        export_view(self.case, self.dir / "view.bin", speed, half, air_grid(p) if ground else None)
        res["seconds"] = round(time.time() - t0, 1)
        (self.dir / "result.json").write_text(json.dumps(res))
        # The raw solver files are large and nothing uses them afterwards
        for d in list(self.case.glob("processor*")) + [self.case / "constant", self.case / "postProcessing"]:
            shutil.rmtree(d, ignore_errors=True)
        self.stage, self.progress = "Done", 1.0
        return res
