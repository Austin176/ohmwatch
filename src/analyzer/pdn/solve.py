# SPDX-License-Identifier: AGPL-3.0-only
"""One isolated, stdin-only OhmWatch simulation. Units mm, A, mOhm, mV."""

import json, sys, math, collections, re
from types import SimpleNamespace
from pathlib import Path

requirements = Path(__file__).resolve().with_name("requirements.txt")
install = f'"{sys.executable}" -m pip install -r "{requirements}"'

try:
    import numpy as np
    import shapely as sh
    from shapely import Point, LineString
    from shapely.affinity import rotate
    import scipy
    from scipy import sparse as sp
    from scipy.sparse.linalg import spsolve
    from scipy.signal import StateSpace, lsim
except ModuleNotFoundError as exc:
    missing = (getattr(exc, "name", None) or "numpy/scipy/shapely").split(".")[0]
    print(
        json.dumps(
            dict(
                status="UNKNOWN",
                reason=(
                    f"ModuleNotFoundError: missing Python package '{missing}' "
                    f"(required: numpy>=2.1,<3, scipy>=1.14,<2, shapely>=2.1,<3); "
                    f"install via: {install}"
                ),
            )
        )
    )
    sys.exit()
except ImportError as exc:
    print(
        json.dumps(
            dict(
                status="UNKNOWN",
                reason=(
                    f"Python dependency import failed ({exc}); "
                    f"install via: {install}"
                ),
            )
        )
    )
    sys.exit()


def _check_pdn_versions():
    mismatches = []
    for pkg, mod, lo, hi in (
        ("numpy", np, (2, 1), (3, 0)),
        ("scipy", scipy, (1, 14), (2, 0)),
        ("shapely", sh, (2, 1), (3, 0)),
    ):
        ver = str(getattr(mod, "__version__", "") or "")
        m = re.match(r"^(\d+)\.(\d+)", ver)
        parsed = (int(m.group(1)), int(m.group(2))) if m else None
        if parsed is None or not (lo <= parsed < hi):
            mismatches.append(f"{pkg}=={ver or 'unknown'} (need >={lo[0]}.{lo[1]},<{hi[0]})")
    if mismatches:
        print(
            json.dumps(
                dict(
                    status="UNKNOWN",
                    reason=(
                        f"Python dependency version mismatch: {', '.join(mismatches)}; "
                        f"install via: {install}"
                    ),
                )
            )
        )
        sys.exit()


_check_pdn_versions()


def require(ok, msg):
    if not ok:
        raise ValueError(msg)


def num(obj, key, lo=1e-9, hi=1e5):
    x = obj.get(key)
    require(
        type(x) in (int, float) and lo <= x <= hi, f"{key}: expected {lo:g} … {hi:g}"
    )
    return x


mil = 0.0254


def xy(p):
    return (p["xMil"] * mil, p["yMil"] * mil)


def pad_shape(p):
    x, y = xy(p)
    a = num(p, "padWidthMil") * mil / 2
    b = num(p, "padHeightMil") * mil / 2
    shape = p.get("shape")
    if shape == "rect":
        g = sh.box(x - a, y - b, x + a, y + b)
    elif shape == "oval" or (shape == "ellipse" and a == b):
        r = min(a, b)
        g = LineString([(x - a + r, y - b + r), (x + a - r, y + b - r)]).buffer(r)
    else:
        raise ValueError("Unsupported pad shape: " + str(shape))
    return rotate(g, p.get("rotationDeg", 0), origin=(x, y))


def geometry(s, c):
    global foil, zmid, pads, vias, layers, copper, other, plating, step, net
    net = c["net"]
    require(isinstance(net, str) and net.strip(), "Select a rail")
    layers = [1, *range(15, 15 + s["layers"] - 2), 2]
    require(2 <= len(layers) <= 16, "Unsupported stack")
    z = c["zMm"]
    f = c["copperUm"]
    require(
        len(z) == len(f) == len(layers)
        and z[0] == 0
        and z[-1] <= 8
        and all(type(x) in (int, float) and 5 <= x <= 210 for x in f)
        and all(b - a > (u + v) / 2000 for a, b, u, v in zip(z, z[1:], f, f[1:])),
        "Check zMm and copperUm against the layer count",
    )
    zmid = np.array([0, *z])
    foil = np.array([0, *f]) / 1000
    plating = num(c, "platingUm", 5, 80) / 1000
    step = num(c, "meshMm", 0.04, 0.5)
    pads = {}
    vias = []
    pieces = collections.defaultdict(list)
    other = collections.defaultdict(list)
    exclusions = []
    for p in s["pads"] + s.get("padDrills", []):
        if p.get("drillMil") and p.get("plated") is not True:
            key = p.get("designator", "") + "." + p.get("pinNumber", "")
            if p.get("plated") is False or key not in c.get("platedPads", []):
                # Bound a slot by its enclosing disk if its orientation is unavailable.
                diameter = max(num(p, "drillMil"), p.get("slotLengthMil") or 0)
                exclusions.append((p, diameter, "NPTH" if p.get("plated") is False else "Unverified drill"))
    for p in s["pads"]:
        if p.get("net") != net or (p.get("plated") is False and p.get("drillMil")):
            continue
        key = p["designator"] + "." + p["pinNumber"]
        require(
            not p.get("estimatedSize") and key not in pads,
            "Need measured unique pads: " + key,
        )
        l = 0 if p["layer"] == 12 else layers.index(p["layer"]) + 1
        hole = p.get("drillMil", 0) * mil
        if l == 0:
            require(
                key in c.get("platedPads", [])
                and not p.get("slotLengthMil")
                and plating < hole < min(p["padWidthMil"], p["padHeightMil"]) * mil,
                "Confirm round plated pad in platedPads: " + key,
            )
            vias.append(
                (net, *xy(p), hole, min(p["padWidthMil"], p["padHeightMil"]) * mil)
            )
        else:
            require(not hole, "Unexpected drilled pad: " + key)
        for j in [l] if l else range(1, len(layers) + 1):
            pieces[j].append(pad_shape(p))
        pads[key] = SimpleNamespace(
            layer=l, xy=xy(p), w=p["padWidthMil"] * mil, h=p["padHeightMil"] * mil
        )
    for v in s["vias"]:
        if v.get("plated") is False:
            exclusions.append((v, num(v, "holeDiameterMil"), "NPTH"))
            continue
        require(v.get("plated") is True, "Via plating unknown")
        x, y = xy(v)
        h = v["holeDiameterMil"] * mil
        d = v["diameterMil"] * mil
        require(
            not v.get("estimatedSize")
            and d > h > plating
            and (not v.get("layers") or set(v["layers"]) == set(layers)),
            "Only measured through vias supported",
        )
        vias.append((v["net"], x, y, h, d))
        if v["net"] == net:
            disk = Point(x, y).buffer(d / 2)
            for l in range(1, len(layers) + 1):
                pieces[l].append(disk)
    for p in s["segments"]:
        if p["net"] != net:
            continue
        require(not p.get("estimatedSize"), "Unknown trace width")
        g = LineString(
            [(p["x1Mil"] * mil, p["y1Mil"] * mil), (p["x2Mil"] * mil, p["y2Mil"] * mil)]
        )
        pieces[layers.index(p["layer"]) + 1].append(
            g.buffer(num(p, "widthMil") * mil / 2)
        )
    for a in s["areas"]:
        if a.get("outlineOnly") or not a.get("contoursMil"):
            require(a.get("net") != net, "Rebuild rail pours before simulation")
            continue
        l = layers.index(a["layer"]) + 1
        rings = [
            sh.Polygon([xy(p) for p in ring])
            for ring in a["contoursMil"]
            if len(ring) >= 3
        ]
        # EDA pours can represent a hole by a doubled edge. Keep the
        # even-odd faces of noded linework, never the cut line itself.
        require(rings, "Invalid copper contours")
        faces = [
            sh.build_area(sh.node(r.boundary)) if not r.is_valid else r for r in rings
        ]
        while len(faces) > 1:
            faces = [
                a.symmetric_difference(b) for a, b in zip(faces[::2], faces[1::2])
            ] + (faces[-1:] if len(faces) % 2 else [])
        require(faces[0].is_valid and not faces[0].is_empty, "Empty copper contours")
        (pieces if a.get("net") == net else other)[l].append(faces[0])
    copper = {l: sh.union_all(g) for l, g in pieces.items()}
    exclusions.extend((p, num(p, "diameterMil"), "Candidate cutout")
                      for p in s.get("roundCutouts", []))
    # A hole can split even a single mesh element. Do not solve through it or
    # assume a candidate is a confirmed drill. Buffer arcs use 16 chords/quadrant.
    if exclusions:
        radius = max([0] + [p["widthMil"] / 2 for p in s["segments"] if p["net"] == net]
                     + [max(p.w, p.h) / (2 * mil) for p in pads.values()]
                     + [d / (2 * mil) for _, _, _, _, d in vias])
        error = radius * mil * (1 - math.cos(math.pi / 64))
        for p, diameter, kind in exclusions:
            point = Point(*xy(p))
            require(all(g.distance(point) > diameter * mil / 2 + error for g in copper.values()),
                    f"{kind} intersects rail copper at {xy(p)} mm")
    require(
        sum(g.area for g in copper.values()) / step**2 < 350000,
        "Increase meshMm or reduce copper area",
    )
    require(pads, "No measured pads on rail")


def unpack(l, sites):
    polys = sh.get_parts(copper[l])
    tr = sh.STRtree(polys)
    contacts = collections.defaultdict(list)
    for p in sites:
        hit = tr.query(Point(*p[:2]), predicate="intersects")
        require(len(hit) == 1, "Ambiguous copper contact")
        contacts[hit[0]].append(p)
    for k, con in contacts.items():
        if len(con) > 1:
            yield polys[k], con


R20 = 1 / 58


def tempfactor(temp):
    return 1 + 0.00393 * (temp - 20)


def tris(g, step):
    # Split into conforming cells before triangulation.
    parts = []
    for p in sh.get_parts(g):
        if p.area < 1e-7:
            continue
        x, y, u, v = p.bounds
        require(
            (u - x) * (v - y) / step**2 < 1000000 and max(u - x, v - y) / step < 10000,
            "Increase meshMm for this extent",
        )
        a = np.arange(x + step * 0.824, u, step)
        b = np.arange(y + step * 0.821, v, step)
        lines = [p.exterior, *p.interiors]
        lines.extend(LineString([(i, y - 1), (i, v + 1)]) for i in a)
        lines.extend(LineString([(x - 1, j), (u + 1, j)]) for j in b)
        grid = sh.node(sh.MultiLineString(lines))
        polys = sh.get_parts(sh.polygonize([grid]))
        sh.prepare(p)
        sel = sh.contains(p, sh.point_on_surface(polys))
        cells = polys[sel]
        require(abs(sum(sh.area(cells)) - p.area) < 0.0001, "Mesh area mismatch")
        parts.append(cells)
    require(parts, "No measurable copper around contacts")
    cells = np.concatenate(parts)
    tri = sh.get_parts(sh.constrained_delaunay_triangles(cells))
    raw = sh.get_coordinates(tri).reshape(-1, 4, 2)[:, :3]
    coords, idx = np.unique(
        np.round(raw.reshape(-1, 2), 7), axis=0, return_inverse=True
    )
    ix = idx.reshape(-1, 3)
    t = coords[ix]
    d = t[:, 1:] - t[:, 0, None, :]
    area2 = np.abs(d[:, 0, 0] * d[:, 1, 1] - d[:, 0, 1] * d[:, 1, 0])
    ok = area2 > 1e-12
    edges = t[ok][:, [1, 2, 0]] - t[ok][:, [2, 0, 1]]
    stiff = np.einsum("tij,tkj->tik", edges, edges) / area2[ok, None, None] * 0.5
    return coords, ix[ok], stiff, area2[ok]


def fe(g, sites, step, tol):
    # Each contact is an equipotential disk or strip, constrained to copper.
    q = g.simplify(tol, preserve_topology=True)
    holes = []
    for x, y, r, w, h, idx in sites:
        if w == 0 and h == 0:
            disk = Point(x, y).buffer(r, 5)
        else:
            disk = sh.box(x - w, y - h, x + w, y + h)
        if not q.contains(disk):
            disk = q.intersection(disk)
        holes.append(disk)
    cuts = sh.union_all(holes)
    copper = q.difference(cuts)
    xy, ix, st, areas = tris(copper, step)
    labels = np.full(len(xy), -1, np.int32)
    tree = sh.STRtree(sh.points(xy))
    i, j = tree.query(holes, predicate="dwithin", distance=0.000001)
    ids = [p[-1] for p in sites]
    require(set(np.array(ids)[i]) == set(ids), "Unresolved via or pin contact")
    labels[j] = np.array(ids)[i]
    return xy, ix, st, areas, labels


class Sheet:
    def __init__(self, temp):
        self.n = net
        self.step = step
        self.tol = 0.0005
        self.temp = temp
        self.plating = plating
        self.ids = {}
        self.all = []
        self.segs = []
        self.faces = []

    def register(self, key):
        return self.ids.setdefault(key, len(self.ids))

    def prepare(self, loads):
        self.sites = {l: [] for l in range(1, len(layers) + 1)}
        self.barrels = []
        for i, (nn, x, y, h, d) in enumerate(vias):
            if nn != self.n:
                continue
            key = "V" + str(i)
            self.barrels.append((key, x, y, h))
        for name, x, y, h in self.barrels:
            for l in self.sites:
                self.sites[l].append((x, y, h * 0.5, 0, 0, self.register((name, l))))
        for name in loads:
            p = pads[name]
            if not p.layer:
                barrel = next(k for k, x, y, _ in self.barrels if (x, y) == p.xy)
                self.ids[name] = self.ids[barrel, 1]
                continue

            x, y = p.xy
            if min(p.w, p.h) >= 0.4:
                w, h = min(0.35, p.w * 0.32), min(1.3, p.h * 0.32)
            else:
                w = h = 0
            r = min(0.09, p.w * 0.3, p.h * 0.3)
            pad = sh.box(x - w, y - h, x + w, y + h) if w else Point(x, y).buffer(r, 5)
            loc = self.sites[p.layer]
            touch = [
                i
                for i, (u, v, b, hw, hh, _) in enumerate(loc)
                if hw == hh == 0 and pad.distance(Point(u, v)) < b + 0.00001
            ]
            # A plated cap covered by the ideal solder contact has the same surface potential.
            idx = loc[touch[0]][-1] if touch else self.register((name, p.layer))
            for i in touch:
                u, v, b, hw, hh, j = loc[i]
                if j != idx:
                    for k in list(self.ids):
                        if self.ids[k] == j:
                            self.ids[k] = idx
                    loc[i] = (u, v, b, hw, hh, idx)
            self.ids[name] = self.ids[name, p.layer] = idx
            loc.append((x, y, r, w, h, idx))
        self.size = len(self.ids)
        for name, x, y, h in self.barrels:
            for l in range(1, len(layers)):
                r = (
                    R20
                    * (zmid[l + 1] - zmid[l])
                    / (math.pi * (h - self.plating) * self.plating)
                )
                self.segs.append(
                    (name, x, y, l, r, self.ids[name, l], self.ids[name, l + 1])
                )

    def mesh(self, step=0.24, tol=0.002):
        for l, sites in self.sites.items():
            if not sites:
                continue
            for g, contact in unpack(l, sites):
                xy, ix, st, areas, labels = fe(g, contact, step, tol)
                use = labels < 0
                k = np.count_nonzero(use)
                labels[use] = np.arange(k) + self.size
                self.size += k
                self.all.append((labels[ix], st * foil[l] / R20))
                self.faces.append((l, xy, ix, st, areas, labels))

    def solve(self, sources, loads, sense=()):

        self.prepare(list(dict.fromkeys([*sources, *loads, *sense])))
        self.mesh(self.step, self.tol)
        h = np.array([[a, b] for *_, a, b in self.segs], int).reshape(-1, 2)
        y = np.array(
            [[[1 / r, -1 / r], [-1 / r, 1 / r]] for *_, r, a, b in self.segs]
        ).reshape(-1, 2, 2)
        self.all.append((h, y))
        require(len(self.faces) > 0, "No connected copper")
        ii, jj, vv = map(
            np.concatenate,
            zip(
                *[
                    (
                        np.repeat(ids, ids.shape[1], axis=1).ravel(),
                        np.tile(ids, (1, ids.shape[1])).ravel(),
                        v.ravel(),
                    )
                    for ids, v in self.all
                ]
            ),
        )
        m = sp.coo_matrix((vv, (ii, jj)), shape=(self.size, self.size)).tocsr()

        def idx(k):
            return self.ids[k] if k in self.ids else self.ids[k, 1]

        known = np.unique([idx(k) for k in sources])
        rhs = np.zeros(self.size)
        for name, I in loads.items():
            rhs[idx(name)] += I
        mask = m.diagonal() > 1e-12
        mask[known] = False
        _, labels = sp.csgraph.connected_components(m, directed=False)
        connected = np.isin(labels, labels[known])
        require(
            all(connected[idx(k)] for k in [*loads, *sense]),
            "Disconnected load or sense pad",
        )
        mask &= connected
        x = np.zeros_like(rhs)
        x[mask] = spsolve(m[mask][:, mask], rhs[mask])
        residue = m @ x - rhs
        check = max(abs(residue[mask]))
        require(check < 1e-5, "DC residual exceeds tolerance")
        self.solution = x
        factor = tempfactor(self.temp)
        loss = np.dot(rhs, x) * factor
        taps = {
            name: float(x[idx(name)] * factor) for name in [*sources, *loads, *sense]
        }
        vi = sorted(
            [
                (float(abs(x[a] - x[b]) / r), k, u, v, l)
                for k, u, v, l, r, a, b in self.segs
            ],
            reverse=True,
        )
        require(
            abs(sum(residue[known]) + sum(loads.values())) < 1e-5,
            "Current balance error",
        )
        return dict(
            dropMv=taps,
            lossMw=loss,
            viaPeakA=vi[0][0] if vi else None,
            nodes=int(sum(mask)),
        )


def dc(c):
    loads = c["loadsA"]
    sources = c["sources"]
    sense = c.get("sense")
    require(
        isinstance(loads, dict)
        and loads
        and isinstance(sources, list)
        and sources
        and len(set(sources)) == len(sources),
        "Enter source and load pins",
    )
    require(
        all(k in pads for k in [*loads, *sources] + ([sense] if sense else []))
        and not set(loads).intersection(sources),
        "Check rail pad IDs and load/source overlap",
    )
    for k in loads:
        num(loads, k, 1e-6, 200)
    temp = num(c, "copperC", -40, 200)
    sheet = Sheet(temp)
    result = sheet.solve(sources, loads, [sense] if sense else [])
    current = sum(loads.values())
    ret = num(c, "returnMohm", 0, 5000) * current
    nominal = num(c, "supplyMv", 10, 100000)
    tol = num(c, "accuracyPct", 0, 25) / 100
    limits = c["limitsMv"]
    require(set(limits) == set(loads), "Set limitsMv for each load")
    rows = []
    for pin in loads:
        lo, hi = limits[pin]
        require(0 < lo < nominal < hi, "Invalid voltage limits")
        drop = result["dropMv"][pin] - result["dropMv"].get(sense, 0) + ret
        rows.append(
            dict(
                pin=pin,
                currentA=loads[pin],
                dropMv=drop,
                lowMv=nominal * (1 - tol) - drop,
                highMv=nominal * (1 + tol) - drop,
                minMv=lo,
                maxMv=hi,
            )
        )
    result.update(
        pins=rows,
        currentA=current,
        returnMv=ret,
        marginMv=min(
            min(r["lowMv"] - r["minMv"], r["maxMv"] - r["highMv"]) for r in rows
        ),
    )
    result["status"] = "SIM_RISK" if result["marginMv"] < 0 else "SIM_PASS"
    return result, sheet


def closed_loop(c, dc):
    """Switch-level constant-on-time buck with PI voltage and valley current feedback.
    All pins are separate full-current equivalent paths. No load feedforward.
    Evaluate both directions and both accuracy corners in the same time grid.
    """
    d = c["dynamic"]
    ctrl = d["controller"]
    require(ctrl["type"] == "cot-psm", "Unsupported controller")
    kp = num(ctrl, "kpAPerMv", 0.0001, 2)
    ki = num(ctrl, "kiAPerMvUs", 0.00001, 1)
    limit = num(ctrl, "peakA", 0.1, 100)
    valley = num(ctrl, "valleyA", 0.01, limit)
    high = num(ctrl, "highMohm", 0.01, 1000)
    low = num(ctrl, "lowMohm", 0.01, 1000)
    dcr = num(ctrl, "dcrMohm", 0.01, 1000)
    period = 1 / num(ctrl, "frequencyMHz", 0.05, 10)
    band = num(ctrl, "bandMv", 0.1, 500)
    deadline = num(ctrl, "recoverUs", 1, 50)
    delay = num(ctrl, "latencyNs", 0, 5000) / 1000
    dt = num(ctrl, "stepNs", 0.5, 5) / 1000
    vin = num(d, "vinMv", c["supplyMv"] + 1)
    L = num(d, "inductorNh", 1)
    path = num(d, "pathNh", 0.001)
    local = num(d, "localNh", 0)
    cs = num(d, "sourceUf", 0.01)
    cl = num(d, "loadUf", 0.01)
    rs = num(d, "sourceEsrMohm", 0)
    rl = num(d, "loadEsrMohm", 0)
    full = dc["currentA"]
    delta = full * num(d, "fraction", 0.001, 1)
    slew = num(d, "slewAUs", 0.01, 500)
    steps = ctrl.get("steps", 1)
    require(
        type(steps) is int and 1 <= steps <= 8, "steps must be an integer from 1 to 8"
    )
    pause = num(ctrl, "pauseUs", 0, 30) if steps > 1 else 0
    edge_duration = delta / (slew * steps)
    ramp = delta / slew + pause * (steps - 1)
    pins = dc["pins"]
    n = len(pins)
    require(
        n <= 64 and c.get("sense") and len(c["sources"]) == 1,
        "Need one source, sense pad and 1–64 loads",
    )
    resistance = np.tile([p["dropMv"] / full for p in pins], 4)
    require(min(resistance) >= 0, "Unsupported remote compensation")
    ref = np.repeat(
        [c["supplyMv"] * (1 + s * c["accuracyPct"] / 100) for s in (-1, 1, -1, 1)], n
    )
    require(vin > max(ref), "Insufficient buck headroom")
    direction = np.repeat([1.0, 1.0, -1.0, -1.0], n)
    start = np.where(direction > 0, full - delta, full)
    end = start + direction * delta
    ton = period * ref / vin
    require(
        dt * 12 <= min(min(ton), edge_duration)
        and dt * 10 < math.sqrt(path * min(cs, cl) / 1000),
        "Reduce stepNs for LC or slew resolution",
    )
    warm = round((max(30, period * 40) + period * num(ctrl, "phase", 0, 1)) / dt)
    count = math.ceil((ramp + deadline + max(10, period * 12)) / dt)
    require(
        (count + warm) <= 180000 and (count + warm) * n <= 2200000,
        "Reduce scenario size",
    )
    # State [iL, source capacitor mV, path current, local capacitor mV].
    # Trapezoidal integration for each switch position and each load path.
    matrices = []
    for on in (False, True):
        a = np.zeros((4 * n, 4, 4))
        a[:, 0, :] = [-(dcr + (high if on else low)) / L, -1 / L, rs / L, 0]
        a[:, 0, 0] -= rs / L
        a[:, 1, :] = [1000 / cs, 0, -1000 / cs, 0]
        a[:, 2, :] = [rs / path, 1 / path, 0, -1 / path]
        a[:, 2, 2] = -(rs + rl + resistance) / path
        a[:, 3, 2] = 1000 / cl
        inv = np.linalg.inv(np.eye(4) - a * (dt / 2))
        matrices.append(
            (
                2 * inv - np.eye(4),
                inv @ np.array([vin / L if on else 0, 0, 0, 0]) * dt,
                inv @ np.array([0, 0, rl / path, -1000 / cl]) * dt,
            )
        )
    # Precondition on the initial DC operating point, then discard warm-up.
    state = np.column_stack([start, ref, start, ref - resistance * start])
    bias = start - 0.5 * ton * (vin - ref) / L
    gate = np.zeros(4 * n)
    pending = np.zeros((round(delay / dt) + 1, 4 * n), dtype=bool)
    samples = np.empty((count, 4 * n))
    peak = np.zeros(4 * n)
    hits = np.zeros(4 * n, dtype=bool)
    pre = []
    last = start
    times = np.arange(1, count + 1) * dt
    change = sum(
        np.clip((times - i * (edge_duration + pause)) * slew, 0, delta / steps)
        for i in range(steps)
    )
    slopes = np.diff(change, prepend=0) / dt
    for j in range(-warm, count):
        il, v1, ip, v2 = state.T
        sense = v1 + rs * (il - ip)
        error = ref - sense
        bias = np.clip(bias + ki * error * dt, -limit, limit)
        slot = j % len(pending)
        pending[slot] = (il <= bias + kp * error) & ((il > 0) | (sense < ref))
        fire = pending[(slot + 1) % len(pending)] & (gate <= 0) & (il < valley)
        gate = np.where(fire, ton, gate)
        gate[il >= limit] = 0
        on = gate > 0
        gate -= dt
        # The external load enters only the plant. Feedback sees voltage and current.
        load = start + direction * change[j] if j >= 0 else start
        mid = (load + last) * 0.5
        off, highside = [
            np.einsum("ijk,ik->ij", m, state) + b + z * mid[:, None]
            for m, b, z in matrices
        ]
        state = np.where(on[:, None], highside, off)
        state[:, 0] = np.maximum(state[:, 0], 0)
        last = load
        out = state[:, 3] + rl * (state[:, 2] - load)
        if -round(5 / dt) <= j < 0:
            pre.append(out)
        if j >= 0:
            samples[j] = out - local * direction * slopes[j]
            peak = np.maximum(peak, state[:, 0])
            hits |= state[:, 0] >= limit
    require(np.isfinite(samples).all(), "Unbounded switch solution")
    pre_error = np.max(abs(np.asarray(pre) - (ref - resistance * start)))
    target = ref - resistance * end
    outside = abs(samples - target) > band
    last_bad = count - np.argmax(outside[::-1], axis=0)
    recovery = np.where(outside.any(axis=0), last_bad * dt, 0)
    failed = bool(np.any(recovery > deadline + ramp) or pre_error > band or hits.any())
    traces = {}
    for k, name in [(0, "up"), (2 * n, "down")]:
        yy = samples[:, k : k + 2 * n]
        lower = np.tile([p["minMv"] for p in pins], 2)
        upper = np.tile([p["maxMv"] for p in pins], 2)
        under = yy.min(axis=0) - lower
        over = upper - yy.max(axis=0)
        # Show overshoot on unload and droop on load, prioritizing violations.
        is_low = (
            (name == "up")
            if min(under.min(), over.min()) >= 0
            else under.min() <= over.min()
        )
        idx = int(np.argmin(under if is_low else over))
        y = yy[:, idx]
        j = int(y.argmin() if is_low else y.argmax())
        margin = (under if is_low else over)[idx]
        failed |= bool(margin < 0)
        # Min/max envelope keeps the switching ripple and the global excursion.
        groups = np.array_split(np.arange(count), 200)
        pick = sorted(
            set(
                [0, count - 1, j]
                + [int(g[f(y[g])]) for g in groups for f in [np.argmin, np.argmax]]
            )
        )
        section = slice(k, k + 2 * n)
        traces[name] = dict(
            pin=pins[idx % n]["pin"],
            limitMv=float((lower if is_low else upper)[idx]),
            marginMv=margin,
            extremeMv=y[j],
            timeUs=(j + 1) * dt,
            referenceMv=ref[k + idx],
            minMarginMv=under.min(),
            maxMarginMv=over.min(),
            recoveryUs=None
            if max(recovery[section]) >= count * dt
            else max(0.0, float(max(recovery[section])) - ramp),
            peakA=max(peak[section]),
            samples=np.column_stack([(np.array(pick) + 1) * dt, y[pick]])
            .round(5)
            .tolist(),
        )
    return dict(
        status="SIM_RISK" if failed else "SIM_PASS",
        model="cot-psm",
        preErrorMv=pre_error,
        currentLimit=bool(hits.any()),
        **traces,
    )


def transient(c, dc):
    if "controller" in c["dynamic"]:
        return closed_loop(c, dc)
    d = c["dynamic"]
    I = dc["currentA"]
    fraction = num(d, "fraction", 0.001, 1)
    delta = I * fraction
    slew = num(d, "slewAUs", 0.01, 500)
    delay = num(d, "delayUs", 0, 10)
    c1 = num(d, "sourceUf", 0.01)
    c2 = num(d, "loadUf", 0.01)
    L = num(d, "pathNh", 0.001)
    local = num(d, "localNh", 0)
    rs = num(d, "sourceEsrMohm", 0)
    rl = num(d, "loadEsrMohm", 0)
    inductance = num(d, "inductorNh", 1)
    vin = num(d, "vinMv", c["supplyMv"] + 1)
    traces = []
    for sign in [1, -1]:
        key = "minMv" if sign == 1 else "maxMv"
        slope = min(
            slew, ((vin - c["supplyMv"]) if sign > 0 else c["supplyMv"]) / inductance
        )
        duration = max(8, delay + delta / slope + 4)
        dt = min(0.002, delta / slew / 16, math.sqrt(L * min(c1, c2) / 1000) / 24)
        require(
            duration / dt <= 30000 and len(dc["pins"]) * duration / dt < 1.5e6,
            "Transient exceeds time grid budget",
        )
        t = np.linspace(0, duration, math.ceil(duration / dt) + 1)
        load = sign * np.clip(t * slew, 0, delta)
        reg = sign * np.clip((t - delay) * slope, 0, delta)
        critical = None
        for p in dc["pins"]:
            R = p["dropMv"] / I
            require(R >= 0, "Remote compensation needs an explicit AC model")
            vi = p["lowMv"] + p["dropMv"] * fraction if sign > 0 else p["highMv"]
            model = StateSpace(
                [
                    [0, 0, -1000 / c1],
                    [0, 0, 1000 / c2],
                    [1 / L, -1 / L, -(R + rs + rl) / L],
                ],
                [[1000 / c1, 0], [0, -1000 / c2], [rs / L, rl / L]],
                [[0.0, 1.0, rl]],
                [[0.0, -rl]],
            )
            _, v, x = lsim(model, np.column_stack([reg, load]), t)
            require(
                abs(
                    (x[-1, 0] * c1 + x[-1, 1] * c2) / 1000 - np.trapezoid(reg - load, t)
                )
                < 1e-5,
                "Charge balance error",
            )
            y = vi + v - local * sign * slew * (t < delta / slew)
            j = int(np.argmin(sign * y))
            margin = sign * (y[j] - p[key])
            if critical is None or margin < critical["marginMv"]:
                indices = np.unique(
                    np.r_[np.linspace(0, len(t) - 1, 240, dtype=int), j]
                )
                critical = dict(
                    pin=p["pin"],
                    marginMv=margin,
                    limitMv=p[key],
                    extremeMv=y[j],
                    timeUs=t[j],
                    samples=np.column_stack([t[indices], y[indices]]).round(5).tolist(),
                )
        traces.append(critical)
    return dict(
        status="SIM_RISK" if min(r["marginMv"] for r in traces) < 0 else "SIM_PASS",
        up=traces[0],
        down=traces[1],
    )


def thermal(s, c, sheet):
    d = c["thermal"]
    outline = s["outline"]
    require(len(outline) == 1, "Single rectangular PCB outline required")
    edge = outline[0]
    if edge.get("kind") == "rect":
        x, y = xy(edge)
        board = sh.box(x, y, x + edge["widthMil"] * mil, y + edge["heightMil"] * mil)
    else:
        require(edge.get("closed"), "Open PCB outline")
        board = sh.Polygon([xy(p) for p in edge["points"]])
    require(
        board.is_valid and board.equals(board.envelope),
        "Thermal grid requires rectangular outline",
    )
    x0, y0, x1, y1 = board.bounds
    width = x1 - x0
    height = y1 - y0
    nx = round(80 * width / max(width, height))
    ny = round(80 * height / max(width, height))
    require(
        min(nx, ny) >= 8 and len(layers) <= 8,
        "Thermal grid supports up to 8 layers and aspect ratio 10",
    )
    hx = width / nx
    hy = height / ny
    x, y = np.meshgrid(x0 + (np.arange(nx) + 0.5) * hx, y0 + (np.arange(ny) + 0.5) * hy)
    ids = np.arange(len(layers) * ny * nx).reshape(len(layers), ny, nx)

    def index(l, u, v):
        require(
            np.all((u >= x0) & (u < x1) & (v >= y0) & (v < y1)), "Outside board bounds"
        )
        return ids[
            np.asarray(l) - 1,
            ((v - y0) / hy).astype(int)
            if isinstance(v, np.ndarray)
            else int((v - y0) / hy),
            np.asarray((u - x0) / hx, dtype=int),
        ]

    q = np.zeros(ids.size)
    v = sheet.solution
    for l, xy0, ix, st, _, labels in sheet.faces:
        a = v[labels[ix]]
        a = a - a[:, 0:1]
        power = np.einsum("ij,ijk,ik->i", a, st, a) * foil[l] / R20
        np.add.at(q, index(l, *xy0[ix].mean(1).T), power / 1000)
    for _, u, b, l, r, i, j in sheet.segs:
        q[index(np.array([l, l + 1]), u, b)] += (v[i] - v[j]) ** 2 / r / 2000
    require(
        abs(
            q.sum() * 1000
            - float(
                sheet.solution[[sheet.ids[k] for k in c["loadsA"]]]
                @ np.array(list(c["loadsA"].values()))
            )
        )
        < 0.001,
        "Heat balance error",
    )
    extra = np.zeros_like(q)
    for source in d["heatSources"]:
        watts = num(source, "watts", 0, 1000)
        radius = num(source, "sideMm", 0.1, 500) / 2
        pp = [p for p in s["pads"] if p["designator"] == source["ref"]]
        require(
            pp and len(set(p["layer"] for p in pp)) == 1,
            "Heat source needs one SMD component",
        )
        u, b = np.mean([xy(p) for p in pp], axis=0)
        m = np.clip(radius + hx / 2 - abs(x - u), 0, hx) * np.clip(
            radius + hy / 2 - abs(y - b), 0, hy
        )
        require(m.sum() > 0, "Missing heat source area")
        extra[ids[layers.index(pp[0]["layer"])]] += watts * m / m.sum()
    z = zmid[1:]
    k = []
    for l in range(len(layers)):
        g = sh.union_all([*other[l + 1], copper.get(l + 1, sh.Polygon())])
        sh.prepare(g)
        frac = (
            sum(
                sh.contains_xy(g, x + i * hx / 8, y + j * hy / 8).astype(float)
                for i in [-3, -1, 1, 3]
                for j in [-3, -1, 1, 3]
            )
            / 16
        )
        k.append((380 * foil[l + 1] * frac + 0.30 * np.gradient(z)[l]) / 1000)
    k = np.array(k)
    edges = []

    def link(a, b, g):
        edges.append((a.ravel(), b.ravel(), np.broadcast_to(g, a.shape).ravel()))

    for axis, scale in [(1, hx / hy), (2, hy / hx)]:
        a, b = (
            np.take(k, range(k.shape[axis] - 1), axis),
            np.take(k, range(1, k.shape[axis]), axis),
        )
        link(
            np.take(ids, range(k.shape[axis] - 1), axis),
            np.take(ids, range(1, k.shape[axis]), axis),
            2 * scale * a * b / (a + b),
        )
    link(ids[:-1], ids[1:], 0.30 * hx * hy / np.diff(z)[:, None, None] / 1000)
    for _, u, b, h, _ in vias:
        j = index(np.arange(1, len(layers) + 1), u, b)
        link(j[:-1], j[1:], 380 * math.pi * (h - plating) * plating / np.diff(z) / 1000)
    a, b, g = [np.concatenate(v) for v in zip(*edges)]
    M = sp.coo_matrix(
        (np.r_[g, g, -g, -g], (np.r_[a, b, a, b], np.r_[a, b, b, a])),
        shape=(ids.size, ids.size),
    ).tocsc()
    sink = np.zeros(ids.size)
    sink[ids[[0, -1]]] = num(d, "h", 1, 500) * hx * hy * 1e-6
    ambient = num(d, "ambientC", -40, 150)
    rise = spsolve(M + sp.diags(sink), np.column_stack([q, extra]))
    factor = 1.0
    for _ in range(60):
        temp = ambient + rise[:, 0] * factor + rise[:, 1]
        new = tempfactor(temp.max())
        if abs(new - factor) < 1e-6:
            break
        factor = new
    require(
        abs(new - factor) < 1e-6
        and abs(sink @ (temp - ambient) - q.sum() * factor - extra.sum()) < 1e-5,
        "Thermal convergence error",
    )
    l, j, i = np.unravel_index(temp.argmax(), ids.shape)
    return dict(
        status="SIM_RISK"
        if temp.max() > num(d, "limitC", ambient, 300)
        else "SIM_PASS",
        peakC=temp.max(),
        riseC=temp.max() - ambient,
        layer=int(l + 1),
        xMm=x[j, i],
        yMm=y[j, i],
        bounds=[x0, y0, x1, y1],
        grid=temp.reshape(ids.shape).round(2).tolist(),
    )


def unknown(e):
    return dict(
        status="UNKNOWN",
        reason=("Missing: " + str(e))
        if isinstance(e, KeyError)
        else str(e)[:160] or "Invalid geometry",
    )


def run(req):
    s = req["board"]
    c = req["conditions"]
    geometry(s, c)
    result, sheet = dc(c)
    report = dict(dc=result)
    for key, solve in [
        ("dynamic", lambda: transient(c, result)),
        ("thermal", lambda: thermal(s, c, sheet)),
    ]:
        try:
            report[key] = solve()
        except Exception as e:
            report[key] = unknown(e)
    return report


if __name__ == "__main__":
    try:
        print(json.dumps(run(json.load(sys.stdin)), allow_nan=False))
    except Exception as e:
        print(json.dumps(unknown(e)))
