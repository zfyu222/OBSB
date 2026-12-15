"""Deterministic history and structure commands on a private per-user worktree."""
from __future__ import annotations

import hashlib
import json
import os
import re
import subprocess
import sys
import tempfile
from pathlib import Path

from nightly_orchestrator import (NightlyError, assert_allowed, changed_paths, exclusive_lock, git,
                                  snapshot_visible_state, stage_managed, visible_server_state_status)
from vault_ops import references_to
from vault_restore import (RestoreError, add_worktree, git_bytes, prepare_restore,
                           remove_worktree, resolve_commit, resolve_note_path)


def note(value):
    if re.search(r'[\x00-\x1f\\:<>|?*"]', value) or any(x.startswith(".") for x in value.split("/")):
        raise ValueError()
    path = resolve_note_path(value)
    if path != value or not path.endswith(".md") or path.startswith("Drived/整理日志/"):
        raise ValueError()
    return path


def parse(text):
    command, _, args = text.strip().partition(" ")
    op = command[1:]
    args = args.strip()
    if op == "history":
        return op, [note(args)] if args else []
    if op in ("restore-note", "revert-task"):
        revision, _, path = args.partition(" ")
        if not re.fullmatch("[0-9a-f]{10,64}", revision) or (op == "revert-task" and path):
            raise ValueError()
        return op, [revision, note(path)] if op == "restore-note" else [revision]
    if op in ("move", "merge-remove"):
        source, dest = args.split(" -> ")
        return op, [note(source), note(dest)]
    if op in ("references", "delete"):
        return op, [note(args)]
    raise ValueError()


def snapshot(vault, tmp):
    # Preview from the exact current tree, including unsaved-to-Git Markdown.
    # Only write loose objects and a private index. Leave HEAD and staging alone.
    visible_server_state_status(vault)
    head = git(vault, "rev-parse", "HEAD").stdout.strip()
    os.environ["GIT_INDEX_FILE"] = str(tmp / "index")
    try:
        git(vault, "read-tree", head)
        stage_managed(vault)
        if (vault / ".gitignore").is_file():
            git(vault, "add", "--", ".gitignore")
        tree = git(vault, "write-tree").stdout.strip()
        revision = git(vault, "commit-tree", tree, "-p", head, "-m", "Temporary OBSB preview").stdout.strip()
    finally:
        del os.environ["GIT_INDEX_FILE"]
    return head, tree, revision


def plan(work, op, args, vault):
    if op in ("restore-note", "revert-task"):
        target = resolve_commit(vault, args[0])
        prepare_restore(work, op, target, args[1] if len(args) > 1 else None)
        return
    script = Path(__file__).with_name("vault_ops.py")
    result = subprocess.run([sys.executable, "-B", "-X", "utf8", str(script), "--vault", str(work), op, *args,
                             *(["--keep-orphan-assets"] if op == "delete" else [])],
                            cwd=script.parent, capture_output=True)
    if result.returncode:
        raise ValueError()


def command(vault, worktrees, state, input_data, checkpoint, safe_tree):
    os.environ["GIT_LITERAL_PATHSPECS"] = "1"
    op, args = parse(input_data["command"])
    fingerprint = input_data.get("fingerprint")
    if op == "history":
        rows = git(vault, "log", "-25", "--format=%H %as %s", "--", *args).stdout.splitlines()
        lines = []
        for row in rows:
            rev, date, subject = row.split(" ", 2)
            kind = "整理" if subject.startswith("Nightly memory organization ") and "failed" not in subject else "版本"
            lines.append(f"- {date} {kind} {rev}")
        return {"text": "\n".join(lines) or "还没有对应的 Git 版本。"}
    if op in ("references", "delete"):
        if not (vault / args[0]).is_file():
            raise ValueError()
        refs = references_to(vault, vault / args[0], exclude={vault / args[0]})
        if refs or op == "references":
            return {"text": ("存在入链，已停止删除。\n" if op == "delete" else "") +
                    ("\n".join(f"- {r['source']} 第 {r['line']} 行" for r in refs[:100]) or "未找到入链。")}
    checkpoint()
    with tempfile.TemporaryDirectory(prefix="operation-", dir=worktrees) as temp:
        tmp = Path(temp)
        head, tree, revision = snapshot(vault, tmp)
        work = tmp / "preview"
        add_worktree(vault, work, revision)
        try:
            plan(work, op, args, vault)
            safe_tree(work)
            stage_managed(work)
            paths = changed_paths(work, revision, staged=True)
            assert_allowed(paths)
            if not paths:
                return {"text": "没有需要应用的变更。"}
            patch = git_bytes(work, "diff", "--cached", "--binary", "--full-index", revision).stdout
        finally:
            remove_worktree(vault, work)
        digest = hashlib.sha256(json.dumps([op, args, head, tree]).encode() + patch).hexdigest()
        if not fingerprint:
            lines = "\n".join("- " + p for p in paths)
            if len(lines) > 24000:
                return {"text": "变更过多，请缩小操作范围。"}
            return {"text": "预览涉及以下路径，附件保留。\n" + lines, "fingerprint": digest}
        if digest != fingerprint:
            return {"text": "预览后笔记或历史已有变化，请重新预览。"}
        checkpoint()
        if git(vault, "rev-parse", "HEAD").stdout.strip() != head:
            return {"text": "预览后历史已有变化，请重新预览。"}
        snapshot_visible_state(vault, "Technical server-state snapshot before " + op)
        if git(vault, "rev-parse", "HEAD^{tree}").stdout.strip() != tree:
            return {"text": "预览后笔记已有变化，请重新预览。"}
        git_bytes(vault, "apply", "--index", "--binary", "-", input_bytes=patch)
        git(vault, "commit", "-m", "OBSB " + op)
        commit = git(vault, "rev-parse", "HEAD").stdout.strip()
        return {"text": "已应用变更，附件保留。新版本 " + commit + "\n" + "\n".join("- " + p for p in paths)}


def dispatch(vault, worktrees, state, data, checkpoint, safe_tree):
    try:
        with exclusive_lock(state):
            return command(vault, worktrees, state, data, checkpoint, safe_tree)
    except (RestoreError, ValueError, NightlyError, OSError) as exc:
        if str(exc).startswith(("存在未解决的同步冲突", "无法核验同步状态")):
            return {"text": str(exc)}
        return {"text": "操作已停止。请核对相对路径、版本、笔记格式及是否存在后续冲突。"}
