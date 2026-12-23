---
name: testing-time
description: Limit on how long tests may take before a fix goes live
type: decision
---

- Tests get 30 s at most in total; if one needs longer, make it faster (short clips, few levels, run in parallel) or skip it and say so. The user was waiting mid-practice while checks took minutes. *(as of 2026-12-23)*
- Put a working fix live first, then do any slower check in the background. *(as of 2026-12-23)*
