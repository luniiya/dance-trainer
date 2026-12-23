---
name: keyboard-shortcuts
description: Which keys control the app and why Space ignores clicked buttons
type: fact
---

- Space play/pause, ← → level or part, ↑ ↓ volume, R restart, S speed; in `src/shortcuts.ts`, by physical key. *(as of 2026-12-23)*
- Space presses a focused button only after Tab was used; otherwise the last clicked button would fire again. *(as of 2026-12-23)*

See [[controller]].
