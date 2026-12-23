---
name: dance-library
description: How songs, videos and page addresses are organised, and how to add a dance
type: reference
---

- `tools/add <link> <name> --title … --by … --note … [--mirrored]` downloads, makes the picture, writes `<name>.info.json` and tracks the dancers, all in `../videos`. *(as of 2026-12-23)*
- Videos with the same title form one song. `/` lists songs, `/songs/<song>` its videos, `/dance/<name>` is the practice page; the dev server lists the folder at `/local-videos/`. *(as of 2026-12-23)*
- `--mirrored` makes Mirror start off for that video. *(as of 2026-12-23)*

See [[build-up-mode]], [[controller]].
- Esc or L goes back to the songs; there is also a Songs button in every lesson mode, because lessons hide the page header. *(as of 2026-12-23)*
- Opening a video shows a page to choose the mode, never a preset one; the user asked for this. `/dance/<name>` is that page, `/dance/<name>/<mode>` (grow, steps, loop, full) is the dance itself, and a reload keeps the mode. *(as of 2026-12-23)*
- From a terminal: `tools/dance video <file> [mode]`, `tools/dance modes`, `tools/dance mode grow [level]`. Keys: 1 to 4 pick a mode, M goes back to the choice. Modes are listed in `src/lib/modes.ts`. *(as of 2026-12-23)*
