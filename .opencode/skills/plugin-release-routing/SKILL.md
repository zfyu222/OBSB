---
name: plugin-release-routing
description: 提交、推送或发布本工程代码前，判断改动属于哪个仓库：OBSB 主库、obsb-tasks 发行镜像还是 obsidian-enhancing-mindmap fork；包含任务插件版本号同步、导出镜像、打 tag 与核验 Release 附件的顺序。只负责路由和校验，不替代各插件 README 的测试边界。
---

# 代码提交与发行路由

本工程对应三个 GitHub 仓库。改动落在哪条路径，就决定提交到哪个库；主库提交成功不代表用户在 Obsidian 里能拿到新版。

## 仓库职责

| 改动 | 源码和发布位置 | NAS 与客户端 |
| --- | --- | --- |
| AI 管家、桌面 Core、公共 Skills | `zfyu222/OBSB`，用管家版本 tag 发布三个插件文件和 `obsb-core.json` | 刷新 NAS，核对管家、普通桌面 Core 及开发者实际加载的工作副本 |
| 任务管理 | 主库 `plugins/obsb-tasks/` 开发，白名单导出到 `zfyu222/obsb-tasks`，在镜像打 tag | 核验三个插件附件、NAS 清单和实际运行版本 |
| 思维导图 | `zfyu222/obsidian-enhancing-mindmap` 独立 fork，按[维护技能](../mindmap-plugin-maintenance/SKILL.md)发布 | 核验 fork 的三个附件、NAS 清单和实际运行版本 |
| 服务、任务 Core、部署和工具 | `zfyu222/OBSB`，按改动检查 `server/`、`core/`、`deploy/`、`tools/` 和公共规则 | 独立核对 NAS 实际运行的服务、任务 Core 及功能。刷新客户端推荐清单不会替换服务代码 |
| 纯文档 | 在所属仓库维护，核对内容、链接和入口 | 无运行改动时无需为文档单独升级插件版本 |

## 交付范围

按根 `AGENTS.md` 的持续授权，三款插件的功能或修复完成并通过检查后，直接执行以下完整交付流程，包括 NAS 分发与客户端验收，无需另等发布指令。用户说“提交”“部署”或“发布”时也按此执行。用户限缩范围时按最新指令执行。仅讨论或编辑文档不隐含对外发布请求。

1. 先看 `git status --short`、分支、远端和待提交差异，只暂存本次改动，含已有修改的文件按块检查。笔记、个人 Skills、运行数据、设备配置和凭据均不得进入公共仓库。
2. 按实际依赖确定受影响的仓库、包和运行环境。测试后提交、推送并核对远端提交。共享 Core 或规则有变化时，同时检查桌面发行包、NAS 任务运行时和开发者源码。
3. 按组件发布并检查 tag、工作流、Release 附件及 SHA-256。按[部署说明](../../../deploy/nas-preview/README.md)更新受影响的 NAS 服务和任务 Core，检查健康状态、运行版本与真实功能。
4. 在部署目录执行 `sh preview.sh refresh` 和 `sh preview.sh releases`。核对推荐清单、下载内容及上一版回退包。更新可管理的客户端，确认实际加载版本，并用隔离测试库验证相关功能。开发者模式另核验实际源码目录、分支、提交和改动，不覆盖未提交文件。
5. 分别报告各层核验结果。未能接触的手机、未完成的发布或未验证的运行环境明确列出。详见[交付清单](../../../docs/GitHub发布与迁移.md#交付清单)。

## 文档核对

变更架构、安装、更新、会话或同步行为时，同时核对根 README、框架开发入口、当前需求、架构说明、初始化指南、组件 README 和相关维护技能。旧版验收记录注明适用版本，现行入口只列可执行的当前步骤。对照实际代码、构建工作流和 manifest 验证说明，检查相对链接及章节锚点。

## 任务插件发行顺序

1. 同步版本信息：`package.json`、`package-lock.json`、`manifest.json`、`versions.json`（新版本号对应 `minAppVersion`）、`release-notes.md`，以及插件 `README.md` 的版本标题与说明；版本号必须一致，否则构建前置检查失败。
2. 在 `plugins/obsb-tasks` 运行 `npm run check`、`npm test`、`npm run build`、`npm run test:bundle`；只报告实际跑过的检查。
3. 提交并推送主库。
4. `node scripts/export-release.mjs <镜像目录绝对路径>`；镜像目录是主工程忽略的 `runtime/obsb-tasks-release/`，不要手改镜像，改动会在下次导出被覆盖。
5. 镜像内提交、推送 `main`，再推送与 manifest 相同的 tag（不加 `v`）。
6. 等镜像仓库工作流完成，核对 Release 版本与 `main.js`、`manifest.json`、`styles.css` 三个附件，SHA-256 与本地 `dist/obsb-tasks/` 一致；附件缺失或哈希不符时如实报告，不宣称已发布。

## AI 管家发行

主库 tag 触发 `plugin-release.yml`，构建 `plugins/obsb-chat` 并上传 `main.js`、`manifest.json`、`styles.css` 和 `obsb-core.json`。tag 与根 `manifest.json` 版本一致；不要把任务插件的版本号打在主库 tag 上。

## 常见错误

- 只推送主库就宣告任务插件已交付。还需要发行镜像、Release、NAS 和客户端核验。
- 把任务插件 tag 打在主库，或把主库 tag 当成任务插件版本。
- 漏改四处版本号中的任意一处，导致构建或发布失败。
- 把 NAS 分发的 Core 版本当成服务器任务实际加载的版本。
- 在 `runtime/` 镜像里直接改源码，主工程忽略该目录，改动会丢失。

## 细节文档

- 任务插件测试与发布维护：`plugins/obsb-tasks/README.md` 的「Git 与 NAS 发布维护」。
- 发行历史与 CI 记录：`docs/GitHub发布与迁移.md`。
- 思维导图 fork：`docs/思维导图插件维护.md`。
