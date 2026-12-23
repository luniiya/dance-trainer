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
- Sides: what is on screen decides. `crossedSides` in `src/pose/skeleton.ts` takes the Mirror button into account; before, copying a flipped video scored 43 instead of 100. *(as of 2026-12-23)*
- Mirror is remembered per video (`dance-mirror:<file>`); already mirrored tutorials need it off. *(as of 2026-12-23)*
- Hand signs: the hand model needs room. A crop twice the old size read a real 👍 in 10 of 13 frames instead of 2, with no false signs in 40 dancing frames; gaps up to 0.6 s no longer cost hold time. In `src/pose/gestures.ts`. *(as of 2026-12-23)*
- The loop no longer always starts at 0: it holds the last 3 s learnt plus 3 new ones (0-3, 0-6, 3-9, 6-12 …), then each half, then the whole dance, all slow then full speed. The user asked for this because the opening got all the practice. In `src/lib/levels.ts`. *(as of 2026-12-23)*
- ✋ now also pauses while playing; a sign must be held still, so travelling dance hands reset it. *(as of 2026-12-23)*
- The away pause is gone, see [[hand-signs]]. *(as of 2026-12-23)*
