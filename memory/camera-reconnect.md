---
name: camera-reconnect
description: Why the webcam freezes when the laptop is moved and how the app recovers
type: fact
---

- Moving the laptop made the built-in USB camera disconnect for 2 s; the page kept showing it as running. *(as of 2026-12-23)*
- `WebcamPanel.tsx` checks every 1.5 s for an ended track or a picture that has stopped, and reopens the camera until it works. *(as of 2026-12-23)*

See [[controller]].
