---
name: build-up-mode
description: How the growing loop, away pause and same-member tracking work
type: decision
---

- Build up (`mode grow [level]`) always loops from 0. Odd levels are half speed, even ones full speed, then 3 more seconds. Two seconds of rest before each lap. *(as of 2026-12-23)*
- The camera picture is hidden there; only wrong limbs are painted, on the dancer. *(as of 2026-12-23)*
- Playback pauses after 10 s with nobody in view. A body must move before it counts, because bedding was taken for a person. *(as of 2026-12-23)*
- `tools/members.py` uses outfits and a hand-written `<song>.members.json` to keep members apart. Rerun it after a new bake, which overwrites its result. *(as of 2026-12-23)*
- Hand signs need a 3 s hold. *(as of 2026-12-23)*

See [[controller]] and [[precomputed-dancers]].
