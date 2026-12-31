from __future__ import annotations

import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "tools"))

from inbox_route import (  # noqa: E402
    OBSERVATION_TARGET_KEY,
    OBSERVATION_TARGET_VALUE,
    TASK_BOARD_REL,
    add_observation,
    add_task,
    inspect_vault,
    parse_task_board,
    validate_observation_box_change,
    validate_observation_card,
    validate_task_board_change,
)

SAMPLE_BOARD = """---
nightly_maintenance: skip
obsb_tasks: 2
---

# 当前任务

<!-- obsb-file {"type":"current","version":1,"revision":"n-rev-0","format":2} -->

- [ ] 工作 ^n-work-1
  <!-- obsb-meta {"created":"2026-12-17T15:03:24.828Z","updated":"2026-12-17T15:03:27.298Z"} -->
- [ ] 生活 ^n-life-1
  <!-- obsb-meta {"created":"2026-12-17T15:03:27.522Z","updated":"2026-12-24T01:31:08.662Z"} -->
  - [ ] 报销 ^n-reimburse-1
    <!-- obsb-meta {"created":"2026-12-24T01:31:19.741Z","updated":"2026-12-24T01:31:19.741Z"} -->
- 领域：学习 ^n-study-1
  <!-- obsb-meta {"created":"2026-12-20T00:00:00.000Z","updated":"2026-12-20T00:00:00.000Z"} -->
"""

SAMPLE_BOX = f"""---
nightly_maintenance: skip
{OBSERVATION_TARGET_KEY}: {OBSERVATION_TARGET_VALUE}
---

# 笔记 · 观察箱

[[首页|首页]]

## 案例

- 2026-12-17 · 观察 · [[示例箱/记录/2026-12-17 · 旧观察|旧观察]]
"""


class InboxRouteTests(unittest.TestCase):
    def make_vault(self, root: Path, *, board: str | None = SAMPLE_BOARD, box: str | None = SAMPLE_BOX) -> Path:
        vault = root / "vault"
        vault.mkdir()
        if board is not None:
            bp = vault / TASK_BOARD_REL
            bp.parent.mkdir(parents=True, exist_ok=True)
            bp.write_text(board, encoding="utf-8")
        if box is not None:
            op = vault / "Raw/项目甲/示例箱/示例箱·观察箱.md"
            op.parent.mkdir(parents=True, exist_ok=True)
            op.write_text(box, encoding="utf-8")
            (op.parent / "记录").mkdir(exist_ok=True)
        return vault

    def test_inspect_vault_detects_format2_board_and_observation_box(self):
        with tempfile.TemporaryDirectory() as tmp:
            vault = self.make_vault(Path(tmp))
            info = inspect_vault(vault)
            self.assertEqual(info["task_board"]["path"], TASK_BOARD_REL)
            titles = [p["title"] for p in info["task_board"]["parents"]]
            self.assertEqual(titles, ["工作", "生活", "学习"])
            self.assertEqual(len(info["observation_boxes"]), 1)
            spec = info["observation_boxes"][0]
            self.assertEqual(spec["path"], "Raw/项目甲/示例箱/示例箱·观察箱.md")
            self.assertEqual(spec["records_dir"], "Raw/项目甲/示例箱/记录")
            self.assertEqual(spec["label"], "观察箱")
            self.assertEqual(spec["link_prefix"], "示例箱")

    def test_inspect_vault_ignores_legacy_format1_board(self):
        legacy = """---
nightly_maintenance: skip
obsb_tasks: 1
---

<!-- obsb-file {"type":"current","version":1,"revision":"n-old"} -->
"""
        with tempfile.TemporaryDirectory() as tmp:
            vault = self.make_vault(Path(tmp), board=legacy, box=None)
            info = inspect_vault(vault)
            self.assertIsNone(info["task_board"])
            self.assertEqual(info["observation_boxes"], [])

    def test_add_task_existing_area_top_level_group_new_area_and_duplicate_guard(self):
        with tempfile.TemporaryDirectory() as tmp:
            vault = self.make_vault(Path(tmp))
            board_path = vault / TASK_BOARD_REL
            before = board_path.read_text(encoding="utf-8")

            # Add under top-level task group "生活" with title punctuation & attributes
            res1 = add_task(
                vault,
                title="今晚收拾行李 [出差]",
                area="生活",
                importance="高",
                deadline="2026-12-30",
                planned="2026-12-30",
                tags=["出行"],
                notes="来自 InBox\n带充电器",
            )
            self.assertEqual(res1["status"], "added")
            self.assertEqual(res1["parent_id"], "n-life-1")
            self.assertEqual(res1["created_area"], False)

            after1 = board_path.read_text(encoding="utf-8")
            self.assertEqual(validate_task_board_change(before, after1), [])
            parsed1 = parse_task_board(after1)
            self.assertNotEqual(parsed1["meta"]["revision"], "n-rev-0")
            added = parsed1["by_id"][res1["id"]]
            self.assertEqual(added["title"], "今晚收拾行李 [出差]")
            self.assertEqual(added["importance"], "high")
            self.assertEqual(added["deadline"], "2026-12-30")
            self.assertEqual(added["planned"], "2026-12-30")
            self.assertEqual(added["tags"], ["出行"])
            self.assertEqual(added["notes"], "来自 InBox\n带充电器")
            self.assertEqual(added["parent"], "n-life-1")
            self.assertEqual(added["depth"], 1)

            # Duplicate active task under same parent is skipped cleanly
            dup = add_task(vault, title="今晚收拾行李 [出差]", area="生活")
            self.assertEqual(dup["status"], "duplicate")
            self.assertEqual(dup["id"], res1["id"])
            self.assertEqual(board_path.read_text(encoding="utf-8"), after1)

            # Match existing kind=="area" node
            res2 = add_task(vault, title="整理读书笔记", area="学习")
            self.assertEqual(res2["parent_id"], "n-study-1")
            self.assertEqual(res2["created_area"], False)

            # Missing area creates a new top-level area
            res3 = add_task(vault, title="预约洗牙", area="健康")
            self.assertEqual(res3["status"], "added")
            self.assertEqual(res3["created_area"], True)
            parsed3 = parse_task_board(board_path.read_text(encoding="utf-8"))
            self.assertEqual(parsed3["by_id"][res3["parent_id"]]["kind"], "area")
            self.assertEqual(parsed3["by_id"][res3["parent_id"]]["title"], "健康")
            self.assertEqual(parsed3["by_id"][res3["id"]]["parent"], res3["parent_id"])

            # Root task without area or parent_id
            res4 = add_task(vault, title="临时杂项")
            self.assertIsNone(res4["parent_id"])
            self.assertEqual(validate_task_board_change(before, board_path.read_text(encoding="utf-8")), [])

    def test_add_task_rejects_invalid_inputs(self):
        with tempfile.TemporaryDirectory() as tmp:
            vault = self.make_vault(Path(tmp))
            with self.assertRaises(ValueError):
                add_task(vault, title="   ")
            with self.assertRaises(ValueError):
                add_task(vault, title="日期错", deadline="2026-02-30")
            with self.assertRaises(ValueError):
                add_task(vault, title="注入", notes="<!-- obsb-meta {} -->")
            with self.assertRaises(ValueError):
                add_task(vault, title="优先级错", importance="超高")

    def test_validate_task_board_change_blocks_mutations_and_bad_hierarchy(self):
        modified_existing = SAMPLE_BOARD.replace("报销", "改名后的报销")
        self.assertTrue(validate_task_board_change(SAMPLE_BOARD, modified_existing))

        dropped_skip = SAMPLE_BOARD.replace("nightly_maintenance: skip\n", "")
        self.assertTrue(validate_task_board_change(SAMPLE_BOARD, dropped_skip))

        area_under_task = SAMPLE_BOARD.replace(
            "- [ ] 报销 ^n-reimburse-1",
            "- 领域：非法子领域 ^n-bad-area\n    <!-- obsb-meta {\"created\":\"2026-12-30T00:00:00.000Z\",\"updated\":\"2026-12-30T00:00:00.000Z\"} -->\n  - [ ] 报销 ^n-reimburse-1",
        )
        self.assertTrue(validate_task_board_change(SAMPLE_BOARD, area_under_task))

        deleted_node = SAMPLE_BOARD.replace(
            "  - [ ] 报销 ^n-reimburse-1\n    <!-- obsb-meta {\"created\":\"2026-12-24T01:31:19.741Z\",\"updated\":\"2026-12-24T01:31:19.741Z\"} -->\n",
            "",
        )
        self.assertTrue(validate_task_board_change(SAMPLE_BOARD, deleted_node))

    def test_cross_language_fnv1a_vectors_collision_and_append_only_on_missing_id_board(self):
        vector_board = "\n".join([
            "---",
            "nightly_maintenance: skip",
            "obsb_tasks: 2",
            "---",
            "",
            "# 当前任务",
            "",
            '<!-- obsb-file {"type":"current","version":1,"revision":"n-vec","format":2} -->',
            "",
            "- 领域：研发与生活",
            "  - [ ] 整理周报 \\[Q4\\]",
            "    - [ ] 核对指标",
            "  - [ ] 复盘",
            "  - [ ] 复盘 ^n-explicit-review   ",
            "  - [ ] 复盘",
            "  - [ ] 裸块兼容 ^3f8a1c   ",
            "",
        ])
        parsed = parse_task_board(vector_board)
        self.assertEqual(
            [(n["kind"], n["title"], n["id"], n["parent"]) for n in parsed["nodes"]],
            [
                ("area", "研发与生活", "n-auto-322ad967dd2a", None),
                ("task", "整理周报 [Q4]", "n-auto-204edfa74613", "n-auto-322ad967dd2a"),
                ("task", "核对指标", "n-auto-600389b6ac0b", "n-auto-204edfa74613"),
                ("task", "复盘", "n-auto-f308cc6a8495", "n-auto-322ad967dd2a"),
                ("task", "复盘", "n-explicit-review", "n-auto-322ad967dd2a"),
                ("task", "复盘", "n-auto-f308cd6a8495", "n-auto-322ad967dd2a"),
                ("task", "裸块兼容", "n-3f8a1c", "n-auto-322ad967dd2a"),
            ],
        )

        # Two-phase collision avoidance when explicit IDs appear later in document.
        colliding = vector_board + "- [ ] 后置撞名A ^n-auto-322ad967dd2a\n- [ ] 后置撞名B ^n-3f8a1c\n"
        col_parsed = parse_task_board(colliding)
        self.assertEqual(col_parsed["nodes"][0]["id"], "n-auto-322ad967dd2a-2")
        self.assertEqual(col_parsed["nodes"][6]["id"], "n-3f8a1c-2")

        # Explicit duplicate IDs and empty titles must still raise ValueError.
        with self.assertRaisesRegex(ValueError, "重复节点 ID"):
            parse_task_board(vector_board + "- [ ] 重复显式 ^n-explicit-review\n")
        for bad_line in ("- [ ]    \n", "- [ ] ^n-only\n", "- [ ]    ^n-only\n", "- [ ]    ^3f8a1c\n", "- 领域：   \n"):
            with self.assertRaisesRegex(ValueError, "标题"):
                parse_task_board(SAMPLE_BOARD + bad_line)

        # Append-only add_task on a board containing missing-ID nodes succeeds and keeps existing lines intact.
        with tempfile.TemporaryDirectory() as tmp:
            vault = self.make_vault(Path(tmp), board=vector_board, box=None)
            info = inspect_vault(vault)
            self.assertEqual(
                info["task_board"]["parents"],
                [{"id": "n-auto-322ad967dd2a", "title": "研发与生活", "kind": "area", "depth": 0, "path": []}],
            )
            dup = add_task(vault, title="复盘", area="研发与生活")
            self.assertEqual(dup["status"], "duplicate")
            self.assertEqual(dup["id"], "n-auto-f308cc6a8495")

            added = add_task(vault, title="补齐单测", parent_id="n-auto-204edfa74613", deadline="2026-12-31")
            self.assertEqual(added["status"], "added")
            after_text = (vault / TASK_BOARD_REL).read_text(encoding="utf-8")
            self.assertEqual(validate_task_board_change(vector_board, after_text), [])
            self.assertIn("\n- 领域：研发与生活\n", after_text)
            self.assertIn("\n  - [ ] 整理周报 \\[Q4\\]\n", after_text)
            self.assertIn("\n  - [ ] 裸块兼容 ^3f8a1c   \n", after_text)

    def test_add_observation_creates_compatible_card_handles_dedup_and_collision(self):
        with tempfile.TemporaryDirectory() as tmp:
            vault = self.make_vault(Path(tmp))
            box_rel = "Raw/项目甲/示例箱/示例箱·观察箱.md"
            box_path = vault / box_rel
            before_box = box_path.read_text(encoding="utf-8")

            res = add_observation(
                vault,
                box=box_rel,
                title="为什么列清单反而容易开始",
                observation="把任务写小成一步之后，我明显更容易动起来 [实测]。",
                question="有没有反例？",
                date="2026-12-30",
            )
            self.assertEqual(res["status"], "added")
            self.assertEqual(res["index_updated"], True)

            card_path = vault / res["card"]
            card_text = card_path.read_text(encoding="utf-8")
            self.assertIn("nightly_maintenance: skip", card_text)
            self.assertIn("<!-- yi-", card_text)
            self.assertIn("**2026-12-30 · 观察**　把任务写小成一步之后，我明显更容易动起来 ［实测］。", card_text)
            self.assertIn("## 待想一想\n\n有没有反例？", card_text)
            self.assertIn("- [[示例箱/示例箱·观察箱|观察箱]]", card_text)

            after_box = box_path.read_text(encoding="utf-8")
            self.assertTrue(after_box.startswith(before_box.rstrip("\n")))
            spec = inspect_vault(vault)["observation_boxes"][0]
            self.assertEqual(validate_observation_box_change(vault, before_box, after_box, spec), [])
            self.assertEqual(validate_observation_card(vault, card_path, spec), [])

            # Duplicate observation on same date reuses card idempotently
            dup = add_observation(
                vault,
                box=box_rel,
                title="换一个标题",
                observation="把任务写小成一步之后，我明显更容易动起来 [实测]。",
                date="2026-12-30",
            )
            self.assertEqual(dup["status"], "duplicate")
            self.assertEqual(dup["card"], res["card"])
            self.assertEqual(box_path.read_text(encoding="utf-8"), after_box)

            # Different observation with same title on same day gets numeric suffix
            col = add_observation(
                vault,
                box=box_rel,
                title="为什么列清单反而容易开始",
                observation="今天换了个场景再次注意到启动阻力变低了。",
                date="2026-12-30",
            )
            self.assertEqual(col["status"], "added")
            self.assertNotEqual(col["card"], res["card"])
            self.assertTrue(col["card"].endswith("· 2.md"))

    def test_validate_observation_box_and_card_reject_bad_changes(self):
        with tempfile.TemporaryDirectory() as tmp:
            vault = self.make_vault(Path(tmp))
            box_rel = "Raw/项目甲/示例箱/示例箱·观察箱.md"
            spec = inspect_vault(vault)["observation_boxes"][0]
            before = (vault / box_rel).read_text(encoding="utf-8")

            edited = before.replace("旧观察", "被改写")
            self.assertTrue(validate_observation_box_change(vault, before, edited, spec))

            dangling = before.rstrip("\n") + "\n- 2026-12-30 · 观察 · [[示例箱/记录/2026-12-30 · 不存在|不存在]]\n"
            self.assertTrue(validate_observation_box_change(vault, before, dangling, spec))

            bad_card = vault / spec["records_dir"] / "2026-12-30 · 坏卡.md"
            bad_card.write_text("# 坏卡\n\n没有 frontmatter\n", encoding="utf-8")
            errs = validate_observation_card(vault, bad_card, spec)
            self.assertGreaterEqual(len(errs), 3)

    def test_cli_stdin_json_subcommands(self):
        with tempfile.TemporaryDirectory() as tmp:
            vault = self.make_vault(Path(tmp))
            cli = [sys.executable, str(ROOT / "tools/inbox_route.py"), "--vault", str(vault)]

            insp = subprocess.run(cli + ["inspect"], capture_output=True, text=True, check=True)
            data = json.loads(insp.stdout)
            self.assertEqual(data["task_board"]["path"], TASK_BOARD_REL)

            task_res = subprocess.run(
                cli + ["add-task", "--stdin-json"],
                input=json.dumps({"title": "买牛奶", "area": "生活"}, ensure_ascii=False),
                capture_output=True,
                text=True,
                check=True,
            )
            self.assertEqual(json.loads(task_res.stdout)["status"], "added")

            obs_res = subprocess.run(
                cli + ["add-observation", "--stdin-json"],
                input=json.dumps(
                    {
                        "box": "Raw/项目甲/示例箱/示例箱·观察箱.md",
                        "title": "灵感一条",
                        "observation": "早起散步时想到了简化菜单的方法。",
                        "date": "2026-12-30",
                    },
                    ensure_ascii=False,
                ),
                capture_output=True,
                text=True,
                check=True,
            )
            self.assertEqual(json.loads(obs_res.stdout)["status"], "added")


if __name__ == "__main__":
    unittest.main()
