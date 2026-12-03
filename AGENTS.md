rules: /Users/artyomantoshkin/server/know/entries/rules.md

Project knowledge lives in the seer knowledge base (migrated from harness
files 2026-12-03): call MCP `seer_search` BEFORE work (goals tagged
`src:flow`), distill decisions/fixes via MCP `seer_save` after. Stub pointer:
harness/INDEX.md.

seer MCP transport errors (ENOTFOUND/EAI_AGAIN/timeout) are transient
*.twc1.net DNS flakiness — retry up to 3x before concluding anything.
