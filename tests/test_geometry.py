"""Import and repair checks on shapes whose answers are known. Run: python tests/test_geometry.py [group ...]"""
import os
import sys
import tempfile

import numpy as np
import trimesh

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "app"))
import geometry as g  # noqa: E402

fails = 0


def check(name, got, want, tol):
    global fails
    ok = abs(got - want) <= tol * abs(want)
    fails += not ok
    print(f"{'ok  ' if ok else 'FAIL'} {name}: {got:.4g} (expected {want:.4g} +/-{tol:.0%})")


def truth(name, ok):
    global fails
    fails += not ok
    print(f"{'ok  ' if ok else 'FAIL'} {name}")


def prep(mesh, ext=".stl", **kw):
    with tempfile.TemporaryDirectory() as t:
        p = os.path.join(t, "m" + ext)
        mesh.export(p)
        return g.prepare(p, **kw)


sph = trimesh.creation.icosphere(5, 50.0)
box = trimesh.creation.box((100, 60, 40))
V = 4 / 3 * np.pi * 50 ** 3


def direct():
    v, f, r = prep(sph)
    truth("clean sphere used directly", not r["wrapped"] and r["sealed"])
    check("clean sphere volume", g.volume(v, f), V, 0.005)
    check("sphere frontal area", g.frontal_area(v, f), np.pi * 2500, 0.004)
    check("box frontal area", g.frontal_area(box.vertices, box.faces), 2400, 0.004)


def wrap():
    v, f, r = prep(sph, mode="wrap")
    truth("wrapped sphere sealed", r["sealed"])
    check("wrapped sphere volume", g.volume(v, f), V, 0.01)

    v, f, r = prep(box, mode="wrap")
    check("wrapped box volume", g.volume(v, f), 240000, 0.01)

    flipped = sph.copy()
    flipped.invert()
    v, f, r = prep(flipped)
    check("inside-out sphere volume", g.volume(v, f), V, 0.005)


def holes():
    keep = np.ones(len(sph.faces), bool)
    keep[np.random.default_rng(1).choice(len(keep), len(keep) // 50, replace=False)] = False
    holes = trimesh.Trimesh(sph.vertices, sph.faces[keep], process=False)
    v, f, r = prep(holes, fill=True)
    truth("sphere with 2% of faces missing gets patched, not rebuilt", r["filled"] and r["sealed"] and not r["wrapped"])
    v2, f2, r2 = prep(holes)
    truth("  and is left alone unless asked", len(f2) == len(holes.faces) and r2["openings"] and not r2["sealed"])
    check("  volume", g.volume(v, f), V, 0.02)


def mixed():
    half = trimesh.util.concatenate([box, trimesh.creation.box((40, 40, 40)).apply_translation((45, 0, 0))])
    hf = half.faces.copy()
    hf[len(box.faces):] = hf[len(box.faces):, ::-1]
    v, f, r = prep(trimesh.Trimesh(half.vertices, hf, process=False), mode="wrap")
    check("overlapping boxes, one inside out, volume", g.volume(v, f), 240000 + 15 * 1600, 0.02)


def shell():
    shell = trimesh.creation.box((400, 170, 120))
    tri = shell.triangles
    nobottom = tri[~(np.abs(shell.face_normals[:, 2] + 1) < 1e-6)]
    sub = trimesh.Trimesh(**trimesh.triangles.to_kwargs(nobottom)).subdivide_to_size(8)
    v, f, r = prep(sub, fill=True)
    truth("open-bottomed car-like shell sealed", r["sealed"] and not r["wrapped"])
    vol = g.volume(v, f) / (400 * 170 * 120)
    truth(f"  filled in rather than left hollow ({vol:.0%} of the full box)", 0.6 < vol < 1.05)
    check("  frontal area", g.frontal_area(v, f), 170 * 120, 0.03)


def plate():
    plate = trimesh.creation.box((1, 100, 60))
    v, f, r = prep(plate, mode="wrap")
    check("1 mm plate survives wrapping, frontal area", g.frontal_area(v, f), 6000, 0.03)


def formats():
    for ext in (".obj", ".ply", ".glb", ".3mf", ".off"):
        v, f, r = prep(box, ext)
        check(f"{ext} import", g.volume(v, f), 240000, 0.001)

    with tempfile.TemporaryDirectory() as t:
        p = os.path.join(t, "a.stl")
        open(p, "w").write(trimesh.exchange.stl.export_stl_ascii(box))
        v, f, r = g.prepare(p)
        check("ASCII STL import", g.volume(v, f), 240000, 0.001)
        open(p, "wb").write(b"solid nothing\nendsolid")
        try:
            g.prepare(p)
            truth("empty STL refused", False)
        except g.GeometryError as e:
            truth(f"empty STL refused: {e}", True)


def floor():
    shell = trimesh.creation.box((400, 170, 120))
    keep = np.abs(shell.face_normals[:, 2]) < 0.5       # sides only: no roof, no floor
    sub = trimesh.Trimesh(**trimesh.triangles.to_kwargs(shell.triangles[keep])).subdivide_to_size(8)
    v, f, r = prep(sub, floor=(2, 1), strong=True)
    truth("tube with no roof or floor sealed", r["sealed"])
    vol = g.volume(v, f) / (400 * 170 * 120)
    truth(f"  floor closes the hole ({vol:.0%} of the full box)", vol > 0.75)


def panels():
    """Game-style model: loose panels, small gaps, random normals, no thickness."""
    import samples
    car = samples.car()
    rng = np.random.default_rng(3)
    parts = []
    for group in car.facets:
        t = car.triangles[group]
        c = t.reshape(-1, 3).mean(0)
        t = c + (t - c) * 0.997                     # gaps along every seam
        if rng.random() < 0.5:
            t = t[:, ::-1]
        parts.append(t)
    soup = trimesh.Trimesh(**trimesh.triangles.to_kwargs(np.concatenate(parts)))
    v, f, r = prep(soup)
    truth("loose-panel car keeps its own surface", not r["wrapped"] and len(f) == len(soup.faces))
    v, f, r = prep(soup, mode="wrap")
    truth("loose-panel car gets rebuilt and sealed", r["wrapped"] and r["sealed"])
    check("  volume", g.volume(v, f), car.volume, 0.04)
    check("  frontal area", g.frontal_area(v, f), g.frontal_area(car.vertices, car.faces), 0.02)


def duct():
    """A real opening must stay open."""
    tube = trimesh.creation.annulus(8, 12, 200)
    v, f, r = prep(tube, mode="wrap")
    check("open pipe stays open, volume", g.volume(v, f), np.pi * (144 - 64) * 200, 0.04)


def within(tri, p):
    """True if a closed surface goes all the way round a point (its solid angle there is a full sphere)."""
    a, b, c = (tri[:, k] - p for k in range(3))
    A, B, C = (np.linalg.norm(x, axis=1) for x in (a, b, c))
    top = (a * np.cross(b, c)).sum(1)
    low = A * B * C + (a * b).sum(1) * C + (b * c).sum(1) * A + (c * a).sum(1) * B
    return abs(2 * np.arctan2(top, low).sum()) > 2 * np.pi


def inside():
    """Points for the drag test to keep air away from: behind thin seams, but never behind a real opening."""
    import samples
    car = samples.car()
    gap = np.concatenate([(lambda t: t.reshape(-1, 3).mean(0) + (t - t.reshape(-1, 3).mean(0)) * 0.997)(car.triangles[k]) for k in car.facets])
    v, f = g.index_mesh(gap, 1e-9)
    q = g.hollows(v, f)
    truth("inside of a loose-panel car is found", len(q) >= 1 and all(within(car.triangles, p) for p in q))
    q = g.hollows(v, f, half=True)
    truth("  and on the simulated side when halved", len(q) >= 1 and all(p[1] > 0 for p in q))
    up = box.triangles[box.face_normals[:, 2] > -0.5]          # box without a bottom
    truth("a missing underside stays open", g.hollows(*g.index_mesh(up, 1e-9)) == [])


def carve():
    """Cutting out a box must not change the shape."""
    import samples
    car = samples.car()
    v0, f0 = np.array(car.vertices), np.array(car.faces)
    lo, hi = np.array([1.2, -0.5, 0.3]), np.array([1.9, 0.4, 1.1])
    v, f, src, there = g.carve(v0, f0, lo, hi)
    tri = lambda v, f: np.linalg.norm(np.cross(v[f[:, 1]] - v[f[:, 0]], v[f[:, 2]] - v[f[:, 0]]), axis=1) / 2
    A = tri(v, f)
    check("carved car keeps its area", A.sum(), car.area, 1e-6)
    check("  and its volume", trimesh.Trimesh(v, f, process=False).volume, car.volume, 1e-6)
    truth("  and still has no gaps", trimesh.Trimesh(v, f, process=False).is_watertight)
    truth("  every piece came from the right triangle", np.allclose(np.bincount(src, A, len(f0)), tri(v0, f0)))
    p = v[f]
    truth("  nothing sticks out of the box", there.any() and (p[there] > lo - 1e-6).all() and (p[there] < hi + 1e-6).all())


GROUPS = [direct, wrap, holes, mixed, shell, plate, formats, floor, panels, duct, inside, carve]
want = sys.argv[1:]          # run only the named groups, or all of them
for fn in GROUPS:
    if not want or fn.__name__ in want:
        fn()

print("\nFAILED" if fails else "\nALL PASSED", fails or "")
sys.exit(bool(fails))
