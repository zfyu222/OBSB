---
name: organize-inbox
description: Organize an Obsidian Inbox Markdown capture into Raw or merge it into an existing note while preserving provenance and links. Use only when the user explicitly requests interactive Inbox organization; unattended nightly organization belongs to phase three.
---

# Organize Inbox

1. Read the literal Markdown only. Preserve HTTP/HTTPS URLs exactly; never open, validate, download, or infer their targets. Do not inspect attachments.
2. Run `python3 tools/inbox_route.py --vault vault inspect` to check available task board (`Raw/任务管理/当前任务.md`) and declared observation boxes (`obsb_inbox_target: observation_box`).
3. Route by item type (splitting mixed captures into distinct items when needed):
   - Actionable to-dos (when `task_board` exists): call `python3 tools/inbox_route.py --vault vault add-task` to append under the matching area or top-level group (never edit or delete existing tasks).
   - Concrete inspirations or observed phenomena (when an observation box is declared): call `python3 tools/inbox_route.py --vault vault add-observation` to create an observation card (preserving user wording without inventing conclusions or modifying any cognitive tree) and append its link to the observation box. If none is declared, treat it as a normal Raw knowledge note.
   - Knowledge notes: search filenames, tags, summaries, and bodies for related notes and suitable existing Raw folders.
4. For knowledge notes, merge only when the capture is short or strongly overlaps an existing note. Otherwise create a focused Raw note under the appropriate existing folder, creating a subfolder only when none fits.
5. Invoke `assign-tags` and `recursive-summary` for organized Raw knowledge notes. Preserve unknown frontmatter keys.
6. For a pure move, call `python3 tools/vault_ops.py --vault vault move SOURCE DESTINATION`.
7. For a merge, edit and validate the destination first, then call `python3 tools/vault_ops.py --vault vault merge-remove SOURCE DESTINATION`. The command preserves a Git snapshot when required, updates inbound wikilinks, and removes the Inbox source.
8. When a capture is fully routed via `inbox_route.py` (or split across task/observation/Raw targets), remove the Inbox source only after every target succeeds and validates.
9. If processing or validation fails, leave the Inbox source in place and state the exact failure.
