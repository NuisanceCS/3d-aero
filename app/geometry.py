"""Model import and repair.

Any mesh goes in (huge scans, open shells, mixed-up normals, CAD files). By
default its own surface is kept, openings and all, and only thinned out if it
has more triangles than anyone can use. Two things happen only when asked for:

"Fill" patches the openings and leaves the rest of the surface alone.
"Wrap" is for broken meshes: a signed distance field is built on a grid and a new
sealed surface is extracted from it, which softens fine detail. Inside/outside comes from the generalized winding number,
which gives a sensible answer even when the mesh has holes or no underside.
"""
from __future__ import annotations

import os
import re

import numpy as np
from scipy import fft as sfft
from scipy import ndimage
from scipy.spatial import cKDTree

SUPPORTED = (".stl", ".obj", ".ply", ".glb", ".gltf", ".3mf", ".off", ".step", ".stp")
MAX_DIRECT_FACES = 1_000_000   # a bigger mesh is thinned to this, about half a millimetre off on a car
TARGET_FACES = 300_000
CPU = max(1, (os.cpu_count() or 2) // 2)


class GeometryError(Exception):
    """A problem with the model that the user can act on."""


def _quiet(_msg, _frac=None):
    pass


# ---------------------------------------------------------------- loading

def _load_stl(path):
    """Returns triangle corners, shape (n, 3, 3)."""
    size = os.path.getsize(path)
    if size >= 84:
        with open(path, "rb") as f:
            head = f.read(84)
        n = int.from_bytes(head[80:84], "little")
        body = size - 84
        looks_ascii = head[:5].lower() == b"solid"
        # Some exporters write a wrong count or trailing bytes; trust the size.
        if n and (body == n * 50 or (not looks_ascii and body >= 50)):
            n = min(n, body // 50)
            rec = np.dtype([("n", "<f4", 3), ("v", "<f4", (3, 3)), ("a", "<u2")])
            data = np.memmap(path, dtype=rec, mode="r", offset=84, shape=(n,))
            return np.array(data["v"], dtype=np.float32)
    with open(path, "rb") as f:
        text = f.read()
    nums = re.findall(rb"vertex\s+(\S+)\s+(\S+)\s+(\S+)", text)
    if len(nums) < 3:
        raise GeometryError("This STL file has no triangles in it.")
    v = np.array(nums, dtype="S32").astype(np.float64).astype(np.float32)
    return v[: len(v) // 3 * 3].reshape(-1, 3, 3)


def _load_obj(path):
    """Positions and faces only. Much lighter than a full OBJ reader."""
    verts, faces = [], []
    with open(path, "rb") as f:
        for line in f:
            if line[:2] == b"v ":
                p = line.split()
                verts.append((float(p[1]), float(p[2]), float(p[3])))
            elif line[:2] == b"f ":
                idx = []
                for tok in line.split()[1:]:
                    i = int(tok.split(b"/", 1)[0])
                    idx.append(i - 1 if i > 0 else len(verts) + i)
                for k in range(1, len(idx) - 1):
                    faces.append((idx[0], idx[k], idx[k + 1]))
    if not faces:
        raise GeometryError("This OBJ file has no faces in it.")
    v = np.array(verts, dtype=np.float32)
    f = np.array(faces, dtype=np.int64)
    if f.min() < 0 or f.max() >= len(v):
        raise GeometryError("This OBJ file is damaged: some faces point at missing points.")
    return v[f]


def load_triangles(path):
    """Returns (triangle corners, unit scale to metres or None if unknown)."""
    ext = os.path.splitext(path)[1].lower()
    if ext not in SUPPORTED:
        raise GeometryError(f"{ext or 'This file type'} isn't supported. Use one of: "
                            + ", ".join(e[1:].upper() for e in SUPPORTED))
    unit = None
    if ext == ".stl":
        tri = _load_stl(path)
    elif ext == ".obj":
        tri = _load_obj(path)
    else:
        import trimesh
        if ext in (".step", ".stp"):
            import tempfile
            import cascadio
            with tempfile.TemporaryDirectory() as tmp:
                out = os.path.join(tmp, "m.glb")
                cascadio.step_to_glb(path, out, 0.05, 0.3)
                if not os.path.exists(out) or os.path.getsize(out) == 0:
                    raise GeometryError("That STEP file couldn't be read.")
                scene = trimesh.load(out, force="scene")
            unit = 1.0
        else:
            scene = trimesh.load(path, force="scene")
            if ext in (".glb", ".gltf"):
                unit = 1.0
            elif ext == ".3mf":
                unit = 0.001
        mesh = scene.to_geometry() if hasattr(scene, "to_geometry") else scene.dump(concatenate=True)
        if not hasattr(mesh, "faces") or len(mesh.faces) == 0:
            raise GeometryError("There's no solid geometry in this file.")
        tri = np.asarray(mesh.vertices, dtype=np.float32)[np.asarray(mesh.faces)]
    tri = tri[np.isfinite(tri).all(axis=(1, 2))]
    if len(tri) == 0:
        raise GeometryError("There are no usable triangles in this file.")
    return tri, unit


def guess_unit(size, unit):
    """STL and OBJ files carry no units, so guess from the size."""
    if unit is not None:
        return unit
    return 0.001 if float(np.max(size)) > 12 else 1.0


# ---------------------------------------------------------------- basic mesh work

def index_mesh(tri, tol):
    """Merge corners closer than tol, drop collapsed and duplicate faces."""
    pts = tri.reshape(-1, 3)
    lo = pts.min(axis=0)
    q = np.rint((pts - lo) / tol).astype(np.int64)
    n = q.max(axis=0) + 1
    key = (q[:, 0] * n[1] + q[:, 1]) * n[2] + q[:, 2]
    _, first, inv = np.unique(key, return_index=True, return_inverse=True)
    v = pts[first].astype(np.float64)
    f = inv.reshape(-1, 3)
    ok = (f[:, 0] != f[:, 1]) & (f[:, 1] != f[:, 2]) & (f[:, 2] != f[:, 0])
    f = f[ok]
    _, keep = np.unique(np.sort(f, axis=1), axis=0, return_index=True)
    return v, f[np.sort(keep)]


def simplify(v, f, target):
    if len(f) <= target:
        return v, f
    import fast_simplification
    vv, ff = fast_simplification.simplify(
        v.astype(np.float32), f.astype(np.int32), target_reduction=1 - target / len(f))
    return np.asarray(vv, np.float64), np.asarray(ff, np.int64)


def is_clean(v, f):
    """Watertight with consistent winding: each directed edge once, with its opposite."""
    n = len(v)
    a = f[:, [0, 1, 2]].ravel()
    b = f[:, [1, 2, 0]].ravel()
    fwd = np.sort(a * n + b)
    rev = np.sort(b * n + a)
    return len(fwd) > 0 and np.array_equal(fwd, rev) and not np.any(fwd[1:] == fwd[:-1])


def volume(v, f):
    a, b, c = v[f[:, 0]], v[f[:, 1]], v[f[:, 2]]
    return float(np.einsum("ij,ij->", a, np.cross(b, c)) / 6)


def face_components(v, f):
    from scipy.sparse import coo_matrix
    from scipy.sparse.csgraph import connected_components
    i = np.concatenate([f[:, 0], f[:, 1]])
    j = np.concatenate([f[:, 1], f[:, 2]])
    g = coo_matrix((np.ones(len(i), np.int8), (i, j)), shape=(len(v), len(v)))
    _, lab = connected_components(g, directed=False)
    _, comp = np.unique(lab[f[:, 0]], return_inverse=True)
    return comp


def drop_specks(v, f, frac=0.01):
    """Remove loose fragments (scan noise) smaller than frac of the model."""
    comp = face_components(v, f)
    n = comp.max() + 1
    if n == 1:
        return f, 0
    lo = np.full((n, 3), np.inf)
    hi = np.full((n, 3), -np.inf)
    for k in range(3):
        np.minimum.at(lo, comp, v[f[:, k]])
        np.maximum.at(hi, comp, v[f[:, k]])
    ext = np.linalg.norm(hi - lo, axis=1)
    keep = ext >= frac * np.linalg.norm(v.max(0) - v.min(0))
    if not keep.any():
        return f, 0
    return f[keep[comp]], int((~keep).sum())


# ---------------------------------------------------------------- wrap

def _sample(v, f, step):
    """Points covering every triangle no further than ~step apart.
    Rows run parallel to the longest edge, so slivers stay cheap."""
    p = v[f]
    e = np.stack([np.linalg.norm(p[:, (k + 1) % 3] - p[:, k], axis=1) for k in range(3)], 1)
    k = e.argmax(1)
    r = np.arange(len(f))
    A, B, C = p[r, k], p[r, (k + 1) % 3], p[r, (k + 2) % 3]
    L = e[r, k]
    area2 = np.linalg.norm(np.cross(B - A, C - A), axis=1)
    h = area2 / np.maximum(L, 1e-30)
    rows = np.ceil(h / step).astype(np.int64) + 1
    ti = np.repeat(r, rows)
    start = np.cumsum(rows) - rows
    j = np.arange(len(ti)) - start[ti]
    t = (j + 0.5) / rows[ti]
    cnt = np.ceil(L[ti] * (1 - t) / step).astype(np.int64) + 1
    ri = np.repeat(np.arange(len(ti)), cnt)
    s0 = np.cumsum(cnt) - cnt
    s = (np.arange(len(ri)) - s0[ri] + 0.5) / cnt[ri]
    tt, face = t[ri], ti[ri]
    P0 = A[face] + (C - A)[face] * tt[:, None]
    P1 = B[face] + (C - B)[face] * tt[:, None]
    pts = P0 + (P1 - P0) * s[:, None]
    # Each point's share of its triangle's area
    w = (1 - tt) / cnt[ri]
    tot = np.bincount(face, w, minlength=len(f))
    return pts, face, w / tot[face] * area2[face] / 2


def _closest_on_triangle(p, a, b, c):
    """Closest point on each triangle, plus which feature it lies on:
    0 face, 1-3 edge ab/bc/ca, 4-6 corner a/b/c."""
    ab, ac, ap = b - a, c - a, p - a
    dot = lambda x, y: np.einsum("ij,ij->i", x, y)
    d1, d2 = dot(ab, ap), dot(ac, ap)
    bp = p - b
    d3, d4 = dot(ab, bp), dot(ac, bp)
    cp = p - c
    d5, d6 = dot(ab, cp), dot(ac, cp)
    vc, vb, va = d1 * d4 - d3 * d2, d5 * d2 - d1 * d6, d3 * d6 - d5 * d4
    eps = 1e-300
    den = va + vb + vc
    den = np.where(np.abs(den) < eps, eps, den)
    out = a + ab * (vb / den)[:, None] + ac * (vc / den)[:, None]
    feat = np.zeros(len(p), np.int8)
    todo = np.ones(len(p), bool)

    def put(mask, pts, code):
        m = mask & todo
        out[m] = pts(m)
        feat[m] = code
        todo[m] = False

    put((d1 <= 0) & (d2 <= 0), lambda m: a[m], 4)
    put((d3 >= 0) & (d4 <= d3), lambda m: b[m], 5)
    put((vc <= 0) & (d1 >= 0) & (d3 <= 0),
        lambda m: a[m] + ab[m] * (d1 / np.maximum(d1 - d3, eps))[m, None], 1)
    put((d6 >= 0) & (d5 <= d6), lambda m: c[m], 6)
    put((vb <= 0) & (d2 >= 0) & (d6 <= 0),
        lambda m: a[m] + ac[m] * (d2 / np.maximum(d2 - d6, eps))[m, None], 3)
    put((va <= 0) & (d4 - d3 >= 0) & (d5 - d6 >= 0),
        lambda m: b[m] + (c - b)[m] * ((d4 - d3) / np.maximum((d4 - d3) + (d5 - d6), eps))[m, None], 2)
    return out, feat


def _pseudonormals(v, f):
    """Face, edge and corner normals that give a reliable inside/outside sign."""
    p = v[f]
    fn = np.cross(p[:, 1] - p[:, 0], p[:, 2] - p[:, 0])
    fn /= np.maximum(np.linalg.norm(fn, axis=1), 1e-30)[:, None]
    n = len(v)
    lo = np.minimum(f, np.roll(f, -1, 1)).astype(np.int64)
    hi = np.maximum(f, np.roll(f, -1, 1)).astype(np.int64)
    _, inv = np.unique((lo * n + hi).ravel(), return_inverse=True)
    en = np.zeros((inv.max() + 1, 3))
    np.add.at(en, inv, np.repeat(fn, 3, axis=0))
    vn = np.zeros((n, 3))
    for k in range(3):
        u = p[:, (k + 1) % 3] - p[:, k]
        w = p[:, (k + 2) % 3] - p[:, k]
        cos = np.einsum("ij,ij->i", u, w) / np.maximum(
            np.linalg.norm(u, axis=1) * np.linalg.norm(w, axis=1), 1e-30)
        np.add.at(vn, f[:, k], fn * np.arccos(np.clip(cos, -1, 1))[:, None])
    return fn, en, inv.reshape(-1, 3), vn


def _winding(pts, dip, lo, h, shape):
    """Winding number at grid nodes: dipoles on the surface, summed by FFT."""
    g = (pts - lo) / h
    i0 = np.floor(g).astype(np.int64)
    fr = g - i0
    size = int(np.prod(shape))
    pad = [sfft.next_fast_len(2 * s, real=True) for s in shape]
    dens = np.zeros((3, size), np.float32)
    for dx in (0, 1):
        for dy in (0, 1):
            for dz in (0, 1):
                w = (np.abs(1 - dx - fr[:, 0]) * np.abs(1 - dy - fr[:, 1])
                     * np.abs(1 - dz - fr[:, 2]))
                idx = ((i0[:, 0] + dx) * shape[1] + i0[:, 1] + dy) * shape[2] + i0[:, 2] + dz
                for c in range(3):
                    dens[c] += np.bincount(idx, w * dip[:, c], minlength=size).astype(np.float32)
    ax = [np.where(np.arange(n) < s, np.arange(n), np.arange(n) - n).astype(np.float32) * h
          for n, s in zip(pad, shape)]
    X, Y, Z = np.meshgrid(*ax, indexing="ij", sparse=True)
    r2 = X * X + Y * Y + Z * Z
    r2[0, 0, 0] = 1
    k0 = -1 / (4 * np.pi * r2 ** 1.5)
    k0[0, 0, 0] = 0
    tot = None
    for c, comp in enumerate((X, Y, Z)):
        t = sfft.rfftn(k0 * comp, workers=CPU)
        t *= sfft.rfftn(dens[c].reshape(shape), s=pad, workers=CPU)
        tot = t if tot is None else tot + t
    w = sfft.irfftn(tot, s=pad, workers=CPU)
    return w[: shape[0], : shape[1], : shape[2]]


def wrap(v, f, res=320, progress=_quiet, fill=0.5):
    """Rebuild the outside of any mesh as one sealed surface."""
    from skimage.measure import marching_cubes
    ext = v.max(0) - v.min(0)
    h = float(ext.max()) / res
    # Flat or compact models: keep the grid within memory
    h = max(h, float(np.prod(ext + 8 * h) / 45e6) ** (1 / 3))
    lo = v.min(0) - 4.37 * h     # odd offset keeps flat faces off grid planes
    shape = tuple(np.ceil((v.max(0) - lo) / h + 4).astype(int))

    progress("Measuring the surface", 0.35)
    pts, face, area = _sample(v, f, 0.7 * h)
    fn, en, eidx, vn = _pseudonormals(v, f)

    cell = np.rint((pts - lo) / h).astype(np.int64)
    band = np.zeros(shape, bool)
    band[cell[:, 0], cell[:, 1], cell[:, 2]] = True
    band = ndimage.binary_dilation(band, np.ones((3, 3, 3), bool), iterations=2)
    vox = np.argwhere(band)
    q = lo + vox * h
    _, near = cKDTree(pts).query(q, k=3, workers=CPU)
    dist = np.full(len(q), np.inf)
    side = np.zeros(len(q))
    best = np.zeros(len(q), np.int64)
    for k in range(3):
        t = face[near[:, k]]
        cpt, feat = _closest_on_triangle(q, v[f[t, 0]], v[f[t, 1]], v[f[t, 2]])
        d = np.linalg.norm(q - cpt, axis=1)
        nrm = fn[t].copy()
        for e in range(3):
            m = feat == 1 + e
            nrm[m] = en[eidx[t[m], e]]
            m = feat == 4 + e
            nrm[m] = vn[f[t[m], e]]
        better = d < dist
        dist[better] = d[better]
        side[better] = np.sign(np.einsum("ij,ij->i", q - cpt, nrm))[better]
        best[better] = t[better]

    progress("Working out inside and outside", 0.55)
    step = 1
    while np.prod([2 * (s // step + 2) for s in shape]) > 70e6:
        step += 1
    cshape = tuple(s // step + 2 for s in shape)
    wc = np.abs(_winding(pts, fn[face] * area[:, None], lo, h * step, cshape))
    if step > 1:
        grid = np.meshgrid(*[np.arange(s, dtype=np.float32) / step for s in shape],
                           indexing="ij", sparse=False)
        wn = ndimage.map_coordinates(wc, grid, order=1).astype(np.float32)
        del grid
    else:
        wn = wc[: shape[0], : shape[1], : shape[2]]

    # Anything the outside air can't reach is solid, whatever the normals say
    wall = np.zeros(shape, bool)
    close = dist < 0.9 * h
    wall[tuple(vox[close].T)] = True
    lab, _ = ndimage.label(~wall)
    sealed = (lab != lab[0, 0, 0]) & ~wall
    # Loose panels with gaps leak. If wider bridging closes off a space where the
    # winding number is muddled (mixed normals), believe the bridging. In a real
    # duct or vessel the winding number is cleanly zero, so those stay open.
    away = ndimage.distance_transform_edt(~wall)
    for r in (1.5, 3, 5):
        lab, _ = ndimage.label(away > r)
        air = ndimage.binary_dilation(lab == lab[0, 0, 0], iterations=int(r * 1.8) + 1, mask=~wall)
        new = ~air & ~wall & ~sealed & (wn < 0.5)
        if new.sum() > 0.05 * (sealed.sum() + (wn > 0.5).sum() + 1) and wn[new].mean() > 0.08:
            sealed = ~air & ~wall
            break
    del lab, away

    phi = np.clip((fill - wn) * 8 * h, -3 * h, 3 * h)
    phi[sealed] = -3 * h
    # A filled opening may bulge, but never past the model's own extents
    for k in range(3):
        x = lo[k] + np.arange(shape[k]) * h
        over = np.maximum(v[:, k].min() - x, x - v[:, k].max()) + 0.3 * h
        np.maximum(phi, np.clip(over, -3 * h, 3 * h).reshape([-1 if j == k else 1 for j in range(3)]),
                   out=phi)

    # Some parts may have flipped normals. Check each against the winding number.
    comp = face_components(v, f)[best]
    ref = np.where(phi[tuple(vox.T)] < 0, -1.0, 1.0)
    far = dist > 1.2 * h
    score = np.bincount(comp[far], (side * ref)[far], minlength=comp.max() + 1)
    flip = np.where(score < 0, -1.0, 1.0)
    side = np.where(side == 0, 1.0, side) * flip[comp]

    # Folded or crossing triangles in scans give stray signs. A voxel away from
    # the surface, or one that disagrees with nearly all its neighbours, is
    # settled by the winding number or the neighbours instead.
    at = tuple(vox.T)
    wv = wn[at]
    # (next to a sealed-off space the winding number may be nonsense, so skip it there)
    by_sealed = ndimage.binary_dilation(sealed, iterations=3)[at]
    sure = (dist > 0.8 * h) & (np.abs(wv - 0.5) > 0.2) & ~by_sealed
    side[sure] = np.where(wv[sure] > 0.5, -1.0, 1.0)
    sgn = np.where(phi < 0, -1.0, 1.0).astype(np.float32)
    sgn[at] = side
    mean = ndimage.uniform_filter(sgn, 3)[at]
    odd = (np.abs(mean) > 0.6) & (np.sign(mean) != side)
    side[odd] *= -1

    m = dist < 1.6 * h
    phi[tuple(vox[m].T)] = (dist * side)[m]

    # Keep sheets that are thinner than a grid cell from vanishing
    solid = ndimage.binary_dilation(phi < 0, np.ones((3, 3, 3), bool))
    thin = m & ~solid[tuple(vox.T)]
    phi[tuple(vox[thin].T)] = dist[thin] - 0.6 * h
    del solid, wn, wall, band

    progress("Building the sealed surface", 0.75)
    if not (phi < 0).any():
        raise GeometryError("No solid shape could be found in this model.")
    mv, mf, _, _ = marching_cubes(phi.astype(np.float32), 0.0)
    mv = lo + mv.astype(np.float64) * h
    mf = mf.astype(np.int64)
    if volume(mv, mf) < 0:
        mf = mf[:, ::-1]
    mf, _ = drop_specks(mv, mf, 0.02)
    # Bubbles inside the solid don't touch the airflow
    comp = face_components(mv, mf)
    if comp.max() > 0:
        keep = np.array([volume(mv, mf[comp == c]) > 0 for c in range(comp.max() + 1)])
        mf = mf[keep[comp]]
    return mv, mf, h


def add_floor(v, f, up, res=200):
    """Close an open underside with a flat floor. up = (axis, +1 or -1)."""
    axis, sign = up
    a, b = [k for k in range(3) if k != axis]
    s = float((v.max(0) - v.min(0)).max()) / res
    pts, _, _ = _sample(v, f, 0.7 * s)
    lo = pts.min(0) - 2 * s
    ij = np.floor((pts[:, [a, b]] - lo[[a, b]]) / s).astype(int)
    m = np.zeros(ij.max(0) + 3, bool)
    m[ij[:, 0], ij[:, 1]] = True
    m = ndimage.binary_fill_holes(ndimage.binary_closing(m, iterations=2))
    m = ndimage.binary_erosion(m)
    z = np.sort(pts[:, axis] * sign)[int(0.01 * len(pts))] * sign
    c = np.argwhere(m)
    quad = np.array([[0, 0], [1, 0], [1, 1], [0, 1]])
    uv = (c[:, None] + quad[None]) * s + lo[[a, b]]
    nv = np.empty((len(c) * 4, 3))
    nv[:, a], nv[:, b], nv[:, axis] = uv[..., 0].ravel(), uv[..., 1].ravel(), z
    i = np.arange(len(c))[:, None] * 4
    nf = np.concatenate([i + [0, 1, 2], i + [0, 2, 3]])
    n = np.cross(nv[nf[0, 1]] - nv[nf[0, 0]], nv[nf[0, 2]] - nv[nf[0, 0]])
    if n[axis] * sign > 0:       # the floor has to face down
        nf = nf[:, ::-1]
    nv, nf = index_mesh(nv[nf], s * 1e-3)
    return np.concatenate([v, nv]), np.concatenate([f, nf + len(v)])


# ---------------------------------------------------------------- openings

def open_loops(v, f):
    """The rims of all openings, as lists of point numbers in walking order."""
    n = len(v)
    a, b = f.ravel(), np.roll(f, -1, 1).ravel()
    _, idx, cnt = np.unique(np.minimum(a, b) * n + np.maximum(a, b), return_index=True, return_counts=True)
    e = idx[cnt == 1]
    nxt = {}
    for p, q in zip(a[e].tolist(), b[e].tolist()):
        nxt.setdefault(p, []).append(q)
    loops = []
    for start in list(nxt):
        while nxt.get(start):
            path, at, p = [start], {start: 0}, start
            while nxt.get(p):
                p = nxt[p].pop()
                if p in at:                  # closed a loop, maybe a small one hanging off the path
                    k = at[p]
                    if len(path) - k > 2:
                        loops.append(np.array(path[k:]))
                    for x in path[k + 1:]:
                        del at[x]
                    del path[k + 1:]
                else:
                    at[p] = len(path)
                    path.append(p)
    return loops


def _patch(p):
    """Triangles closing the rim p (points in walking order), or None if a flat cut can't do it."""
    import mapbox_earcut
    c = p - p.mean(0)
    _, _, ax = np.linalg.svd(c, full_matrices=False)
    uv = c @ ax[:2].T
    x, y = uv.T
    area = float(np.sum(x * np.roll(y, -1) - np.roll(x, -1) * y))
    t = np.asarray(mapbox_earcut.triangulate_float64(uv, np.array([len(p)], np.uint32))).reshape(-1, 3)
    if len(t) != len(p) - 2:
        return None
    q = uv[t]
    d1, d2 = q[:, 1] - q[:, 0], q[:, 2] - q[:, 0]
    s = d1[:, 0] * d2[:, 1] - d1[:, 1] * d2[:, 0]
    if np.any(s * s.sum() < 0):
        return None
    if s.sum() * area > 0:                   # the patch has to run against the rim's direction
        t = t[:, ::-1]
    return t


def fill_openings(v, f):
    """Patch every opening. The rest of the surface isn't touched."""
    nv, nf, base = [v], [f], len(v)
    # The rim of a loose panel that sits against another panel is a seam, not an opening
    comp = face_components(v, f)
    big = float((v.max(0) - v.min(0)).max())
    if comp.max():
        pts, face, _ = _sample(v, f, 0.004 * big)
        tree, part = cKDTree(pts), comp[face]
        own = np.zeros(len(v), np.int64)
        own[f.ravel()] = np.repeat(comp, 3)

    def _seam(lp):
        if not comp.max():
            return False
        q = lp[:: max(1, len(lp) // 200)]
        d, i = tree.query(v[q], k=24, distance_upper_bound=0.006 * big, workers=CPU)
        other = np.isfinite(d) & (np.append(part, -1)[i] != own[q][:, None])
        return bool(other.any(1).mean() > 0.5)

    loops = [lp for lp in open_loops(v, f) if not _seam(lp)]
    for lp in loops:
        t = _patch(v[lp])
        if t is not None:
            nf.append(lp[t])
        else:                                # too twisted to cut flat: a tent from its middle
            seg = np.linalg.norm(v[lp] - v[np.roll(lp, -1)], axis=1)
            w = seg + np.roll(seg, 1)
            nv.append(((v[lp] * w[:, None]).sum(0) / w.sum())[None])
            nf.append(np.stack([np.roll(lp, -1), lp, np.full(len(lp), base)], 1))
            base += 1
    return np.concatenate(nv), np.concatenate(nf), len(loops)


# ---------------------------------------------------------------- public API

def compact(v, f):
    used, inv = np.unique(f, return_inverse=True)
    return v[used], inv.reshape(-1, 3)


def prepare(path, mode="keep", res=320, progress=_quiet, floor=None, strong=False, fill=False):
    """Load a model and return a mesh in the file's own units, with a report.
    mode: "keep" uses the model's own surface, "wrap" rebuilds it as one sealed shape.
    fill: patch the openings.
    floor: (axis, sign) of "up" to close an open underside with a flat floor.
    strong: when wrapping, also bridge large openings, such as a missing roof."""
    progress("Reading the file", 0.05)
    tri, unit = load_triangles(path)
    raw_faces = len(tri)
    lo, hi = tri.reshape(-1, 3).min(0), tri.reshape(-1, 3).max(0)
    ext = (hi - lo).astype(float)
    big = float(ext.max())
    if big <= 0:
        raise GeometryError("This model has no size.")
    wrapped = mode == "wrap" or strong
    progress("Cleaning up the mesh", 0.2)
    rough = wrapped and raw_faces > 2_000_000
    v, f = index_mesh(tri, big / (res * 3) if rough else big * 1e-6)
    del tri
    if len(f) == 0:
        raise GeometryError("There are no usable triangles in this file.")
    f, specks = drop_specks(v, f, 0.01 if wrapped else 0.002)
    v, f = compact(v, f)
    clean = not rough and is_clean(v, f)
    if clean and volume(v, f) < 0:
        f = f[:, ::-1]
    detail, filled, openings = None, 0, 0
    if floor:
        v, f = add_floor(v, f, floor)
    if wrapped:
        v, f, detail = wrap(v, f, res, progress, 0.2 if strong else 0.5)
    elif not clean:
        progress("Looking for openings", 0.5)
        openings = sum(np.ptp(v[lp], axis=0).max() > 0.005 * big for lp in open_loops(v, f))
        if fill and openings:
            v, f, _ = fill_openings(v, f)
            filled, openings = openings, 0
            if is_clean(v, f) and volume(v, f) < 0:
                f = f[:, ::-1]
    sealed = is_clean(v, f)
    progress("Simplifying", 0.8)
    v, f = simplify(v, f, TARGET_FACES if wrapped else MAX_DIRECT_FACES)
    v, f = compact(v, f)
    return v, f, {
        "raw_faces": int(raw_faces),
        "faces": int(len(f)),
        "watertight_input": bool(clean),
        "wrapped": bool(wrapped),
        "sealed": bool(sealed),
        "openings": int(openings),
        "filled": int(filled),
        "specks_removed": int(specks),
        "detail": detail,
        "size": (v.max(0) - v.min(0)).tolist(),
        "unit": guess_unit(ext, unit),
        "unit_known": unit is not None,
    }


def frontal_area(v, f, px=1600):
    """Area of the silhouette seen along x, in the mesh's units squared."""
    from PIL import Image, ImageDraw
    yz = v[:, 1:]
    lo = yz.min(0)
    s = float((yz.max(0) - lo).max()) / px
    w, h = (np.ceil((yz.max(0) - lo) / s).astype(int) + 3)
    img = Image.new("1", (int(w), int(h)))
    d = ImageDraw.Draw(img)
    for t in ((yz - lo) / s + 1)[f].reshape(-1, 6).tolist():
        d.polygon(t, fill=1)
    m = np.asarray(img)
    # The rasterizer paints every pixel an edge touches, so it runs about half
    # a pixel wide. Averaging with the eroded mask cancels that.
    return float((m.sum() + ndimage.binary_erosion(m).sum()) / 2 * s * s)


def hollows(v, f, half=False):
    """Points well inside the spaces a model encloses, counting gaps up to about 1% of its length as closed.

    Game models are shells of loose panels. Whether air finds its way through a seam would otherwise depend on
    where the mesh lines happen to fall, and that makes two designs hard to compare."""
    lo, hi = v.min(0), v.max(0)
    h = float((hi - lo).max()) / 180
    pts = _sample(v, f, 0.35 * h)[0]
    o = lo - 3.5 * h
    s = np.zeros(np.ceil((hi - lo) / h).astype(int) + 8, bool)
    s[tuple(((pts - o) / h).astype(int).T)] = True
    free = ~ndimage.binary_dilation(s)
    lab, _ = ndimage.label(free)
    n = np.bincount(lab.ravel())
    n[[0, lab[0, 0, 0]]] = 0
    if half:
        lab[:, : int(np.ceil(-o[1] / h)) + 2] = 0      # only the y > 0 side is simulated
    out = []
    for i in np.argsort(-n)[:4]:
        if n[i] * h ** 3 < 0.01 * np.prod(hi - lo):
            break
        deep = ndimage.distance_transform_edt(lab == i)
        if deep.max() > 2:
            out.append(o + (np.array(np.unravel_index(deep.argmax(), deep.shape)) + 0.5) * h)
    return out


def carve(v, f, lo, hi):
    """Cut the surface along the sides of a box. Returns points, triangles, which old triangle each came from,
    and which are inside. The shape stays the same, and neighbours still share their corners."""
    v, f, src = np.asarray(v, float), np.asarray(f), np.arange(len(f))
    tiny = 1e-7 * float((v.max(0) - v.min(0)).max())
    for k in range(3):
        for at in (lo[k], hi[k]):
            d = v[:, k] - at
            d[np.abs(d) < tiny] = 0
            s = np.sign(d)[f]
            cross = (s.min(1) < 0) & (s.max(1) > 0)
            if not cross.any():
                continue
            t, ts = f[cross], s[cross]
            # New points where edges cross, one per edge however many triangles use it
            e = np.sort(np.stack([t, np.roll(t, -1, 1)], 2).reshape(-1, 2), axis=1)
            cut = d[e[:, 0]] * d[e[:, 1]] < 0
            u, back = np.unique(e[cut], axis=0, return_inverse=True)
            w = (d[u[:, 0]] / (d[u[:, 0]] - d[u[:, 1]]))[:, None]
            new = np.full(len(e), -1)
            new[cut] = len(v) + back.ravel()
            v = np.concatenate([v, v[u[:, 0]] * (1 - w) + v[u[:, 1]] * w])
            tris, own = [], []
            for q, sg, m, o in zip(t, ts, new.reshape(-1, 3), src[cross]):
                rim, side = [], []                       # walk round it, adding the new points
                for a in range(3):
                    rim.append(q[a]); side.append(sg[a])
                    if m[a] >= 0:
                        rim.append(m[a]); side.append(0)
                for keep in (-1, 1):
                    p = [c for c, g in zip(rim, side) if g != -keep]
                    for a in range(1, len(p) - 1):
                        tris.append((p[0], p[a], p[a + 1])); own.append(o)
            f, src = np.concatenate([f[~cross], np.array(tris)]), np.concatenate([src[~cross], own])
    c = v[f].mean(1)
    return v, f, src, ((c > lo) & (c < hi)).all(1)


def write_stl(path, v, f, name="model"):
    p = v[f].astype(np.float32)
    n = np.cross(p[:, 1] - p[:, 0], p[:, 2] - p[:, 0])
    n /= np.maximum(np.linalg.norm(n, axis=1), 1e-30)[:, None]
    rec = np.zeros(len(f), np.dtype([("n", "<f4", 3), ("v", "<f4", (3, 3)), ("a", "<u2")]))
    rec["n"], rec["v"] = n, p
    with open(path, "wb") as fh:
        fh.write(name.encode()[:79].ljust(80, b" "))
        fh.write(np.uint32(len(f)).tobytes())
        fh.write(rec.tobytes())
