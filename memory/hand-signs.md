---
name: hand-signs
description: Which hand signs exist, when they work, and what made them unreliable
type: fact
---

- Held still for 3 s: 👍 next level, ✌️ back, ✋ pause or play. ☝️ is ignored in Build up because dances are full of pointing. *(as of 2026-12-23)*
- They were unreliable because the picture given to the hand model was cropped too tightly, and blurry frames undid the hold. *(as of 2026-12-23)*
- Not tested: whether real choreography can set off ✋ by accident while playing. The check was stopped for taking too long. *(as of 2026-12-23)*

See [[build-up-mode]].
- ✋ no longer pauses in Build up, only un-pauses: the user found the dance kept pausing itself. Do not bring it back; pausing is Space or leaving the picture for 10 s. *(as of 2026-12-23, replaces the ✋ line above)*
- Removed for good: pausing when nobody is seen, resuming on return, and ✋. They fired while the user stood there practising a paused pose. 👍 and ✌️ stay, only while the music plays. The user wants the other helpers kept. *(as of 2026-12-23, replaces the lines above)*
- While paused, 👍 held 3 s plays with a count-in: the user dances 2 m from the laptop and will not walk to it. While playing, 👍 is still the next level. Never start the music for them from the terminal unless they say play. *(as of 2026-12-23)*
- "It keeps unpausing" was also page reloads: every `touch index.html` restarted the chosen mode with its count-in. A reload now comes back paused (`begin` in `App.tsx`). *(as of 2026-12-23)*
