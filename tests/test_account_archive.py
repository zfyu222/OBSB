import sys
import tempfile
import unittest
import uuid
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "tools"))
from account_archive import account, export, restore, ROOTS
from managed_nightly import prepare, check_repo
from nightly_orchestrator import (NightlyError, git, previous_successful_baseline, raw_candidates,
                                  save_baseline, snapshot_visible_state)


class Recovery(unittest.TestCase):
    def setUp(self):
        space = tempfile.TemporaryDirectory()
        self.addCleanup(space.cleanup)
        self.base = Path(space.name).resolve()
        self.owner = str(uuid.uuid4())
        self.archive = self.base / "backup"

    def empty(self, name):
        root = self.base / name
        vault, state, personal = account(root, self.owner)
        for d in (personal, state, *[vault / n for n in ROOTS]):
            d.mkdir(parents=True)
        (state / "new-vault").write_text(self.owner)
        return root, vault, state, personal

    def test_pending_and_after_switch(self):
        root, vault, state, personal = self.empty("first")
        prepare(root,self.owner)
        baseline = previous_successful_baseline(state)
        (vault / "Raw/历史.md").write_text("original")
        snapshot_visible_state(vault)
        (vault / "Raw/待维护.md").write_text("staged")
        git(vault, "add", "--", "Raw/待维护.md")
        (vault / "Raw/待维护.md").write_text("pending")
        (vault / "InBox/new.md").write_text("draft")
        (vault / "Assets/test.bin").write_bytes(bytes(range(256)))
        (personal / "personal").mkdir()
        (personal / "personal/SKILL.md").write_text("rule")
        (vault / ".obsidian").mkdir()
        (vault / ".obsidian/data.json").write_text("excluded")
        export(root,self.owner,self.archive)
        self.assertFalse((self.archive / "data/vault/.obsidian").exists())
        target, got, runtime, skills = self.empty("another")
        restore(target,self.owner,self.archive)
        check_repo(got,runtime)
        self.assertEqual(previous_successful_baseline(runtime),baseline)
        self.assertEqual(git(got,"show",":Raw/待维护.md").stdout,"staged")
        self.assertEqual((got / "Raw/待维护.md").read_text(),"pending")
        self.assertEqual((got / "InBox/new.md").read_text(),"draft")
        self.assertEqual((got / "Assets/test.bin").read_bytes(),bytes(range(256)))
        self.assertEqual((skills / "personal/SKILL.md").read_text(),"rule")
        after = snapshot_visible_state(got)
        self.assertEqual(raw_candidates(got,baseline,after),["Raw/历史.md","Raw/待维护.md"])
        with self.assertRaises(NightlyError):
            restore(target,self.owner,self.archive)

    def test_invalid_source_or_destination(self):
        root, vault, state, personal = self.empty("first")
        prepare(root,self.owner)
        baseline = previous_successful_baseline(state)
        (state / "nightly-state.json").unlink()
        with self.assertRaises(NightlyError):
            export(root,self.owner,self.archive)
        save_baseline(state, "a"*40)
        with self.assertRaises(NightlyError):
            export(root,self.owner,self.archive)
        save_baseline(state, baseline)
        export(root,self.owner,self.archive)
        target, got, runtime, _ = self.empty("empty")
        with self.assertRaises(NightlyError):
            restore(target,str(uuid.uuid4()),self.archive)
        (got / "Raw/a.md").write_text("keep")
        with self.assertRaises(NightlyError):
            restore(target,self.owner,self.archive)
        self.assertEqual((got / "Raw/a.md").read_text(),"keep")
        (self.archive / "data/history.bundle").write_bytes(b"corrupted")
        target, got, runtime, _ = self.empty("third")
        with self.assertRaises(NightlyError):
            restore(target,self.owner,self.archive)
        self.assertTrue((runtime / "new-vault").exists())

    def test_legacy(self):
        old = self.base / "legacy"
        state = self.base / "nightly"
        state.mkdir()
        (old / "Raw").mkdir(parents=True)
        git(old,"init","-b","master")
        git(old,"config","user.name","Test")
        git(old,"config","user.email","test@localhost.invalid")
        git(old,"commit","--allow-empty","-m","old history")
        head = git(old,"rev-parse","HEAD").stdout.strip()
        save_baseline(state,head)
        (old / "Raw/pending.md").write_text("legacy")
        (old / "template").mkdir()
        (old / ".livesync").mkdir()
        (old / ".livesync/profile.json").write_text("not archived")
        (old / ".hidden.md").write_text("not archived")
        extra = {"template/模板.md": "template", "未命名.md": "", ".livesync/ignore": "**/@eaDir/**"}
        for name, body in extra.items():
            (old / name).write_text(body, encoding="utf-8")
        git(old, "add", "--", ".livesync/ignore")
        git(old, "commit", "-m", "Track sync ignore policy")
        head = git(old,"rev-parse","HEAD").stdout.strip()
        target, got, runtime, _ = self.empty("new")
        export(target,self.owner,self.archive,(old,state,None))
        restore(target,self.owner,self.archive)
        for name, body in extra.items():
            self.assertEqual((got / name).read_text(encoding="utf-8"), body)
        self.assertFalse((got / ".livesync/profile.json").exists())
        self.assertFalse((got / ".hidden.md").exists())
        self.assertEqual(git(got,"rev-parse","HEAD").stdout.strip(),head)
        self.assertEqual(git(got,"symbolic-ref","HEAD").stdout.strip(),"refs/heads/master")
        self.assertEqual(raw_candidates(got,head,snapshot_visible_state(got)),["Raw/pending.md"])
