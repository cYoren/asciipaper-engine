# AGENTS.md

Asciipaper engine: the open-source (MIT) wallpaper renderer. The Asciipaper
app is a separate, private repo that vendors this one at a pinned commit
(its `vendor/VENDOR.json`); app scenes, packs, Studio and store builds live
there, not here. The public website is `cYoren/asciipaper`.

## Docs index

This repo has three documents. This file is the index and the write rules;
there is no `docs/` folder and no other entry point.

| Doc | Status | Owns |
|---|---|---|
| `README.md` | current | User-facing engine behaviour: platforms, build, run, flags, spec format, uniforms, web API, credits |
| `llms.txt` | current, machine-facing | Short citable summary for agents and generative search. Derived from README, never ahead of it |
| `CONTRIBUTING.md` | current | Contribution licensing and commit sign-off. `LICENSE` owns the licence grant itself |
| `AGENTS.md` (this file) | current | Docs index, canonical owners, write rules |

Precedence when docs disagree: code and `wallpapers/lib/looks.json` >
`README.md` > `llms.txt` > any dated note, issue or handoff. A doc with no
status header, date or row in this index is unverified: check it against
code before citing it.

## Canonical owners

- Engine behaviour, flags and uniforms: the code first, `README.md` second.
  `llms.txt` repeats a subset for machines, so a PR that changes platforms,
  flags, uniforms, build or run commands updates `README.md` and `llms.txt`
  in the same PR. Never let `llms.txt` carry a claim README does not.
- Look names and ranges (shapes, charsets, dithers, palettes, effects,
  interactions): `wallpapers/lib/looks.json`. Docs point at it and may give
  examples, never a copied full list that can drift.
- App and store state (which stores are live, prices, app versions): not
  owned here. It lives on the website (`cYoren/asciipaper`, platform pages
  and its `llms.txt`). This repo links to those pages and states no store
  status, price or app version of its own.
- Generated files, never hand-edit, regenerate with
  `tools/generate_runtime.py`: `native/shaders.h`, `native/look_names.h`,
  `wallpapers/lib/legacy.js`, `wallpapers/lib/shaders/` and the catalogs.
  They are stamped generated at the top; if a stamp is missing, fix the
  generator, not the output. `make` checks they are up to date.
- Runtime and agent-loaded files are not docs and get no status headers:
  `llms.txt` (machine-facing summary), specs and shaders in
  `wallpapers/specs/`, `wallpapers/lib/media.glsl`, and the HTML pages in
  `wallpapers/`.

## Docs write rules

- New doc: add its row to the index above in the same PR, with a status
  header (current, superseded, archived or historical, plus last verified,
  superseded-by where relevant, and its source of truth), an owner, and a
  supersedes or expiry line. Public-facing docs (`README.md`,
  `CONTRIBUTING.md`) carry the header as an HTML comment.
- No new top-level doc when README, llms.txt or CONTRIBUTING already owns
  the topic. Extend the owner instead.
- Snapshots (audit, plan, handoff, status report) are born historical:
  date in the name or header, never linked from README or llms.txt as
  current truth, and archived or deleted once superseded. Entry points
  point at this index, never at a dated snapshot.
- Never copy a count, version, price or live-state claim into prose. Point
  at the owner named above.
- Fix or flag a wrong doc in the PR that found it; do not leave a known
  stale claim for a later cleanup.
- Generated output is stamped by its generator and never hand-edited,
  including to fix docs. Fix the generator or its input.
