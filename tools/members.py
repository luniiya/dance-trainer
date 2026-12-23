# /// script
# requires-python = ">=3.11,<3.13"
# dependencies = ["numpy", "opencv-python", "scikit-learn"]
# ///
"""Keeps each member the same person for a whole song.

The tracker numbers people anew whenever they leave the shot, and can swap two
who cross. Given a few examples of each member, this learns their outfits and
follows each one through every detection.

Usage: uv run tools/members.py ../videos/song.mp4
Needs song.members.json beside the video:
  {"members": {"Name": [[track, from, to], ...]}}   times in seconds
Adds the members to song.poses.json / .bin ahead of the raw tracks.
"""
import json, sys, warnings
from pathlib import Path

import cv2
import numpy as np
from sklearn.linear_model import LogisticRegression
from sklearn.model_selection import cross_val_score, GroupKFold
from sklearn.pipeline import make_pipeline
from sklearn.preprocessing import StandardScaler

warnings.filterwarnings("ignore", category=FutureWarning)

STRIDE = 33 * 6
LS, RS, LE, RE, LW, RW, LH, RH, LK, RK, LA, RA, LF, RF = 11, 12, 13, 14, 15, 16, 23, 24, 25, 26, 27, 28, 31, 32
BODY = [LS, RS, LE, RE, LH, RH, LK, RK, LA, RA]
ABSENT = 1.2      # cost per frame of a member being out of shot
JUMP = 9.0        # cost of leaving one position for an unrelated one


def look(img, p):
    """Sleeve length, shoes, waistband: what tells matching outfits apart."""
    H, W = img.shape[:2]
    q = p[:, :2] * [W, H]
    torso = max(20.0, np.linalg.norm((q[LS] + q[RS] - q[LH] - q[RH]) / 2))
    r = max(2, int(torso * 0.05))

    def patch(c, k=1.0):
        x, y = int(c[0]), int(c[1])
        n = max(2, int(r * k))
        z = img[max(0, y - n):y + n + 1, max(0, x - n):x + n + 1]
        return z.reshape(-1, 3).astype(np.float32) if z.size else np.full((1, 3), 128, np.float32)

    f = []
    for a, b in ((LS, LE), (RS, RE)):
        for t in (0.1, 0.3, 0.5, 0.7, 0.9):
            m = np.median(patch(q[a] * (1 - t) + q[b] * t), 0)
            f += [m.mean(), m[2] - m[0]]  # brightness, warmth: skin or cloth
    f = [np.sort([f[i], f[i + 10]]) for i in range(10)]  # either arm may be hidden
    for a, t in ((LF, 0), (RF, 0), (LA, 0)):
        z = patch(q[a], 1.6).mean(1)
        f.append(np.percentile(z, [15, 50, 85]))
    hip, chest = (q[LH] + q[RH]) / 2, (q[LS] + q[RS]) / 2
    for t in (-0.25, -0.1, 0.0, 0.1, 0.2):
        z = patch(hip * (1 - t) + chest * t, 2.2).mean(1)
        f.append(np.percentile(z, [5, 50, 95]))
    f.append(np.median(patch(hip * 0.35 + chest * 0.65, 3), 0))
    return np.concatenate([np.ravel(x) for x in f])


def main():
    video = Path(sys.argv[1])
    base = video.with_suffix("")
    meta = json.loads(Path(f"{base}.poses.json").read_text())
    raw = np.fromfile(f"{base}.poses.bin", np.float32)
    seeds = json.loads(Path(f"{base}.members.json").read_text())["members"]
    fps, names = meta["fps"], list(seeds)
    tracks = [d for d in meta["dancers"] if "name" not in d]
    data = {d["id"]: raw[d["offset"]:d["offset"] + d["frames"] * STRIDE].reshape(-1, 33, 6) for d in tracks}

    total = meta["totalFrames"]
    people = [[] for _ in range(total)]
    cap = cv2.VideoCapture(str(video))
    src, n, img = cap.get(cv2.CAP_PROP_FPS), -1, None
    for i in range(min(total, meta.get("reached", total))):
        while n < round(i / fps * src) and cap.grab():
            n += 1
        ok, img = cap.retrieve()
        if not ok:
            break
        for d in tracks:
            j = i - d["firstFrame"]
            if 0 <= j < d["frames"] and not np.isnan(data[d["id"]][j, 0, 0]):
                p = data[d["id"]][j]
                people[i].append((d["id"], p, look(img, p)))

    X, y, g = [], [], []
    for m, name in enumerate(names):
        for s, (tid, a, b) in enumerate(seeds[name]):
            for i in range(int(a * fps), int(b * fps)):
                for t, _, f in people[i]:
                    if t == tid:
                        X.append(f); y.append(m); g.append(m * 100 + s)
    # Anyone in dark clothes is not one of the members.
    dark = [f for i in range(total) for _, _, f in people[i] if f[-3:].mean() < 70]
    dark = dark[:: max(1, len(dark) // 600)]
    X += dark; y += [len(names)] * len(dark); g += [9000 + i % 5 for i in range(len(dark))]
    X, y, g = np.array(X), np.array(y), np.array(g)
    model = make_pipeline(StandardScaler(), LogisticRegression(C=0.05, max_iter=3000, class_weight="balanced"))
    score = cross_val_score(model, X, y, groups=g, cv=GroupKFold(4), scoring="accuracy")
    print(f"{len(X)} examples; right on unseen stretches: {score.mean():.0%} per single frame")
    model.fit(X, y)

    logp = []
    for ps in people:
        lp = np.log(np.clip(model.predict_proba(np.array([f for *_, f in ps])), 1e-3, 1)) if ps else np.zeros((0, len(names) + 1))
        logp.append(lp)

    def centre(p):
        return np.median(p[BODY, :2] * [16 / 9, 1], 0)

    def height(p):
        return max(0.08, float(np.linalg.norm(np.ptp(p[BODY, :2] * [16 / 9, 1], axis=0))))

    # Follow each member through all detections at once, surest member first.
    taken = [set() for _ in range(total)]
    order = sorted(range(len(names)), key=lambda m: -np.mean([lp[:, m].max() if len(lp) else -5 for lp in logp]))
    paths = {}
    for m in order:
        cost, back = [], []
        for i in range(total):
            ps = people[i]
            emit = np.array([0.35 * -logp[i][k, m] + (4 if k in taken[i] else 0) for k in range(len(ps))] + [ABSENT])
            if i == 0:
                cost.append(emit); back.append(np.zeros(len(emit), int)); continue
            prev, T = people[i - 1], np.zeros((len(people[i - 1]) + 1, len(ps) + 1))
            for a in range(len(prev)):
                for b in range(len(ps)):
                    if prev[a][0] == ps[b][0]:
                        # Same track, unless the body leapt: that is a swap.
                        d = np.linalg.norm(centre(prev[a][1]) - centre(ps[b][1])) / height(ps[b][1])
                        T[a, b] = 0 if d < 0.25 else 2
                    else:
                        d = np.linalg.norm(centre(prev[a][1]) - centre(ps[b][1])) / height(ps[b][1])
                        T[a, b] = min(JUMP, 2.5 + 12 * d)
            T[:-1, -1] = 2.5
            T[-1, :-1] = 2.5
            tot = cost[-1][:, None] + T
            back.append(tot.argmin(0)); cost.append(tot.min(0) + emit)
        k = int(cost[-1].argmin())
        path = [0] * total
        for i in range(total - 1, -1, -1):
            path[i] = k if k < len(people[i]) else -1
            if path[i] >= 0:
                taken[i].add(k)
            k = int(back[i][k])
        paths[m] = path

    dancers, blobs, offset = [], [], 0
    for m, name in enumerate(names):
        out = np.full((total, 33, 6), np.nan, np.float32)
        for i, k in enumerate(paths[m]):
            if k >= 0:
                out[i] = people[i][k][1]
        seen = ~np.isnan(out[:, 0, 0])
        idx = np.flatnonzero(seen)
        for a, b in zip(idx, idx[1:]):  # short gaps only; longer ones are real absences
            if 1 < b - a <= 8:
                for i in range(a + 1, b):
                    f = (i - a) / (b - a)
                    out[i] = out[a] * (1 - f) + out[b] * f
        sure = [np.exp(logp[i][k, m]) for i, k in enumerate(paths[m]) if k >= 0]
        dancers.append(dict(id=1000 + m, name=name, firstFrame=0, frames=total, offset=offset, seen=int(seen.sum()),
                            height=0.6, x=0.5))
        blobs.append(out); offset += out.size
        print(f"{name}: in shot {seen.mean():.0%} of the song, outfit match {np.mean(sure):.0%}")
    for d in tracks:
        a = data[d["id"]]
        dancers.append({**d, "offset": offset}); blobs.append(a); offset += a.size
    out = Path(sys.argv[2]) if len(sys.argv) > 2 else base
    Path(f"{out}.members.tmp").write_bytes(b"".join(b.tobytes() for b in blobs))
    Path(f"{out}.members.tmp").replace(f"{out}.poses.bin")
    Path(f"{out}.poses.json").write_text(json.dumps({**meta, "dancers": dancers}))


main()
