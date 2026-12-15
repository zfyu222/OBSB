"""Private stdio bridge between OBSB Server and the existing deterministic orchestrator."""
from __future__ import annotations

import json
import os
import re
import stat
import sys
import uuid
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from nightly_orchestrator import (NightlyError, execute, exclusive_lock, git,
                                  previous_successful_baseline, save_baseline)


def emit(**data):
    print(json.dumps(data, ensure_ascii=False, separators=(",", ":")), flush=True)


def request(action, **data):
    emit(action=action, **data)
    answer = sys.stdin.readline()
    if not answer:
        raise NightlyError("OBSB 已停止本轮整理")
    result = json.loads(answer)
    if result.get("ok") is not True:
        raise NightlyError(str(result.get("error") or "OBSB 未确认本轮操作")[:2000])
    return result


def verify_directory(path: Path):
    if not path.is_dir() or path.resolve() != path or path.is_symlink():
        raise NightlyError("目录归属核验失败")


def safe_tree(path: Path):
    verify_directory(path)
    # Reject aliases before the manager opens any text or Git metadata. Never
    # descend into an attachment directory for content inspection.
    for base, dirs, files in os.walk(path, followlinks=False):
        for part in dirs + files:
            candidate = Path(base) / part
            info = candidate.lstat()
            if not stat.S_ISDIR(info.st_mode) and not (stat.S_ISREG(info.st_mode) and info.st_nlink == 1):
                raise NightlyError("目录中存在链接或特殊文件")
        if Path(base) == path and "Assets" in dirs:
            dirs.remove("Assets")


def check_repo(vault: Path, state: Path):
    pointer = vault / ".git"
    repo = state / "repository.git"
    verify_directory(repo)
    if not pointer.is_file() or pointer.is_symlink() or pointer.stat().st_nlink != 1:
        raise NightlyError("无法确认知识库 Git 归属")
    if pointer.read_text(encoding="utf-8").strip().replace("\\", "/") != "gitdir: " + repo.as_posix():
        raise NightlyError("知识库 Git 指向其他目录")
    previous = previous_successful_baseline(state)
    if not previous or not re.fullmatch("[0-9a-f]{40}|[0-9a-f]{64}", previous):
        raise NightlyError("上次成功基准缺失，必须先恢复或核对待整理范围")
    if git(vault, "merge-base", "--is-ancestor", previous, "HEAD", check=False).returncode:
        raise NightlyError("整理基准不属于当前知识库历史")


def prepare(root: Path, owner: str, *, adopt_all=False):
    if str(uuid.UUID(owner)) != owner:
        raise NightlyError("账号编号无效")
    user = root / "users" / owner
    vault = root / "vaults" / owner
    for path in (root, user, user / "runtime", vault):
        verify_directory(path)
    state = user / "runtime" / "nightly"
    worktrees = user / "worktrees"
    marker = state / "new-vault"
    for directory in (state, worktrees):
        directory.mkdir(mode=0o700, exist_ok=True)
        verify_directory(directory)
    with exclusive_lock(state):
        safe_tree(vault)
        repo = state / "repository.git"
        if not (vault / ".git").exists() and not repo.exists():
            # A new account is marked while its vault is still empty. Older
            # accounts require explicit administrator review, never use HEAD.
            if (state / "nightly-state.json").exists() or not (adopt_all or
                    (marker.is_file() and marker.read_text(encoding="utf-8") == owner)):
                raise NightlyError("未建立知识库历史，请先恢复或核对整理基准")
            git(vault, "init", "-b", "main", "--separate-git-dir", str(repo), ".")
            git(vault, "config", "user.name", "OBSB")
            git(vault, "config", "user.email", "obsb@localhost.invalid")
            git(vault, "config", "core.autocrlf", "false")
            (repo / "info" / "exclude").write_text(
                "*\n!*/\n!/Raw/**/*.md\n!/InBox/**/*.md\n!/Drived/**/*.md\n!/.gitignore\n",
                encoding="utf-8")
            # The initial commit is empty even if pending notes arrived after
            # account creation. Snapshotting those files happens inside execute.
            git(vault, "commit", "--allow-empty", "-m", "OBSB empty vault baseline")
            save_baseline(state, git(vault, "rev-parse", "HEAD").stdout.strip())
            marker.unlink(missing_ok=True)
        check_repo(vault, state)
    return vault, worktrees, state


def main():
    root = Path(sys.argv[1]).resolve()
    owner, action = sys.argv[2:4]
    if action not in {"run", "init", "adopt-pending", "vault"}:
        raise NightlyError("不支持的整理操作")
    vault, worktrees, state = prepare(root, owner, adopt_all=action == "adopt-pending")
    if action in {"init", "adopt-pending"}:
        emit(status="ready")
        return

    def checkpoint():
        safe_tree(vault)
        check_repo(vault, state)
        request("check")

    if action == "vault":
        from managed_vault import dispatch
        data = request("vault")
        emit(status="vault", **dispatch(vault, worktrees, state, data, checkpoint, safe_tree))
        return

    def agent(worktree: Path, errors: list[str]):
        verify_directory(worktree)
        pointer = worktree / ".git"
        before = pointer.read_bytes()
        result = request("agent", feedback=errors[:30])
        safe_tree(worktree)
        if not pointer.is_file() or before != pointer.read_bytes():
            raise NightlyError("隔离工作区 Git 元数据已变化")
        return result["session"]

    result = execute(vault, worktrees, state, agent, checkpoint=checkpoint)
    emit(status=result.status, baseline=result.baseline, changes=result.changes,
         error=result.error, session=result.session)


if __name__ == "__main__":
    try:
        main()
    except (ValueError, OSError, KeyError, NightlyError) as error:
        emit(status="startup_failed", error=str(error) if isinstance(error, NightlyError) else "无法启动整理，请检查服务端环境")
        sys.exit(1)
