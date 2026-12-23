---
name: precomputed-dancers
description: How dancers are tracked ahead of time and why these models were chosen
type: decision
---

- `uv run tools/precompute.py ../videos/song.mp4` writes `song.poses.json` and `song.poses.bin` beside the video; the app loads them by video name. *(as of 2026-12-23)*
- RTMPose (Apache-2.0) gives the 2D joints and runs on a CPU, at about 2 frames/s. MediaPipe gives the 3D joints, because the webcam side is scored with them too. SAM 3D Body was passed over: gated licence, NVIDIA GPU. *(as of 2026-12-23)*
- Step-by-step mode needs this data. See [[controller]] for driving it.
