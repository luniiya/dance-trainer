# /// script
# requires-python = ">=3.11,<3.13"
# dependencies = ["rtmlib==0.0.16", "onnxruntime", "mediapipe", "numpy", "scipy", "opencv-python"]
# ///
"""Tracks every dancer in a video once, so playback needs no live detection.

RTMPose places the 2D joints, a tracker keeps dancers apart, and MediaPipe
supplies the 3D joints the scoring compares (the webcam side uses it too).

Usage: uv run tools/precompute.py ../videos/song.mp4 [--start S] [--seconds N]
Writes song.poses.json and song.poses.bin beside the video.
"""
import argparse, json, time
from pathlib import Path

import cv2
import mediapipe as mp
import numpy as np
from rtmlib import RTMPose, YOLOX
from scipy.optimize import linear_sum_assignment

URL = "https://download.openmmlab.com/mmpose/v1/projects/rtmposev1/onnx_sdk/"
DET = URL + "yolox_m_8xb8-300e_humanart-c2c7a14a.zip"
POSE = URL + "rtmpose-m_simcc-body7_pt-body7-halpe26_700e-256x192-4d3e73dd_20230605.zip"
MODEL = Path(__file__).parent.parent / "public/models/pose_landmarker_lite.task"
FPS = 15
MAX_PEOPLE = 9
# Halpe26 index -> BlazePose index
MAP = {0: 0, 3: 7, 4: 8, 5: 11, 6: 12, 7: 13, 8: 14, 9: 15, 10: 16, 11: 23, 12: 24,
       13: 25, 14: 26, 15: 27, 16: 28, 20: 31, 21: 32, 24: 29, 25: 30}
BODY = list(range(5, 17))


def look(frame, k, s):
    """Colour of the shirt and trousers: tells members from backup dancers."""
    out = []
    for a, b in ((5, 12), (6, 11), (11, 13), (12, 14)):
        for f in (0.35, 0.65):
            x, y = (k[a] * (1 - f) + k[b] * f).astype(int)
            p = frame[max(0, y - 3):y + 4, max(0, x - 3):x + 4]
            out.append(p.reshape(-1, 3).mean(0) if p.size else np.full(3, 128.0))
    return np.array(out).ravel() / 255


class Track:
    def __init__(self, i, k, s, c):
        self.i, self.k, self.s, self.c = i, k, s, c
        self.v = np.zeros(2)
        self.frames = {}
        self.last = i

    def predict(self, i):
        return self.k + self.v * min(i - self.last, 5)

    def add(self, i, k, s, c, extra):
        dt = max(1, i - self.last)
        if i > self.last:
            self.v = 0.6 * self.v + 0.4 * (np.median(k[BODY], 0) - np.median(self.k[BODY], 0)) / dt
        self.k, self.s, self.last = k, s, i
        self.c = 0.95 * self.c + 0.05 * c
        self.frames[i] = extra


def size(k):
    return max(40.0, float(np.linalg.norm(np.ptp(k[BODY], axis=0))))


def cost(t, i, k, c):
    d = np.median(np.linalg.norm(t.predict(i)[BODY] - k[BODY], axis=1)) / size(k)
    gap = i - t.last
    limit = 0.45 + 0.03 * min(gap, 15)
    if d > limit:
        return 1e3
    return d + 1.2 * float(np.abs(t.c - c).mean()) + 0.01 * gap


def world3d(landmarker, frame, k):
    lo, hi = k[BODY + [0]].min(0), k[BODY + [0]].max(0)
    cx, cy = (lo + hi) / 2
    a = [MAP[j] for j in BODY]
    # A wide crop suits most poses; a tight one shuts out neighbours.
    for pad in (1.4, 1.15):
        side = max(hi - lo) * pad
        z = 384 / side
        m = np.float32([[z, 0, 192 - cx * z], [0, z, 192 - cy * z]])
        crop = cv2.cvtColor(cv2.warpAffine(frame, m, (384, 384)), cv2.COLOR_BGR2RGB)
        r = landmarker.detect(mp.Image(image_format=mp.ImageFormat.SRGB, data=crop))
        if not r.pose_landmarks:
            continue
        got = np.array([[p.x, p.y] for p in r.pose_landmarks[0]]) * side + [cx - side / 2, cy - side / 2]
        # In a crowd the crop can hold two people; keep it only if it is the same one.
        if np.median(np.linalg.norm(got[a] - k[BODY], axis=1)) < 0.13 * size(k):
            return np.array([[p.x, p.y, p.z] for p in r.pose_world_landmarks[0]])
    return None


def fill(track):
    """Bridges short dropouts and gives every frame 3D joints.

    Where MediaPipe had no answer, the accurate 2D joints supply width and
    height, and depth is carried over from the nearest frame that had it.
    """
    raw = track.frames
    a = [MAP[j] for j in BODY]
    known = sorted(raw)
    with3d = [i for i in known if raw[i][2] is not None]
    ratio = [np.linalg.norm(np.ptp(raw[i][2][a][:, :2], axis=0)) / size(raw[i][0]) for i in with3d]
    metres = float(np.median(ratio)) if ratio else 0.0
    out = {}
    for x, i in enumerate(known):
        k, s, w = raw[i]
        if w is None:
            w = np.zeros((33, 3))
            near = min(with3d, key=lambda q: abs(q - i), default=None)
            if near is not None and abs(near - i) <= 8:
                w[:, 2] = raw[near][2][:, 2]
            hip = (k[11] + k[12]) / 2
            for h, b in MAP.items():
                w[b, :2] = (k[h] - hip) * (metres or 1.6 / size(k))
        out[i] = (k, s, w)
    for p, q in zip(known, known[1:]):
        if 1 < q - p <= 6:
            for i in range(p + 1, q):
                f = (i - p) / (q - p)
                out[i] = tuple(u * (1 - f) + v * f for u, v in zip(out[p], out[q]))
    return out


def save(out, tracks, W, H, total, reached):
    """Writes everything tracked so far; also called midway, so a song can be used early."""
    tracks = [t for t in tracks if len(t.frames) >= FPS]
    dancers, blobs, offset = [], [], 0
    for t in tracks:
        lo, hi = min(t.frames), max(t.frames)
        data = np.full((hi - lo + 1, 33, 6), np.nan, np.float32)
        for i, (k, s, w3) in fill(t).items():
            f = np.zeros((33, 6), np.float32)
            for h, b in MAP.items():
                # RTMPose scores run lower than the 0.4 visibility the app expects.
                f[b, :3] = k[h][0] / W, k[h][1] / H, min(1.0, s[h] * 1.1)
            f[:, 3:] = w3
            data[i - lo] = f
        c = np.array([np.median(k[BODY], 0) for k, _, _ in t.frames.values()])
        dancers.append(dict(id=t.id, firstFrame=lo, frames=len(data), offset=offset,
                            seen=len(t.frames), height=round(float(np.median([size(k) for k, _, _ in t.frames.values()])) / H, 3),
                            has3d=round(sum(w is not None for *_, w in t.frames.values()) / len(t.frames), 2),
                            x=round(float(c[:, 0].mean()) / W, 3)))
        blobs.append(data.tobytes())
        offset += data.size
    Path(f"{out}.poses.tmp").write_bytes(b"".join(blobs))
    Path(f"{out}.poses.tmp").replace(f"{out}.poses.bin")
    Path(f"{out}.poses.json").write_text(json.dumps(dict(version=1, fps=FPS, totalFrames=total, reached=reached, dancers=dancers)))
    return dancers


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("video", type=Path)
    ap.add_argument("--start", type=float, default=0)
    ap.add_argument("--seconds", type=float, default=1e9)
    ap.add_argument("--out", type=Path)
    a = ap.parse_args()
    out = a.out or a.video.with_suffix("")

    det = YOLOX(DET, model_input_size=(640, 640), backend="onnxruntime", device="cpu")
    pose = RTMPose(POSE, model_input_size=(192, 256), backend="onnxruntime", device="cpu")
    V = mp.tasks.vision
    lm = V.PoseLandmarker.create_from_options(V.PoseLandmarkerOptions(
        base_options=mp.tasks.BaseOptions(model_asset_path=str(MODEL)), num_poses=1,
        min_pose_detection_confidence=0.3, min_pose_presence_confidence=0.3))

    cap = cv2.VideoCapture(str(a.video))
    src = cap.get(cv2.CAP_PROP_FPS)
    W, H = int(cap.get(3)), int(cap.get(4))
    dur = cap.get(cv2.CAP_PROP_FRAME_COUNT) / src
    total = int(dur * FPS)
    first, end = int(a.start * FPS), min(total, int((a.start + a.seconds) * FPS))
    live, done, n, made = [], [], -1, 0
    began = time.time()
    for i in range(first, end):
        want = round(i / FPS * src)
        while n < want:
            if not cap.grab():
                break
            n += 1
        ok, frame = cap.retrieve()
        if not ok:
            break
        boxes = np.asarray(det(frame)).reshape(-1, 4)
        boxes = boxes[np.argsort(-(boxes[:, 3] - boxes[:, 1]))][:MAX_PEOPLE]
        people = []
        if len(boxes):
            ks, ss = pose(frame, bboxes=boxes.tolist())
            for k, s in zip(ks, ss):
                if s[BODY].mean() < 0.35:
                    continue
                if any(np.median(np.linalg.norm(k[BODY] - q[0][BODY], axis=1)) < 0.06 * size(k) for q in people):
                    continue  # the same person found twice
                people.append((k, s, look(frame, k, s)))
        used = set()
        if live and people:
            C = np.array([[cost(t, i, k, c) for k, s, c in people] for t in live])
            for r, q in zip(*linear_sum_assignment(C)):
                if C[r, q] < 1e3:
                    used.add(q)
                    k, s, c = people[q]
                    live[r].add(i, k, s, c, (k, s, world3d(lm, frame, k)))
        for q, (k, s, c) in enumerate(people):
            if q not in used:
                t = Track(i, k, s, c)
                t.add(i, k, s, c, (k, s, world3d(lm, frame, k)))
                t.id, made = made, made + 1
                live.append(t)
        done += [t for t in live if i - t.last > FPS]
        live = [t for t in live if i - t.last <= FPS]
        if (i - first) % 75 == 74:
            el = time.time() - began
            print(f"{(i - first + 1) / (end - first):.0%}  {(i - first + 1) / el:.1f} frames/s  "
                  f"{(end - i) * el / (i - first + 1):.0f}s left  {len(people)} people", flush=True)
        if (i - first) % 150 == 149:
            save(out, done + live, W, H, total, i + 1)

    dancers = save(out, done + live, W, H, total, total)
    print(f"{len(dancers)} tracks in {time.time() - began:.0f}s")
    for d in dancers[:14]:
        print(d)


main()
