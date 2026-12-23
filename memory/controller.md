---
name: controller
description: Driving the open page from a terminal, media keys or hand signs
type: reference
---

- `tools/dance` with no arguments lists the commands. It posts to `/control` on the dev server, which relays to every open page; the first to answer wins, so keep one tab open. *(as of 2026-12-23)*
- Media keys and KDE Connect go through the Media Session API in `VideoPanel.tsx`. *(as of 2026-12-23)*
- Camera rotation (`rotate`) and page rotation (`orient`) are separate settings; the page follows the camera on auto. *(as of 2026-12-23)*
- Theme: `src/theme.tsx`, auto/light/dark. The video stages stay dark in both. An inline script in `index.html` sets it before first paint and shares the `dance-theme` key. *(as of 2026-12-23)*
- Camera is opened at 1920x1080. If `tools/dance state` shows `540x960`, the browser's video capture helper is stuck on an old session; restarting that helper process fixes it. *(as of 2026-12-23)*
- `camera.hand` in the state says how often a raised hand could be read. *(as of 2026-12-23)*
