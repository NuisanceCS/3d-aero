"""Test shapes: a simple car and plane, plus bodies with published drag figures.

All in metres, nose towards -x (into the wind), z up.
"""
import numpy as np
import trimesh


def _union(parts):
    return trimesh.boolean.union(parts, engine="manifold")


def _extrude_y(profile, width):
    """Extrude an x-z outline across the car."""
    from trimesh.creation import extrude_triangulation, triangulate_polygon
    from shapely.geometry import Polygon
    v, f = triangulate_polygon(Polygon(profile), engine="earcut")
    m = extrude_triangulation(v, f, width)
    p = m.vertices
    m = trimesh.Trimesh(np.column_stack([p[:, 0], width / 2 - p[:, 2], p[:, 1]]), m.faces)
    m.fix_normals()
    return m


def _rings(rings):
    """Skin a closed surface over rings of equal point count, with flat ends."""
    n = len(rings[0])
    v = [np.asarray(r, float) for r in rings]
    f = []
    for i in range(len(rings) - 1):
        for j in range(n):
            a, b = i * n + j, i * n + (j + 1) % n
            f += [(a, b, b + n), (a, b + n, a + n)]
    c0, c1 = len(rings) * n, len(rings) * n + 1
    v += [np.mean(v[0], 0)[None], np.mean(v[-1], 0)[None]]
    e = (len(rings) - 1) * n
    for j in range(n):
        f += [(c0, (j + 1) % n, j), (c1, e + j, e + (j + 1) % n)]
    m = trimesh.Trimesh(np.concatenate(v), f)
    m.fix_normals()
    return m


def naca(t, chord, n=40):
    """Symmetric airfoil outline (x, z), closed trailing edge."""
    x = (1 - np.cos(np.linspace(0, np.pi, n))) / 2
    y = 5 * t * (0.2969 * np.sqrt(x) - 0.126 * x - 0.3516 * x**2 + 0.2843 * x**3 - 0.1036 * x**4)
    y[-1] = 0
    return np.concatenate([np.column_stack([x, y]), np.column_stack([x, -y])[-2:0:-1]]) * chord


def wing(span, root, tip, t=0.12, sweep=0.0, at=(0, 0, 0), vertical=False):
    rings = []
    for s in np.linspace(0, 1, 9) if vertical else np.linspace(-1, 1, 17):
        c = root + (tip - root) * abs(s)
        p = naca(t, c)
        x = p[:, 0] + sweep * abs(s)
        pos = np.full(len(p), s * (span if vertical else span / 2))
        rings.append(np.column_stack([x, p[:, 1], pos] if vertical else [x, pos, p[:, 1]]) + at)
    return _rings(rings)


def spoiler(chord=0.25, span=1.4, camber=0.06, t=0.12):
    """A car's rear wing with end plates. It's an aircraft wing upside down, so it pushes down."""
    x = (1 - np.cos(np.linspace(0, np.pi, 40))) / 2
    half = 5 * t * (0.2969 * np.sqrt(x) - 0.126 * x - 0.3516 * x**2 + 0.2843 * x**3 - 0.1015 * x**4)
    mid = -camber * np.where(x < 0.4, (0.8 * x - x**2) / 0.16, (0.2 + 0.8 * x - x**2) / 0.36)
    p = np.concatenate([np.column_stack([x, mid + half]), np.column_stack([x, mid - half])[:0:-1]]) * chord
    blade = _rings([np.column_stack([p[:, 0] - chord / 2, np.full(len(p), y), p[:, 1]]) for y in np.linspace(-span / 2, span / 2, 15)])
    plates = [trimesh.creation.box((1.2 * chord, 0.008, 0.6 * chord)).apply_translation((0, s * span / 2, -0.1 * chord)) for s in (-1, 1)]
    return _union([blade, *plates])


def car():
    body = _extrude_y([(-2.0, .22), (-2.05, .45), (-1.95, .68), (-0.95, .88), (-0.35, 1.3), (0.55, 1.34),
                       (1.35, 1.02), (2.0, .96), (2.05, .5), (1.9, .25)], 1.7)
    parts = [body]
    for x in (-1.3, 1.25):
        for y in (-0.76, 0.76):
            w = trimesh.creation.cylinder(0.31, 0.2, sections=48)
            w.apply_transform(trimesh.transformations.rotation_matrix(np.pi / 2, (1, 0, 0)))
            parts.append(w.apply_translation((x, y, 0.31)))
    return _union(parts)


def plane():
    """A light aircraft shape: 9 m long, 10 m span."""
    s = np.linspace(0, 1, 28)
    r = 0.62 * np.sqrt(np.clip(np.minimum(s / 0.22, 1) * (2 - np.minimum(s / 0.22, 1)), 0.003, 1))
    r *= np.where(s > 0.45, 1 - 0.86 * (np.maximum(s - 0.45, 0) / 0.55) ** 1.3, 1)
    a = np.linspace(0, 2 * np.pi, 41)[:-1]
    fus = _rings([np.column_stack([np.full(40, x * 9 - 3), q * np.cos(a), q * 1.1 * np.sin(a) + 0.25 * x])
                  for x, q in zip(s, r)])
    return _union([fus, wing(10, 1.7, 1.1, at=(-0.9, 0, -0.2)),
                   wing(3.4, 0.95, 0.65, 0.1, 0.25, at=(4.85, 0, 0.25)),
                   wing(1.5, 1.2, 0.6, 0.1, 0.65, at=(4.6, 0, 0.3), vertical=True)])


def ahmed(slant=25):
    """Ahmed body, the standard car aerodynamics benchmark (without its stilts)."""
    L, W, H, R, s = 1.044, 0.389, 0.288, 0.1, 0.222
    a = np.radians(slant)

    def ring(t):
        x, ins = R * (1 - np.cos(t)), R * (1 - np.sin(t))
        y, z0, z1 = W / 2 - ins, ins, H - ins
        return [(x, y, z0), (x, y, z1), (x, -y, z1), (x, -y, z0)]

    nose = _rings([ring(t) for t in np.linspace(0, np.pi / 2, 25)])
    rear = trimesh.creation.box((L - R, W, H)).apply_translation(((L + R) / 2, 0, H / 2))
    m = _union([nose, rear])
    if slant:
        cut = trimesh.creation.box((1, 1, 1)).apply_translation((0.5, 0, 0.5))
        cut.apply_translation((-0.3, 0, 0))
        cut.apply_transform(trimesh.transformations.rotation_matrix(a, (0, 1, 0)))
        cut.apply_translation((L - s * np.cos(a), 0, H))
        m = trimesh.boolean.difference([m, cut], engine="manifold")
    return m.apply_translation((0, 0, 0.05))


SAMPLES = {"Simple car": car, "Simple plane": plane, "Simple wing": spoiler}
