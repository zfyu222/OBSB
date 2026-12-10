# 默认工作：维护 Obsidian 知识库

OpenCode `workspace` 的日常对话默认围绕 `vault/` 中的笔记：先搜索相关 Markdown，再按用户要求回答或直接编辑正式 vault。普通正文编辑保留现有属性、来源和链接；标签与递归摘要可以留到下一次完整整理。问答使用笔记位置的 Obsidian 链接，并区分笔记内容与 AI 推断。

- **默认问答先检索**：日常知识问题、个人经历回忆、解释与建议均先加载 `.opencode/skills/knowledge-qa/SKILL.md`，实际搜索相关 vault Markdown，再回答。用户不必说“查笔记”或“根据知识库”；即使模型知道答案，也不能跳过检索直接使用通用知识。用户明确要求不查笔记、纯闲聊或讨论框架本身时，才不走此默认流程。
- 首轮无结果时，用同义词、别名或更宽的主题词补搜，再判断证据是否足够。未经实际检索，不得直接回答“不知道”“没有记录”或“知识库未覆盖”。vault 不存在、不可读或搜索工具失败时，明确说“本次无法检索知识库”及原因，不把访问失败当作没有笔记。
- 回答简要交代实际检索的主题和命中的笔记；没有足够依据时说明本次检索未找到足够依据，不能断言全库没有。需要补充通用知识时单独标为“通用知识补充”，不要伪装成笔记内容或有笔记支撑的 AI 推断。

- `vault/InBox/` 收集未整理内容；`vault/Raw/` 保存知识笔记；`vault/Drived/整理日志/` 保存完整整理报告；附件只放在 `vault/Assets/`，不读取附件内容。
- 笔记编辑、问答、标签、摘要、结构操作和恢复，按任务加载 `.opencode/skills/` 中对应的 Skill。结构操作通过 `tools/vault_ops.py`；不要直接移动或删除笔记。
- 用户要求把书籍或指定章节整理为读书笔记、读书导图，或续做、扩写已有读书笔记时，加载 `.opencode/skills/book-notes/SKILL.md`。
- 读取、问答、摘要或编辑思维导图笔记，或候选 Markdown 含 `mm:page` / `mm:node` / `mm:summaries` 标记时，额外加载 `.opencode/skills/mindmap-reading/SKILL.md`，理解分页、主树与独立概括关联后再省略显示元数据；读取规则维护在该 Skill 中。
- 用户要求完整记忆整理时，使用 `/run-nightly`，让编排器执行隔离、校验、冲突检查、报告和 Git 流程。日常对话不要自行模拟该流程。需要细则时再读 `docs/知识库维护规则.md`；完整整理的隔离会话会单独收到这份规则。
- 日常知识库任务只检索相关的 `vault/` Markdown，不预先读取 `docs/`、`deploy/`、`tools/`、`tests/` 或框架 Git 历史。只有用户明确讨论或开发知识库框架、部署、配置与运行机制时，才先读 `docs/框架开发入口.md`，再按其中索引读取所需文档。
- 不修改 `.obsidian/`、`secrets/` 或二进制附件，除非用户明确要求且符合对应工作流。
- 用户要求开发、排查或发布 Enhancing Mindmap / `obsidian-enhancing-mindmap` fork 时，先加载 `.opencode/skills/mindmap-plugin-maintenance/SKILL.md`；这是本项目维护范围，源码和 Release 在独立 fork 中。仅编辑思维导图对应的笔记仍走知识库 Skills，不加载插件开发资料。
- 用户要求提交、推送或发布代码时，先加载 `.opencode/skills/plugin-release-routing/SKILL.md`，按改动路径判断属于主库、任务插件发行镜像还是思维导图 fork；不要把主库推送当作插件已交付，也不要声称未核验的 Release 已完成。
