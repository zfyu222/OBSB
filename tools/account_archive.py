"""Offline migration between trusted OBSB installations. No service credentials."""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import uuid
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from managed_nightly import check_repo, prepare, verify_directory
from nightly_orchestrator import (NightlyError, exclusive_lock, git,
                                  previous_successful_baseline, save_baseline)

ROOTS = ("InBox", "Raw", "Drived", "Assets")
CONTENT_DIRS = (*ROOTS, "template")
POLICY_FILES = (".gitignore", ".livesync/ignore")


def root_note(name):
    return not name.startswith(".") and Path(name).suffix.lower() == ".md"


def require(ok):
    if not ok:
        raise NightlyError("账号、历史、内容校验不一致，或目标并非空白新账号")


def account(root, owner):
    require(str(uuid.UUID(owner)) == owner)
    user = root / "users" / owner
    return root / "vaults" / owner, user / "runtime" / "nightly", user / "skills"


def files(folder):
    verify_directory(folder)
    for path in sorted(folder.rglob("*")):
        info = path.lstat()
        require(not path.is_symlink() and path.resolve() == path)
        if stat.S_ISDIR(info.st_mode):
            continue
        require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1)
        yield path


def checksum(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def inventory(folder):
    return {p.relative_to(folder).as_posix(): checksum(p) for p in files(folder)}


def sources(vault, skills):
    for name in CONTENT_DIRS:
        folder = vault / name
        if folder.exists() or folder.is_symlink():
            for path in files(folder):
                require(".git" not in path.relative_to(folder).parts)
                yield path, "vault/" + path.relative_to(vault).as_posix()
    # Preserve tracked ignore rules, never the LiveSync database or device settings.
    policies = [vault / name for name in POLICY_FILES]
    notes = [p for p in vault.iterdir() if root_note(p.name)]
    for path in policies + notes:
        if path.exists() or path.is_symlink():
            require(path.is_file() and path.resolve() == path and path.stat().st_nlink == 1)
            yield path, "vault/" + path.relative_to(vault).as_posix()
    if skills:
        for path in files(skills):
            yield path, "skills/" + path.relative_to(skills).as_posix()


def staged(vault):
    return subprocess.run(["git", "-C", str(vault), "diff", "--cached", "--binary", "--full-index", "HEAD"],
                          check=True, capture_output=True).stdout


def history(vault, state):
    baseline = previous_successful_baseline(state)
    require(baseline and re.fullmatch(r"[0-9a-f]{40}|[0-9a-f]{64}", baseline))
    git(vault, "merge-base", "--is-ancestor", baseline, "HEAD")
    head = git(vault, "rev-parse", "HEAD").stdout.strip()
    branch = git(vault, "symbolic-ref", "HEAD").stdout.strip()
    require(branch.startswith("refs/heads/"))
    require(not git(vault, "ls-files", "-u").stdout)
    return {"head": head, "branch": branch, "baseline": baseline}


def export(root, owner, archive, legacy=None):
    vault, state, skills = account(root, owner)
    if legacy:
        vault, state, skills = legacy
        verify_directory(vault / ".git")
    else:
        prepare(root, owner)
    require(not archive.exists())
    for folder in (vault, state, skills):
        if folder:
            verify_directory(folder)
            require(not archive.is_relative_to(folder))
    with exclusive_lock(state), tempfile.TemporaryDirectory(dir=archive.parent) as temp:
        if not legacy:
            check_repo(vault, state)
        dest = Path(temp) / "snapshot"
        data = dest / "data"
        data.mkdir(parents=True)
        before = history(vault, state)
        git(vault, "bundle", "create", str(data / "history.bundle"), "--all")
        git(vault, "bundle", "verify", str(data / "history.bundle"))
        (data / "index.patch").write_bytes(staged(vault))
        for src, relative in sources(vault, skills):
            to = data / relative
            to.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(src, to)
        manifest = inventory(data)
        # Re-scan after copying. Never publish a mix of two live revisions.
        copied = {k: v for k, v in manifest.items() if k.startswith(("vault/", "skills/"))}
        require(copied == {name: checksum(p) for p, name in sources(vault, skills)})
        require(before == history(vault, state) and staged(vault) == (data / "index.patch").read_bytes())
        (dest / "manifest.json").write_text(json.dumps({
            "format": 1, "owner": owner, "history": before, "files": manifest
        }, ensure_ascii=False), encoding="utf-8")
        dest.rename(archive)


def restore(root, owner, archive, source_owner=None):
    vault, state, skills = account(root, owner)
    verify_directory(archive)
    meta = archive / "manifest.json"
    require(meta.is_file() and meta.resolve() == meta)
    manifest = json.loads(meta.read_text(encoding="utf-8"))
    require(manifest["format"] == 1 and manifest["owner"] == (source_owner or owner))
    data = archive / "data"
    require(inventory(data) == manifest["files"])
    for directory in (vault, state, skills):
        verify_directory(directory)
    marker = state / "new-vault"
    require(list(state.iterdir()) == [marker] and marker.resolve() == marker and marker.read_text() == owner)
    require(not any(skills.iterdir()))
    require(all(p.name in CONTENT_DIRS and p.is_dir() and p.resolve() == p and not any(p.iterdir())
                for p in vault.iterdir()))
    require(not (root / "server" / "livesync" / (owner + ".json")).exists())
    with exclusive_lock(state), tempfile.TemporaryDirectory(dir=root) as temp:
        # Build in a private tree. Never check out untrusted files, copy hooks,
        # or replace the destination before history and baseline are verified.
        work = Path(temp).resolve()
        fresh, runtime, personal = account(work, owner)
        for p in (fresh, runtime.parent, personal):
            p.mkdir(parents=True)
        for name in ROOTS:
            (fresh / name).mkdir()
        prepare(work, owner, adopt_all=True)
        history0 = manifest["history"]
        bundle = str(data / "history.bundle")
        git(fresh, "bundle", "verify", bundle)
        git(fresh, "fetch", "--update-head-ok", "--no-write-fetch-head", bundle, "+refs/*:refs/*")
        require(history0["branch"].startswith("refs/heads/"))
        git(fresh, "symbolic-ref", "HEAD", history0["branch"])
        git(fresh, "reset", "--mixed", "HEAD")
        git(fresh, "fsck", "--full", "--no-dangling")
        patch = (data / "index.patch").read_bytes()
        if patch:
            subprocess.run(["git", "-C", str(fresh), "apply", "--cached", "--binary", "-"],
                           input=patch, check=True, capture_output=True)
        for key, expected in manifest["files"].items():
            if key in ("history.bundle", "index.patch"):
                continue
            parts = Path(key).parts
            require(".git" not in parts and len(parts) >= 2)
            if parts[0] == "vault":
                require((len(parts) >= 3 and parts[1] in CONTENT_DIRS)
                        or (len(parts) == 2 and root_note(parts[1]))
                        or key[6:] in POLICY_FILES)
                target = fresh.joinpath(*parts[1:])
            else:
                require(parts[0] == "skills")
                target = personal.joinpath(*parts[1:])
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(data / key, target)
            require(checksum(target) == expected)
        save_baseline(runtime, history0["baseline"])
        check_repo(fresh, runtime)
        require(history(fresh, runtime) == history0 and staged(fresh) == patch)
        # Git for Windows marks its pointer hidden. Reopen without O_CREAT.
        with (fresh / ".git").open("r+", encoding="utf-8", newline="\n") as pointer:
            pointer.write("gitdir: " + (state / "repository.git").as_posix() + "\n")
            pointer.truncate()
        # The lock remains at its original location throughout activation.
        moved = []
        try:
            for src, dst in [(vault, work / "empty"), (skills, work / "empty-skills"),
                             (runtime / "repository.git", state / "repository.git"),
                             (runtime / "nightly-state.json", state / "nightly-state.json"),
                             (personal, skills), (fresh, vault)]:
                src.rename(dst)
                moved.append((src, dst))
            check_repo(vault, state)
            marker.unlink()
        except BaseException:
            for src, dst in reversed(moved):
                dst.rename(src)
            raise


if __name__ == "__main__":
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=["export", "legacy", "restore", "verify"])
    parser.add_argument("--source-owner")
    for name in ("root", "archive", "vault", "state", "skills"):
        parser.add_argument("--" + name, type=Path, required=name in ("root", "archive"))
    parser.add_argument("--owner", required=True)
    a = parser.parse_args()
    try:
        if a.action == "restore":
            restore(a.root.resolve(), a.owner, a.archive.resolve(), a.source_owner)
        elif a.action == "verify":
            with tempfile.TemporaryDirectory(dir=a.root.resolve()) as tmp:
                target = Path(tmp).resolve()
                vault, state, skills = account(target, a.owner)
                for folder in (vault, state, skills):
                    folder.mkdir(parents=True)
                (state / "new-vault").write_text(a.owner)
                restore(target, a.owner, a.archive.resolve())
        else:
            legacy = None
            if a.action == "legacy":
                require(a.vault and a.state)
                legacy = (a.vault.resolve(), a.state.resolve(), a.skills.resolve() if a.skills else None)
            export(a.root.resolve(), a.owner, a.archive.resolve(), legacy)
        print("OK")
    except (OSError, NightlyError, ValueError, KeyError, subprocess.CalledProcessError):
        sys.exit("操作失败。请检查账号归属、历史基准、归档完整性及目标是否为未启用同步的空账号。")
