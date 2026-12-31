#!/usr/bin/env python3
"""Deterministic, append-only InBox routing helpers for tasks and observation boxes."""

from __future__ import annotations

import argparse
import datetime as dt
import hashlib
import json
import os
import re
import sys
import tempfile
import uuid
from pathlib import Path

from validate_vault import split_note

TASK_BOARD_REL = "Raw/任务管理/当前任务.md"
OBSERVATION_TARGET_KEY = "obsb_inbox_target"
OBSERVATION_TARGET_VALUE = "observation_box"
NIGHTLY_MAINTENANCE_KEY = "nightly_maintenance"
NIGHTLY_MAINTENANCE_SKIP = "skip"
ZONE_CN = dt.timezone(dt.timedelta(hours=8))

TASK_FILE_MARKER = "<!-- obsb-file "
TASK_ESCAPE_RE = re.compile(r"([\\`*_{}\[\]()#+.!|<>^])")
TASK_UNESCAPE_RE = re.compile(r"\\([\\`*_{}\[\]()#+.!|<>^])")
TASK_HEADER_RE = re.compile(r"^( *)- (?:\[([ xX/?-])\] |领域：)(.*)$")
TASK_IDENTITY_RE = re.compile(r"^(.*?) \^(n-[a-zA-Z0-9-]+)$")
TASK_BARE_BLOCK_ID_RE = re.compile(r"^(.*?) \^([a-zA-Z0-9-]+)$")
TASK_ONLY_BLOCK_ID_RE = re.compile(r"^\^[a-zA-Z0-9-]+$")
TASK_ATTR_RE = re.compile(r"^\[([^:\]]+)::\s*(.*?)\]$")
TASK_META_RE = re.compile(r"^<!-- obsb-meta (.+) -->$")
TASK_WORK_RE = re.compile(r"^(\d+(?:\.\d+)?(?:e[+-]?\d+)?)\s*(分钟|min|小时|h)$", re.I)
TASK_ID_RE = re.compile(r"^n-[a-zA-Z0-9-]+$")
DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")

TASK_CHECKS = {"todo": " ", "doing": "/", "waiting": "?", "done": "x", "cancelled": "-"}
TASK_STATES = {" ": "todo", "/": "doing", "?": "waiting", "x": "done", "X": "done", "-": "cancelled"}
TASK_RANKS = {"high": "高", "medium": "中", "low": "低"}
TASK_RANKS_REV = {"高": "high", "中": "medium", "低": "low"}
TASK_KNOWN_KEYS = {
    "id", "parent", "kind", "title", "notes", "status", "importance",
    "deadline", "planned", "estimate", "actual", "tags", "created", "updated", "completed",
}
EXCLUDED_RAW_PARTS = {
    ("任务管理", "归档"),
    ("任务管理", "休眠领域"),
    ("任务管理", "格式备份"),
}

OBS_MARK_RE = re.compile(r"^<!-- yi-([0-9a-f]{20}) -->\n", re.M)
OBS_HEAD_RE = re.compile(r"\*\*(\d{4}-\d\d-\d\d) · 观察\*\*　(.+)")
OBS_INDEX_LINE_RE = re.compile(r"^- \d{4}-\d{2}-\d{2} · 观察 · \[\[([^|\]]+)\|([^\]]+)\]\]$")
OBS_ANGLES = ("深度", "广度", "高度", "远度")
OBS_TITLE_STRIP_RE = re.compile(r'[\\/:*?"|#^\x00-\x1f]')


def _now_iso() -> str:
    return dt.datetime.now(dt.timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _today_cn() -> str:
    return dt.datetime.now(ZONE_CN).date().isoformat()


def _valid_date(value: str) -> bool:
    if not value:
        return True
    if not DATE_RE.fullmatch(value):
        return False
    try:
        parsed = dt.date.fromisoformat(value)
    except ValueError:
        return False
    return parsed.isoformat() == value


def _valid_iso_timestamp(value: object) -> bool:
    if not isinstance(value, str) or not value:
        return False
    candidate = value[:-1] + "+00:00" if value.endswith("Z") else value
    try:
        dt.datetime.fromisoformat(candidate)
    except ValueError:
        return False
    return True


def _json_compact(value: object) -> str:
    return json.dumps(value, ensure_ascii=False, separators=(",", ":")).replace("-->", "\\u002d\\u002d>")


def _inline(text: object) -> str:
    if not isinstance(text, str):
        raise ValueError("只接受纯文本")
    return " ".join(text.split()).translate(str.maketrans("[]<>", "［］＜＞"))


def _safe_rel_subdir(value: object, default: str) -> str:
    if value is None or value == "":
        return default
    if not isinstance(value, str):
        raise ValueError("目录配置必须为字符串")
    parts = Path(value).parts
    if not parts or Path(value).is_absolute() or any(p in ("", ".", "..") or p.startswith(".") for p in parts):
        raise ValueError(f"不安全的相对目录：{value}")
    if any(ch in value for ch in ("\\", "\r", "\n", "|", "#")):
        raise ValueError(f"目录包含非法字符：{value}")
    return "/".join(parts)


def _is_safe_raw_file(vault: Path, path: Path) -> bool:
    if path.is_symlink() or not path.is_file():
        return False
    vault_resolved = vault.resolve()
    raw_resolved = (vault / "Raw").resolve()
    try:
        path.resolve().relative_to(raw_resolved)
        path.resolve().relative_to(vault_resolved)
    except ValueError:
        return False
    # Check no symlinked ancestor between vault and path.
    cur = path
    while cur != vault:
        if cur.is_symlink():
            return False
        if cur.parent == cur:
            return False
        cur = cur.parent
    return True


def _atomic_write(path: Path, content: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    mode = (path.stat().st_mode & 0o777) if path.exists() else None
    fd, tmp_name = tempfile.mkstemp(prefix=f".{path.name}.", dir=path.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="") as handle:
            handle.write(content)
            if mode is not None:
                os.fchmod(handle.fileno(), mode)
        os.replace(tmp_name, path)
    finally:
        if os.path.exists(tmp_name):
            os.unlink(tmp_name)


def escape_task_title(value: str) -> str:
    return TASK_ESCAPE_RE.sub(r"\\\1", value)


def unescape_task_title(value: str) -> str:
    return TASK_UNESCAPE_RE.sub(r"\1", value)


def fnv1a_auto_id(parent_path: str, kind: str, normalized_title: str, seq: int) -> str:
    payload = f"{parent_path}\0{kind}\0{normalized_title}\0{seq}".encode("utf-8")
    h = 0xcbf29ce484222325
    for b in payload:
        h = ((h ^ b) * 0x100000001b3) & 0xffffffffffffffff
    return f"n-auto-{f'{h:016x}'[:12]}"


def _resolve_unique_id(base_id: str, used: set[str]) -> str:
    candidate = base_id
    suffix = 2
    while candidate in used:
        candidate = f"{base_id}-{suffix}"
        suffix += 1
    used.add(candidate)
    return candidate


def _parse_work(value: str) -> float:
    match = TASK_WORK_RE.fullmatch(value)
    if not match:
        raise ValueError("工作量请填写非负数及单位，例如 8h 或 120 分钟")
    num = float(match.group(1))
    unit = match.group(2).lower()
    return num * (60.0 if unit in ("小时", "h") else 1.0)


def _validate_node_tree(nodes: list[dict], by_id: dict[str, dict]) -> None:
    children: dict[str | None, list[dict]] = {}
    for node in nodes:
        children.setdefault(node["parent"], []).append(node)
    for node in nodes:
        if node["parent"] is not None:
            parent = by_id.get(node["parent"])
            if parent is None:
                raise ValueError(f"父节点不存在：{node['title']}")
            if node["kind"] == "area" and parent["kind"] == "task":
                raise ValueError("任务下不能挂领域")
    visited = 0
    stack = list(reversed(children.get(None, [])))
    while stack:
        current = stack.pop()
        visited += 1
        for child in reversed(children.get(current["id"], [])):
            stack.append(child)
    if visited != len(nodes):
        raise ValueError("节点存在循环")


def parse_task_board(text: str) -> dict:
    """Parse a format-2 OBSB current task board mirroring plugins/obsb-tasks/src/codec.ts."""
    source = text.replace("\r\n", "\n")
    frontmatter, _ = split_note(source)
    start = source.find(TASK_FILE_MARKER)
    if start < 0:
        raise ValueError("不是有效的 OBSB 任务文件，请勿覆盖普通笔记")
    end = source.find(" -->\n", start)
    if end < 0:
        raise ValueError("任务文件元数据未闭合")
    raw_meta = json.loads(source[start + len(TASK_FILE_MARKER) : end])
    if (
        not isinstance(raw_meta, dict)
        or raw_meta.get("format") != 2
        or raw_meta.get("version") != 1
        or raw_meta.get("type") != "current"
        or not isinstance(raw_meta.get("revision"), str)
    ):
        raise ValueError("不支持的任务文件版本或类型")

    body_text = source[end + 5 :]
    body_start_line = source[: end + 5].count("\n")
    all_lines = source.split("\n")
    body_lines = body_text.split("\n")

    reserved_explicit: set[str] = set()
    for raw_line in body_lines:
        if not raw_line.strip():
            continue
        h = TASK_HEADER_RE.fullmatch(raw_line)
        if not h:
            continue
        m = TASK_IDENTITY_RE.fullmatch(h.group(3).rstrip())
        if m:
            reserved_explicit.add(m.group(2))

    used_ids: set[str] = set(reserved_explicit)
    seq_counts: dict[str, int] = {}
    nodes: list[dict] = []
    by_id: dict[str, dict] = {}
    stack: list[dict] = []
    current: dict | None = None
    note_lines: list[str] = []
    fields: set[str] = set()
    has_meta = False
    stamp = _now_iso()

    def finish(end_line_exclusive: int) -> None:
        nonlocal current
        if current is None:
            return
        notes = "\n".join(note_lines)
        if "<!-- obsb-" in notes:
            raise ValueError("任务注释不能包含系统标记")
        current["notes"] = notes
        current["line_end"] = end_line_exclusive
        if not current["title"].strip() or "\n" in current["title"] or "\r" in current["title"]:
            raise ValueError(f"节点标题无效：{current['title']}")
        if not _valid_date(current["deadline"]) or not _valid_date(current["planned"]):
            raise ValueError(f"节点日期无效：{current['title']}")
        if current["estimate"] < 0 or current["actual"] < 0:
            raise ValueError(f"节点工作量无效：{current['title']}")
        if not isinstance(current["tags"], list) or any(not isinstance(t, str) for t in current["tags"]):
            raise ValueError(f"节点标签无效：{current['title']}")
        if not _valid_iso_timestamp(current["created"]) or not _valid_iso_timestamp(current["updated"]):
            raise ValueError(f"节点时间戳无效：{current['title']}")
        if current["completed"] != "" and not _valid_iso_timestamp(current["completed"]):
            raise ValueError(f"节点完成时间无效：{current['title']}")
        if current["kind"] == "task" and current["status"] == "done" and not current["completed"]:
            raise ValueError(f"已完成任务缺少完成时间：{current['title']}")
        if current["id"] in by_id:
            raise ValueError(f"重复节点 ID：{current['id']}")
        by_id[current["id"]] = current
        nodes.append(current)
        current = None

    for idx, line in enumerate(body_lines):
        abs_line = body_start_line + idx
        if not line.strip():
            continue
        header = TASK_HEADER_RE.fullmatch(line)
        if header:
            finish(abs_line)
            indent_len = len(header.group(1))
            if indent_len % 2 != 0:
                raise ValueError(f"第 {idx + 1} 行：节点缩进必须为两个空格的倍数")
            depth = indent_len // 2
            if depth > len(stack):
                raise ValueError("节点缩进跳级，停止写入")
            kind = "area" if header.group(2) is None else "task"
            tail = header.group(3).rstrip()
            if not tail or TASK_ONLY_BLOCK_ID_RE.fullmatch(tail):
                raise ValueError("节点标题不能为空")
            identity = TASK_IDENTITY_RE.fullmatch(tail)
            if identity:
                raw_title = identity.group(1)
                if not unescape_task_title(raw_title).strip():
                    raise ValueError("节点标题不能为空")
                node_id = identity.group(2)
                explicit_id = True
            else:
                bare = TASK_BARE_BLOCK_ID_RE.fullmatch(tail)
                if bare:
                    raw_title = bare.group(1)
                    if not unescape_task_title(raw_title).strip():
                        raise ValueError("节点标题不能为空")
                    node_id = _resolve_unique_id(f"n-{bare.group(2)}", used_ids)
                    explicit_id = False
                else:
                    raw_title = tail
                    normalized = unescape_task_title(raw_title).strip()
                    if not normalized:
                        raise ValueError("节点标题不能为空")
                    parent_path = "/".join(item["id"] for item in stack[:depth])
                    seq_key = f"{parent_path}\0{kind}\0{normalized}"
                    seq = seq_counts.get(seq_key, 0)
                    seq_counts[seq_key] = seq + 1
                    node_id = _resolve_unique_id(fnv1a_auto_id(parent_path, kind, normalized, seq), used_ids)
                    explicit_id = False
            status = "todo" if kind == "area" else TASK_STATES[header.group(2)]
            parent_id = stack[depth - 1]["id"] if depth > 0 else None
            current = {
                "id": node_id,
                "explicit_id": explicit_id,
                "parent": parent_id,
                "kind": kind,
                "title": unescape_task_title(raw_title),
                "notes": "",
                "status": status,
                "importance": "medium",
                "deadline": "",
                "planned": "",
                "estimate": 0,
                "actual": 0,
                "tags": [],
                "created": stamp,
                "updated": stamp,
                "completed": "",
                "depth": depth,
                "line_start": abs_line,
                "line_end": abs_line + 1,
                "last_content_line": abs_line,
            }
            stack = stack[:depth]
            stack.append(current)
            note_lines = []
            fields = set()
            has_meta = False
            continue

        if current is None:
            raise ValueError("存在节点外正文，停止写入以保留内容")
        prefix = "  " * (current["depth"] + 1)
        if not line.startswith(prefix):
            raise ValueError("节点属性或注释缩进不正确，停止写入")
        body = line[len(prefix) :]
        current["last_content_line"] = abs_line
        if body == ">" or body.startswith("> "):
            note_lines.append("" if body == ">" else body[2:])
            continue
        meta_match = TASK_META_RE.fullmatch(body)
        if meta_match:
            if has_meta:
                raise ValueError("节点系统元数据重复")
            has_meta = True
            data = json.loads(meta_match.group(1))
            if not isinstance(data, dict) or set(data.keys()) - {"created", "updated", "extra", "areaStatus"}:
                raise ValueError("未知节点元数据，请保留原文并检查")
            if "extra" in data:
                extra = data["extra"]
                if not isinstance(extra, dict) or set(extra.keys()) & TASK_KNOWN_KEYS:
                    raise ValueError("扩展属性不能覆盖标准任务字段")
            if "created" in data:
                current["created"] = data["created"]
            if "updated" in data:
                current["updated"] = data["updated"]
            if "areaStatus" in data:
                if current["kind"] != "area":
                    raise ValueError("任务状态以复选框为准，请移除 areaStatus")
                if data["areaStatus"] not in TASK_CHECKS:
                    raise ValueError("领域状态无效")
                current["status"] = data["areaStatus"]
            continue

        attr = TASK_ATTR_RE.fullmatch(body)
        if not attr:
            raise ValueError("无法识别节点正文；注释行请使用 > 前缀")
        key, value = attr.group(1), attr.group(2)
        if key in fields:
            raise ValueError(f"节点属性重复：{key}")
        fields.add(key)
        if key == "重要程度":
            if value not in TASK_RANKS_REV:
                raise ValueError("重要程度必须为高、中或低")
            current["importance"] = TASK_RANKS_REV[value]
        elif key == "截止日期":
            current["deadline"] = value
        elif key == "计划日期":
            current["planned"] = value
        elif key == "预计工作量":
            current["estimate"] = _parse_work(value)
        elif key == "实际工作量":
            current["actual"] = _parse_work(value)
        elif key == "完成时间":
            current["completed"] = value
        elif key == "标签":
            parsed_tags = json.loads(value)
            if not isinstance(parsed_tags, list) or any(not isinstance(t, str) for t in parsed_tags):
                raise ValueError("标签必须为字符串数组")
            current["tags"] = parsed_tags
        else:
            raise ValueError(f"未知任务属性：{key}")

    finish(len(all_lines))
    _validate_node_tree(nodes, by_id)

    # Compute subtree_end = line right after the last content line of the node or its descendants.
    for i, node in enumerate(nodes):
        last_line = node["last_content_line"]
        depth = node["depth"]
        for j in range(i + 1, len(nodes)):
            if nodes[j]["depth"] <= depth:
                break
            last_line = nodes[j]["last_content_line"]
        node["subtree_end"] = last_line + 1

    return {
        "frontmatter": frontmatter,
        "meta": raw_meta,
        "marker_start": start,
        "marker_end": end,
        "nodes": nodes,
        "by_id": by_id,
        "lines": all_lines,
        "source": source,
    }


def _node_ancestor_titles(node: dict, by_id: dict[str, dict]) -> list[str]:
    titles: list[str] = []
    cur = node
    while cur["parent"] is not None:
        parent = by_id.get(cur["parent"])
        if parent is None:
            break
        titles.append(parent["title"])
        cur = parent
    titles.reverse()
    return titles


def inspect_task_board(vault: Path) -> dict | None:
    board_path = vault / TASK_BOARD_REL
    if not _is_safe_raw_file(vault, board_path):
        return None
    try:
        parsed = parse_task_board(board_path.read_text(encoding="utf-8"))
    except (OSError, UnicodeError, ValueError, json.JSONDecodeError):
        return None
    parents = []
    for node in parsed["nodes"]:
        if node["kind"] == "area" or node["depth"] == 0:
            parents.append({
                "id": node["id"],
                "title": node["title"],
                "kind": node["kind"],
                "depth": node["depth"],
                "path": _node_ancestor_titles(node, parsed["by_id"]),
            })
    return {
        "path": TASK_BOARD_REL,
        "format": 2,
        "parents": parents,
    }


def _format_task_node(
    *,
    node_id: str,
    kind: str,
    title: str,
    depth: int,
    importance: str = "medium",
    deadline: str = "",
    planned: str = "",
    tags: list[str] | None = None,
    notes: str = "",
    stamp: str,
) -> list[str]:
    indent = "  " * depth
    body = indent + "  "
    if kind == "area":
        lines = [f"{indent}- 领域：{escape_task_title(title)} ^{node_id}"]
    else:
        lines = [f"{indent}- [ ] {escape_task_title(title)} ^{node_id}"]
        if importance != "medium":
            lines.append(f"{body}[重要程度:: {TASK_RANKS[importance]}]")
        if deadline:
            lines.append(f"{body}[截止日期:: {deadline}]")
        if planned:
            lines.append(f"{body}[计划日期:: {planned}]")
        if tags:
            lines.append(f"{body}[标签:: {_json_compact(tags)}]")
    lines.append(f"{body}<!-- obsb-meta {_json_compact({'created': stamp, 'updated': stamp})} -->")
    if notes:
        for note_line in notes.split("\n"):
            lines.append(f"{body}> {note_line}")
    return lines


def _normalize_importance(value: str | None) -> str:
    if not value:
        return "medium"
    v = value.strip()
    if v in TASK_RANKS_REV:
        return TASK_RANKS_REV[v]
    if v in TASK_RANKS:
        return v
    raise ValueError("重要程度仅支持 高、中、低")


def _node_snapshot(node: dict) -> tuple:
    return (
        node["parent"],
        node["kind"],
        node["title"],
        node["status"],
        node["importance"],
        node["deadline"],
        node["planned"],
        float(node["estimate"]),
        float(node["actual"]),
        tuple(node["tags"]),
        node["completed"],
        node["notes"],
    )


def validate_task_board_change(before_text: str, after_text: str) -> list[str]:
    errors: list[str] = []
    try:
        before = parse_task_board(before_text)
    except (ValueError, json.JSONDecodeError) as exc:
        return [f"{TASK_BOARD_REL}: 原任务文件无法解析: {exc}"]
    try:
        after = parse_task_board(after_text)
    except (ValueError, json.JSONDecodeError) as exc:
        return [f"{TASK_BOARD_REL}: 修改后任务文件格式无效: {exc}"]

    fm = after["frontmatter"]
    if fm.get(NIGHTLY_MAINTENANCE_KEY) != NIGHTLY_MAINTENANCE_SKIP:
        errors.append(f"{TASK_BOARD_REL}: 必须保留 nightly_maintenance: skip")
    if fm.get("obsb_tasks") != 2:
        errors.append(f"{TASK_BOARD_REL}: 必须保留 obsb_tasks: 2")

    before_ids = set(before["by_id"].keys())
    after_ids = set(after["by_id"].keys())
    for node_id in sorted(before_ids):
        if node_id not in after_ids:
            errors.append(f"{TASK_BOARD_REL}: 不允许删除已有节点 {node_id}")
            continue
        if _node_snapshot(before["by_id"][node_id]) != _node_snapshot(after["by_id"][node_id]):
            errors.append(f"{TASK_BOARD_REL}: 不允许修改已有节点 {node_id}")

    new_ids = sorted(after_ids - before_ids)
    new_tasks = [after["by_id"][nid] for nid in new_ids if after["by_id"][nid]["kind"] == "task"]
    for nid in new_ids:
        node = after["by_id"][nid]
        if node["kind"] == "task":
            if node["status"] != "todo":
                errors.append(f"{TASK_BOARD_REL}: 新增任务必须为待办状态 ({nid})")
        elif node["kind"] == "area":
            if node["parent"] is not None:
                errors.append(f"{TASK_BOARD_REL}: 自动新增领域仅允许位于顶层 ({nid})")
            if not any(task["parent"] == nid for task in new_tasks):
                errors.append(f"{TASK_BOARD_REL}: 新增领域必须包含至少一条新增待办 ({nid})")
        else:
            errors.append(f"{TASK_BOARD_REL}: 不支持的节点类型 ({nid})")
    return errors


def add_task(
    vault: Path,
    *,
    title: str,
    parent_id: str | None = None,
    area: str | None = None,
    importance: str = "中",
    deadline: str = "",
    planned: str = "",
    notes: str = "",
    tags: list[str] | None = None,
) -> dict:
    vault = vault.resolve()
    board_path = vault / TASK_BOARD_REL
    if not _is_safe_raw_file(vault, board_path):
        raise ValueError(f"找不到安全的任务文件：{TASK_BOARD_REL}")
    clean_title = " ".join(str(title or "").replace("\r", " ").replace("\n", " ").split())
    if not clean_title:
        raise ValueError("任务标题不能为空")
    norm_importance = _normalize_importance(importance)
    clean_deadline = str(deadline or "").strip()
    clean_planned = str(planned or "").strip()
    if not _valid_date(clean_deadline):
        raise ValueError(f"截止日期无效：{clean_deadline}")
    if not _valid_date(clean_planned):
        raise ValueError(f"计划日期无效：{clean_planned}")
    clean_notes = str(notes or "").replace("\r\n", "\n").replace("\r", "\n")
    if "<!-- obsb-" in clean_notes:
        raise ValueError("任务注释不能包含系统标记")
    clean_tags = [str(t).strip() for t in (tags or []) if str(t).strip()]

    before_text = board_path.read_text(encoding="utf-8")
    parsed = parse_task_board(before_text)
    nodes = parsed["nodes"]
    by_id = parsed["by_id"]

    resolved_parent: dict | None = None
    created_area = False
    new_area_title = ""

    if parent_id:
        resolved_parent = by_id.get(parent_id)
        if resolved_parent is None:
            raise ValueError(f"找不到指定的父节点 ID：{parent_id}")
    elif area and area.strip():
        needle = " ".join(area.split()).lower()
        matches = [n for n in nodes if " ".join(n["title"].split()).lower() == needle]
        if matches:
            matches.sort(key=lambda n: (0 if n["kind"] == "area" else (1 if n["depth"] == 0 else 2), n["depth"], n["line_start"]))
            resolved_parent = matches[0]
        else:
            created_area = True
            new_area_title = " ".join(area.split())

    norm_title = clean_title.lower()
    if not created_area:
        target_parent_id = resolved_parent["id"] if resolved_parent else None
        for existing in nodes:
            if (
                existing["kind"] == "task"
                and existing["parent"] == target_parent_id
                and existing["status"] not in ("done", "cancelled")
                and " ".join(existing["title"].split()).lower() == norm_title
            ):
                return {
                    "ok": True,
                    "status": "duplicate",
                    "path": TASK_BOARD_REL,
                    "id": existing["id"],
                    "parent_id": target_parent_id,
                    "parent_title": resolved_parent["title"] if resolved_parent else "",
                    "created_area": False,
                }

    stamp = _now_iso()
    new_task_id = f"n-{uuid.uuid4()}"
    lines = list(parsed["lines"])
    has_trailing_newline = bool(lines and lines[-1] == "")
    if has_trailing_newline:
        lines.pop()

    if created_area:
        new_area_id = f"n-{uuid.uuid4()}"
        insert_at = len(lines)
        area_lines = _format_task_node(
            node_id=new_area_id,
            kind="area",
            title=new_area_title,
            depth=0,
            stamp=stamp,
        )
        task_lines = _format_task_node(
            node_id=new_task_id,
            kind="task",
            title=clean_title,
            depth=1,
            importance=norm_importance,
            deadline=clean_deadline,
            planned=clean_planned,
            tags=clean_tags,
            notes=clean_notes,
            stamp=stamp,
        )
        insert_lines = area_lines + task_lines
        out_parent_id = new_area_id
        out_parent_title = new_area_title
    elif resolved_parent is not None:
        insert_at = min(resolved_parent["subtree_end"], len(lines))
        insert_lines = _format_task_node(
            node_id=new_task_id,
            kind="task",
            title=clean_title,
            depth=resolved_parent["depth"] + 1,
            importance=norm_importance,
            deadline=clean_deadline,
            planned=clean_planned,
            tags=clean_tags,
            notes=clean_notes,
            stamp=stamp,
        )
        out_parent_id = resolved_parent["id"]
        out_parent_title = resolved_parent["title"]
    else:
        insert_at = len(lines)
        insert_lines = _format_task_node(
            node_id=new_task_id,
            kind="task",
            title=clean_title,
            depth=0,
            importance=norm_importance,
            deadline=clean_deadline,
            planned=clean_planned,
            tags=clean_tags,
            notes=clean_notes,
            stamp=stamp,
        )
        out_parent_id = None
        out_parent_title = ""

    # Replace obsb-file revision on the exact marker line without touching other lines.
    new_meta = dict(parsed["meta"])
    new_meta["revision"] = f"n-{uuid.uuid4()}"
    updated_marker = f"{TASK_FILE_MARKER}{_json_compact(new_meta)} -->"
    marker_line_idx = parsed["source"][: parsed["marker_start"]].count("\n")
    old_marker_line = lines[marker_line_idx]
    old_end = old_marker_line.find(" -->")
    old_start = old_marker_line.find(TASK_FILE_MARKER)
    lines[marker_line_idx] = old_marker_line[:old_start] + updated_marker + old_marker_line[old_end + 4 :]

    # If the node block right before insertion had no blank line, insert directly after it.
    lines[insert_at:insert_at] = insert_lines
    after_text = "\n".join(lines) + ("\n" if has_trailing_newline or not before_text.endswith("\n") else "")
    if before_text.endswith("\n") and not after_text.endswith("\n"):
        after_text += "\n"

    errors = validate_task_board_change(before_text, after_text)
    if errors:
        raise ValueError("; ".join(errors))
    _atomic_write(board_path, after_text)
    return {
        "ok": True,
        "status": "added",
        "path": TASK_BOARD_REL,
        "id": new_task_id,
        "parent_id": out_parent_id,
        "parent_title": out_parent_title,
        "created_area": created_area,
    }


def _observation_box_spec(vault: Path, note_path: Path, meta: dict) -> dict:
    records_subdir = _safe_rel_subdir(meta.get("obsb_observation_dir"), "记录")
    records_path = note_path.parent / records_subdir
    records_dir = records_path.relative_to(vault).as_posix()
    default_label = note_path.stem.split("·", 1)[-1] if "·" in note_path.stem else note_path.stem
    label = meta.get("obsb_observation_label")
    label = str(label).strip() if isinstance(label, str) and str(label).strip() else default_label
    section = meta.get("obsb_observation_section")
    section = str(section).strip() if isinstance(section, str) and str(section).strip() else "案例"
    link_prefix = meta.get("obsb_observation_link_prefix")
    link_prefix = _safe_rel_subdir(link_prefix, note_path.parent.name)
    existing_cards: list[str] = []
    if records_path.is_dir() and not records_path.is_symlink():
        cards = [
            p for p in records_path.glob("*.md")
            if p.is_file() and not p.is_symlink() and not p.name.startswith(".")
        ]
        cards.sort(key=lambda p: p.name, reverse=True)
        existing_cards = [p.stem for p in cards[:50]]
    return {
        "path": note_path.relative_to(vault).as_posix(),
        "records_subdir": records_subdir,
        "records_dir": records_dir,
        "label": label,
        "section": section,
        "link_prefix": link_prefix,
        "existing_cards": existing_cards,
    }


def inspect_observation_boxes(vault: Path) -> list[dict]:
    vault = vault.resolve()
    raw_root = vault / "Raw"
    if not raw_root.is_dir() or raw_root.is_symlink():
        return []
    boxes: list[dict] = []
    for base, dirs, files in os.walk(raw_root, followlinks=False):
        folder = Path(base)
        rel_folder = folder.relative_to(raw_root).parts
        dirs[:] = sorted(
            d for d in dirs
            if not d.startswith(".")
            and not (folder / d).is_symlink()
            and (rel_folder + (d,))[:2] not in EXCLUDED_RAW_PARTS
        )
        for name in sorted(files):
            if not name.endswith(".md") or name.startswith("."):
                continue
            candidate = folder / name
            if not _is_safe_raw_file(vault, candidate):
                continue
            try:
                meta, _ = split_note(candidate.read_text(encoding="utf-8"))
            except (OSError, UnicodeError, ValueError):
                continue
            if meta.get(OBSERVATION_TARGET_KEY) == OBSERVATION_TARGET_VALUE:
                try:
                    boxes.append(_observation_box_spec(vault, candidate, meta))
                except ValueError:
                    continue
    return boxes


def inspect_vault(vault: Path) -> dict:
    vault = vault.resolve()
    return {
        "task_board": inspect_task_board(vault),
        "observation_boxes": inspect_observation_boxes(vault),
    }


def _append_index_line(body: str, line: str, token: str) -> str:
    if token in body:
        return body
    prefix = body.rstrip("\n")
    last_line = prefix.split("\n")[-1] if prefix else ""
    sep = "\n" if last_line.startswith("- ") else "\n\n"
    return prefix + sep + line + "\n"


def _parse_observation_summary(body: str) -> tuple[str, str, str]:
    """Validate observation block matching yi-capture summary_fields format."""
    start = OBS_MARK_RE.search(body)
    end = "\n<!-- /yi -->"
    if not start or body.count(end) != 1:
        raise ValueError("找不到唯一观察汇总区")
    summary, _ = body[start.end() :].split(end, 1)
    parts = re.split(r"\n\n#{2,3} (我的想法|深度|广度|高度|远度|待想一想)(?=\n|$)", summary)
    head = OBS_HEAD_RE.fullmatch(parts[0])
    if not head:
        raise ValueError("观察汇总首行格式不正确")
    day, obs = head.groups()
    if not _valid_date(day) or not obs.strip():
        raise ValueError("观察日期或内容无效")
    # Ensure sections reconstruct cleanly without stray content.
    section_pairs = list(zip(parts[1::2], (v.strip() for v in parts[2::2])))
    fields: dict[str, str] = {}
    for key, val in section_pairs:
        if key == "我的想法":
            continue
        fields[key] = val
    question = fields.pop("待想一想", "")
    blocks = [f"**{day} · 观察**　{obs}"]
    if any(fields.values()):
        blocks.append("## 我的想法")
        for angle in OBS_ANGLES:
            text = fields.get(angle, "")
            blocks.append(f"### {angle}" + ("\n\n" + text if text else ""))
    if question:
        blocks.append("## 待想一想\n\n" + question)
    if "\n\n".join(blocks) != summary:
        raise ValueError("观察汇总区存在未识别内容")
    return day, obs, question


def validate_observation_card(worktree: Path, note: Path, box_spec: dict) -> list[str]:
    rel = note.relative_to(worktree).as_posix()
    errors: list[str] = []
    if not _is_safe_raw_file(worktree, note):
        return [f"{rel}: 观察卡片路径不安全或不存在"]
    try:
        text = note.read_text(encoding="utf-8")
        meta, body = split_note(text)
    except (OSError, UnicodeError, ValueError) as exc:
        return [f"{rel}: {exc}"]
    if meta.get(NIGHTLY_MAINTENANCE_KEY) != NIGHTLY_MAINTENANCE_SKIP:
        errors.append(f"{rel}: 观察卡片必须包含 nightly_maintenance: skip")
    try:
        _parse_observation_summary(body)
    except ValueError as exc:
        errors.append(f"{rel}: {exc}")

    box_stem = Path(box_spec["path"]).stem
    box_link_target = f"{box_spec['link_prefix']}/{box_stem}"
    card_link_target = f"{box_spec['link_prefix']}/{box_spec['records_subdir']}/{note.stem}"
    if f"- [[{box_link_target}|" not in body:
        errors.append(f"{rel}: 缺少指向观察箱的回链 - [[{box_link_target}|...]]")

    box_path = worktree / box_spec["path"]
    if not box_path.is_file():
        errors.append(f"{rel}: 找不到关联观察箱 {box_spec['path']}")
    else:
        box_text = box_path.read_text(encoding="utf-8")
        if f"[[{card_link_target}|" not in box_text:
            errors.append(f"{rel}: 观察箱索引缺少正向链接 [[{card_link_target}|...]]")
    return errors


def validate_observation_box_change(
    worktree: Path, before_text: str, after_text: str, box_spec: dict
) -> list[str]:
    rel = box_spec["path"]
    errors: list[str] = []
    try:
        meta, _ = split_note(after_text)
    except ValueError as exc:
        return [f"{rel}: {exc}"]
    if meta.get(NIGHTLY_MAINTENANCE_KEY) != NIGHTLY_MAINTENANCE_SKIP:
        errors.append(f"{rel}: 必须保留 nightly_maintenance: skip")
    if meta.get(OBSERVATION_TARGET_KEY) != OBSERVATION_TARGET_VALUE:
        errors.append(f"{rel}: 必须保留 {OBSERVATION_TARGET_KEY}: {OBSERVATION_TARGET_VALUE}")

    before_base = before_text.rstrip("\n")
    after_base = after_text.rstrip("\n")
    if not after_base.startswith(before_base):
        errors.append(f"{rel}: 仅允许在观察箱末尾追加新观察链接，不允许修改或删除原有内容")
        return errors

    added = after_base[len(before_base) :]
    expected_prefix = f"{box_spec['link_prefix']}/{box_spec['records_subdir']}/"
    for line in added.splitlines():
        if not line.strip():
            continue
        match = OBS_INDEX_LINE_RE.fullmatch(line)
        if not match:
            errors.append(f"{rel}: 新增观察箱行格式无效：{line}")
            continue
        target = match.group(1)
        if not target.startswith(expected_prefix):
            errors.append(f"{rel}: 新增链接路径超出观察目录：{target}")
            continue
        stem = target[len(expected_prefix) :]
        if "/" in stem or not stem or stem.startswith("."):
            errors.append(f"{rel}: 新增链接文件名无效：{target}")
            continue
        card_file = worktree / box_spec["records_dir"] / f"{stem}.md"
        if not card_file.is_file():
            errors.append(f"{rel}: 新增链接指向的观察卡片不存在：{box_spec['records_dir']}/{stem}.md")
    return errors


def add_observation(
    vault: Path,
    *,
    box: str,
    title: str,
    observation: str,
    question: str = "",
    date: str = "",
) -> dict:
    vault = vault.resolve()
    boxes = {item["path"]: item for item in inspect_observation_boxes(vault)}
    spec = boxes.get(box)
    if spec is None:
        raise ValueError(f"未找到声明为观察箱的目标笔记：{box}")

    clean_title = OBS_TITLE_STRIP_RE.sub(" ", _inline(title)).strip(" .")[:48]
    clean_obs = _inline(observation)
    clean_question = _inline(question) if question else ""
    if not clean_title or not clean_obs:
        raise ValueError("观察标题和内容不能为空")
    day = date.strip() if date and date.strip() else _today_cn()
    if not _valid_date(day):
        raise ValueError(f"观察日期无效：{day}")

    key = hashlib.sha256(f"{day}\n{clean_obs}".encode("utf-8")).hexdigest()[:20]
    mark = f"<!-- yi-{key} -->"
    box_path = vault / spec["path"]
    records_dir = vault / spec["records_dir"]
    if records_dir.is_symlink():
        raise ValueError("观察记录目录不可为软链接")
    records_dir.mkdir(parents=True, exist_ok=True)

    existing_match: Path | None = None
    for p in sorted(records_dir.glob("*.md")):
        if p.is_symlink() or not p.is_file():
            continue
        try:
            if mark in p.read_text(encoding="utf-8"):
                existing_match = p
                break
        except (OSError, UnicodeError):
            continue

    box_stem = box_path.stem
    box_link_target = f"{spec['link_prefix']}/{box_stem}"
    before_box = box_path.read_text(encoding="utf-8")

    if existing_match is not None:
        card_path = existing_match
        status = "duplicate"
        card_content = None
    else:
        base_name = f"{day} · {clean_title}"
        card_path = records_dir / f"{base_name}.md"
        suffix = 2
        while card_path.exists() or card_path.is_symlink():
            card_path = records_dir / f"{base_name} · {suffix}.md"
            suffix += 1
        blocks = [f"**{day} · 观察**　{clean_obs}"]
        if clean_question:
            blocks.append(f"## 待想一想\n\n{clean_question}")
        summary = "\n\n".join(blocks)
        card_content = (
            f"---\n{NIGHTLY_MAINTENANCE_KEY}: {NIGHTLY_MAINTENANCE_SKIP}\n---\n\n"
            f"# {clean_title}\n\n"
            f"{mark}\n{summary}\n<!-- /yi -->\n\n"
            f"- [[{box_link_target}|{spec['label']}]]\n"
        )
        status = "added"

    card_link_target = f"{spec['link_prefix']}/{spec['records_subdir']}/{card_path.stem}"
    alias = card_path.stem.split(" · ", 1)[-1]
    index_line = f"- {day} · 观察 · [[{card_link_target}|{alias}]]"
    after_box = _append_index_line(before_box, index_line, f"[[{card_link_target}|")

    if card_content is not None:
        _atomic_write(card_path, card_content)
    if after_box != before_box:
        box_errors = validate_observation_box_change(vault, before_box, after_box, spec)
        if box_errors:
            if card_content is not None:
                card_path.unlink(missing_ok=True)
            raise ValueError("; ".join(box_errors))
        _atomic_write(box_path, after_box)

    card_errors = validate_observation_card(vault, card_path, spec)
    if card_errors:
        raise ValueError("; ".join(card_errors))

    return {
        "ok": True,
        "status": status,
        "box": spec["path"],
        "card": card_path.relative_to(vault).as_posix(),
        "title": clean_title,
        "date": day,
        "index_updated": after_box != before_box,
    }


def _read_stdin_payload() -> dict:
    data = json.load(sys.stdin)
    if not isinstance(data, dict):
        raise ValueError("JSON 输入必须为对象")
    return data


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--vault", type=Path, default=Path("."))
    sub = parser.add_subparsers(dest="command", required=True)

    sub.add_parser("inspect")

    task_p = sub.add_parser("add-task")
    task_p.add_argument("--stdin-json", action="store_true")
    task_p.add_argument("--title")
    task_p.add_argument("--parent-id")
    task_p.add_argument("--area")
    task_p.add_argument("--importance", default="中")
    task_p.add_argument("--deadline", default="")
    task_p.add_argument("--planned", default="")
    task_p.add_argument("--notes", default="")
    task_p.add_argument("--tags", action="append", default=[])

    obs_p = sub.add_parser("add-observation")
    obs_p.add_argument("--stdin-json", action="store_true")
    obs_p.add_argument("--box")
    obs_p.add_argument("--title")
    obs_p.add_argument("--observation")
    obs_p.add_argument("--question", default="")
    obs_p.add_argument("--date", default="")

    args = parser.parse_args(argv)
    try:
        if args.command == "inspect":
            result = inspect_vault(args.vault)
        elif args.command == "add-task":
            if args.stdin_json:
                payload = _read_stdin_payload()
                result = add_task(
                    args.vault,
                    title=payload.get("title", ""),
                    parent_id=payload.get("parent_id") or payload.get("parentId"),
                    area=payload.get("area"),
                    importance=payload.get("importance", "中"),
                    deadline=payload.get("deadline", ""),
                    planned=payload.get("planned", ""),
                    notes=payload.get("notes", ""),
                    tags=payload.get("tags") or [],
                )
            else:
                result = add_task(
                    args.vault,
                    title=args.title or "",
                    parent_id=args.parent_id,
                    area=args.area,
                    importance=args.importance,
                    deadline=args.deadline,
                    planned=args.planned,
                    notes=args.notes,
                    tags=args.tags,
                )
        elif args.command == "add-observation":
            if args.stdin_json:
                payload = _read_stdin_payload()
                result = add_observation(
                    args.vault,
                    box=payload.get("box", ""),
                    title=payload.get("title", ""),
                    observation=payload.get("observation", ""),
                    question=payload.get("question", ""),
                    date=payload.get("date", ""),
                )
            else:
                result = add_observation(
                    args.vault,
                    box=args.box or "",
                    title=args.title or "",
                    observation=args.observation or "",
                    question=args.question,
                    date=args.date,
                )
        else:
            raise ValueError(f"未知子命令：{args.command}")
    except (OSError, ValueError, json.JSONDecodeError) as exc:
        print(json.dumps({"ok": False, "error": str(exc)}, ensure_ascii=False), file=sys.stderr)
        return 1

    print(json.dumps(result, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
