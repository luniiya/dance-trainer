# Agent instructions

## Git

- Commit and push to this fork (`origin`) whenever it makes sense, without
  asking. Push working states, and do it regularly.
- The fork is public: read the diff first, and keep private details (server
  addresses, account names, device names, videos) out of it.
- No AI attribution in commit messages.

## Working with the user

They are usually dancing in front of the open page while you work.

- **Tests: 30 seconds at most, in total.** Wrap them in `timeout 30`. If one
  needs longer, make it faster (short clip, few cases, in parallel) or skip it
  and say what was not tested.
- **Ship first.** Once a fix type-checks and its quick test passes, put it live.
  Slower checks come after, in the background, and never hold up the fix.
- **Do not break their session.** Editing `src/` reloads parts of the open page
  and can stop the camera. Build bigger changes in a `git worktree`, merge when
  ready, then `touch index.html`: the address holds the video and the mode, so
  the page comes back where it was.
- **Only the user pauses or starts the music.** Never the camera, a timer or a
  guess about what they are doing. A reload must come back paused; check that
  `playing` is false after yours, and avoid reloading while they practise.
- **No em or en dashes, no text arrows.** Not in the app, code comments, notes or
  commit messages. Arrows are SVGs from `src/components/Icon.tsx`.
- **Keep replies short and plain.** They often use voice, so words can come out
  garbled; work out what was meant rather than asking them to repeat it.
- Their level, volume and Mirror setting must survive every change.
- Check the battery before baking a video; it drains the laptop fast.

## Commands

- `tools/dance state` shows what the page is doing (`page.showing` is songs,
  videos, modes or dance); `tools/dance` lists the rest.
- `tools/add <link> <name> --title … --by … --note … [--mirrored]` adds a dance:
  download, picture, tracking. Same title means same song folder.
- `npx tsc -b`, `npm run lint`, `npm run build` before each commit. The
  `i18n.tsx` lint warnings are old.

## Persistent Memory Protocol

Your working directory is not just a workspace; it is your long-term memory.
Everything you learn must survive context compaction and session restarts by
living on disk, not in the conversation.

### Layout

- `memory/INDEX.md`: one line per note: `- [title](file.md): one-line hook`
- `memory/<topic>/<slug>.md`: one atomic note per file. kebab-case filenames.
  Use subdirs to group by domain once a topic has 3+ notes (e.g. `memory/user/`,
  `memory/project-x/`, `memory/reference/`).

### Note format

Every note starts with frontmatter:

```markdown
---
name: <slug>
description: <one line, used to judge relevance without opening the file>
type: fact | decision | project | reference
---
```

Body: the fact itself, dated. Cross-link related notes with `[[slug]]`.

### The two hard rules

1. **Search before you answer.** If you're not certain, check `INDEX.md`
   first, then read the matching note(s), before answering. Don't guess or
   re-derive something that's already written down. Only fall back to an
   external source (web, filesystem, asking the user) if the workspace has
   nothing.
2. **Write immediately after you learn.** The moment new info surfaces, 
   user states a fact, you figure something out, an external lookup
   resolves something, write or update the note *right then*, not
   "later." If it isn't on disk, it doesn't count as known.

### Non-negotiables

- **Date every fact.** `*(as of YYYY-MM-DD)*` on every claim that could go
  stale. No exceptions.
- **Never overwrite, always append.** If something changes, add the new
  fact below the old one with its own date: don't delete or edit the old
  line. History must stay reconstructable.
- **Keep notes atomic and small.** One fact/decision per file. If a note is
  covering two unrelated things, split it.
- **Keep INDEX.md in sync.** Every new note gets a line the same turn it's
  created. INDEX.md is what gets skimmed each session; it must always be
  a true map of what's in `memory/`.
