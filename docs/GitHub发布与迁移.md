# GitHub 发布与 NAS 分发

## 日常 Git

公共框架仓库为 `zfyu222/OBSB`，默认分支为 `main`。Windows 开发者用自己的 GitHub 身份操作工作副本。NAS 负责检查和缓存固定仓库的发行包。普通设备只向 NAS 请求程序文件。请勿将个人数据、设备凭据、私钥或登录缓存提交到公共仓库。

## 交付清单

本项目中，“提交”“部署”或“发布”默认覆盖本次改动影响的全部环节。AI 管家、任务管理、思维导图插件的功能或修复完成且检查通过后，直接执行下表中的交付和验收，无需另等发布指令。只处理相关文件和组件。用户明确限定范围时按指定范围执行。详见[发行路由](../.opencode/skills/plugin-release-routing/SKILL.md)。

| 核验位置 | 需要确认的结果 |
| --- | --- |
| GitHub | 各仓库远端提交与本次提交一致。涉及发行时核对 tag 所指提交、构建、附件、版本及 SHA-256 |
| NAS 分发 | `sh preview.sh refresh` 成功后用 `sh preview.sh releases` 检查推荐清单，核对实际下载和备用包 |
| NAS 运行环境 | 按[部署说明](../deploy/nas-preview/README.md)更新受影响的管理服务和任务 Core，核验运行文件或镜像、`sh preview.sh health` 及相关功能。仅刷新发行缓存不会更新这两个运行环境 |
| 普通客户端 | 更新能管理的设备，核对管家设置中的实际版本，用测试库验证相应功能。桌面需另核对 Core |
| 开发者客户端 | Vault 中插件仍由管家安装。另核实开发者模式实际加载的公共库路径和提交，保留本地修改，更新实际工作副本并复测。管家不会自动拉取 Git |

记录无法访问的设备、未执行的步骤和失败原因。普通设备通过 NAS 安装，详见[首次接入](Obsidian初始化配置.md)。

## 插件发布

管家源码在 `plugins/obsb-chat/`。根目录与插件目录的 `manifest.json`、`versions.json` 及 npm 版本需保持一致。推送源码不会自动发布。

1. 在管家目录按[构建说明](../plugins/obsb-chat/README.md#构建与安装)检查、测试和打包。
2. 发布时使用与 manifest 相同的版本 tag，不加 `v`。工作流 `.github/workflows/plugin-release.yml` 会上传 `main.js`、`manifest.json`、`styles.css` 和 `obsb-core.json`。核对 Release 附件和校验摘要。
3. NAS 每 6 小时检查一次。需要立即刷新时，在独立部署目录执行 `sh preview.sh refresh`，通过 `sh preview.sh releases` 核对最终清单。预览版、稳定版及故障回退规则见 [NAS 分发](../deploy/nas-preview/README.md#nas-安装包与更新)。
4. 客户端在已登录启动、登录成功和运行期间每小时向 NAS 检查，安装后核对实际加载版本。首次使用请参阅[初始化说明](Obsidian初始化配置.md)。

## 思维导图 fork 的独立发布

2026-10-12 纳入项目维护的 Enhancing Mindmap 使用 `zfyu222/obsidian-enhancing-mindmap` 独立 fork，沿用上游许可证。它不在 `plugins/obsb-chat/`，也不使用 OBSB 的根 manifest、tag 或本仓库的发布工作流。
具体操作见[维护 Skill](../.opencode/skills/mindmap-plugin-maintenance/SKILL.md)和[维护文档](思维导图插件维护.md)。

## 任务管理插件的独立发布

任务插件源码在 `plugins/obsb-tasks/`，发行镜像为 `zfyu222/obsb-tasks`。按[发行路由](../.opencode/skills/plugin-release-routing/SKILL.md)分别处理主库源码、发行镜像和对应版本 tag。独立工作流提供三个插件文件，NAS 读取通过校验的发行版。

## 历史发布记录

以下记录保留当时的版本、校验及验收信息。当前设备统一按本文开头的 NAS 流程安装和更新。

2026-12-29 [obsb-tasks 0.4.7 Release](https://github.com/zfyu222/obsb-tasks/releases/tag/0.4.7) 已发布。主库源码提交 `28abc63`，发行镜像提交 `045450e`（tag `0.4.7`）。[CI](https://github.com/zfyu222/obsb-tasks/actions/runs/52494536544) 27s 通过类型检查、99 项测试、构建与实际包检查，三附件下载 SHA-256 与本地构建及本机 Windows vault（`I:\OBSB`）完全一致（`main.js`: `8e0983acba79abf3bd2dcf4b67dcaf47c8b5a43599bb78a194de07608e05913a`、`manifest.json`: `1f8e83fe7a1f486b186951d6047fb7c60b28a0a836eb1ae5091146f6c95b8ba1`、`styles.css`: `a849b0ade091fb261586f295762a321ba08815e6a064943db19d300f0312f6ff`）。本次修复删除、新增、拖动或撤销节点后误弹「文件有变更；操作前请刷新」横幅的问题：`externalChange` 改为按精确文件内容 SHA-256 核对当前视图 revision 忽略自身写入回声，并按视图来源过滤归档/休眠目录事件，保留对真实外部变更的即时提示。NAS 分发待自动或手动刷新，Obsidian 重载及 Android／macOS 实机待验。

2026-12-29 [obsb-chat 0.3.0-beta.48 Release](https://github.com/zfyu222/OBSB/releases/tag/0.3.0-beta.48) 已发布。主库提交 `f2ebfd2`（tag `0.3.0-beta.48`）。[CI](https://github.com/zfyu222/OBSB/actions/runs/52493409882) 38s 通过类型检查、全套测试、构建与 Core 打包；服务端 10 个测试套件（62 通过 / 0 失败，含新增 `nightly-schedule.test.mjs`）全部通过。四个 Release 附件已下载核验（`main.js`: `73308647c795c7d11b7521312282996ce65e7c8296d0a4b0636647d499ffe336` 与本地逐字节一致；`manifest.json`: `3134d90916461eea7ffa02a662c9e0f579b63137fe09d4b88185efedefa08963`、`styles.css`: `8b232515febba55de561fd3970d66b0a890784a087c4eee38edb0816dcbfd04b`、`obsb-core.json`: `c2495af915f7a2d6bec69a30ea6dbdc28a349c1255494fabb4fe097ba2858162`，CRLF/LF 换行符差异属正常），Release 三件套已同步至本机 Windows vault（`I:\OBSB`，保留 `data.json` 与 `server.json`）。本次新增按账号开关的「定时完整记忆整理」功能：服务端新增 `nightly_schedules` 表、配置校验、`GET/POST /v1/nightly/schedule` 与管理员 `action: nightly` 接口、HTTPS 转发路由白名单及每 30 秒检查的并发安全定时调度器（复用现有 `runNightly` 隔离整理与冲突检测，默认关闭）；AI 管家设置页与 NAS `/admin` 后台均新增开关与计划/日志状态展示。注意：服务端定时整理引擎及 HTTPS 转发路由需待管理员部署新版 NAS 管理镜像与转发脚本后正式生效；NAS 分发待自动或手动刷新，Obsidian 重载及 Android／macOS 实机待验。

2026-12-29 [obsb-tasks 0.4.6 Release](https://github.com/zfyu222/obsb-tasks/releases/tag/0.4.6) 已发布。主库源码提交 `c77cd23`，发行镜像提交 `2a83511`（tag `0.4.6`）。[CI](https://github.com/zfyu222/obsb-tasks/actions/runs/52490715413) 26s 通过类型检查、98 项测试、构建与实际包检查，三附件下载 SHA-256 与本地构建及本机 Windows vault（`I:\OBSB`）完全一致（`main.js`: `e1fe7791ada0964fa041c34a333fe8ea926dcbb81539e5da341962ab0040ce47`、`manifest.json`: `7f897e527db5d30085b2d024e7d6cf0a9ba0709067eeeadc1929906363d0d921`、`styles.css`: `a849b0ade091fb261586f295762a321ba08815e6a064943db19d300f0312f6ff`）。本次新增局部归档功能：`archivePlan` 支持限定子树范围，导图/列表节点右键菜单及右侧属性栏增加「归档分支已完成」（有子节点的领域/任务）与「归档此任务」（单个已完成叶子任务），复用崩溃安全归档事务并在归档批次保留完整上下文路径，不改动其他分支与领域，归档后自动清理失效选中和聚焦态。NAS 分发待自动刷新或管理员刷新，Obsidian 重载及 Android／macOS 实机待验。

2026-12-29 [obsb-tasks 0.4.5 Release](https://github.com/zfyu222/obsb-tasks/releases/tag/0.4.5) 已发布。主库源码提交 `50ba765`，发行镜像提交 `5351ee9`（tag `0.4.5`）。[CI](https://github.com/zfyu222/obsb-tasks/actions/runs/52489266579) 27s 通过类型检查、96 项测试、构建与实际包检查，三附件下载 SHA-256 与本地构建及本机 Windows vault（`I:\OBSB`）完全一致（`main.js`: `fc991a66613f05c484aed9182d81cb89821703986967c8b5e5be57abae74e421`、`manifest.json`: `2f29278561cd4faa9851d35f3cf831d161627c0ca14cf3757ed1794409fa5696`、`styles.css`: `a849b0ade091fb261586f295762a321ba08815e6a064943db19d300f0312f6ff`）。本次调整节点右键「转为领域」/「转为任务」仅作用于当前右键点击的单个节点（不再触发整组转换），保留 Ctrl+Z 撤销与非法层级即时通知。NAS 分发待自动刷新或管理员刷新，Obsidian 重载及 Android／macOS 实机待验。

2026-12-29 [obsb-tasks 0.4.4 Release](https://github.com/zfyu222/obsb-tasks/releases/tag/0.4.4) 已发布。主库源码提交 `7ac0620`，发行镜像提交 `91396fd`（tag `0.4.4`）。[CI](https://github.com/zfyu222/obsb-tasks/actions/runs/52488533139) 28s 通过类型检查、96 项测试、构建与实际包检查，三附件下载 SHA-256 与本地构建及本机 Windows vault（`I:\OBSB`）完全一致（`main.js`: `7965b08a54669a24281c5c54897baac34fbd1f138344ed8540ce4d3f4f7301d9`、`manifest.json`: `b09c65116f3567ad664d9e075b032bebf2628689b6a9186adc14b6a025669aee`、`styles.css`: `a849b0ade091fb261586f295762a321ba08815e6a064943db19d300f0312f6ff`）。本次为导图与列表节点右键菜单新增「转为领域」/「转为任务」快捷项：按所选节点类型动态显示入口（混合多选同时显示两者），支持整组原子转换、Ctrl+Z 一次撤销，以及违反层级约束时的即时 Notice 与属性栏顶部告警（归档/休眠只读视图不显示）。NAS 分发清单待 6 小时自动刷新或管理员手动刷新，Obsidian 重载及 Android／macOS 实机待验。

2026-12-29 [obsb-tasks 0.4.3 Release](https://github.com/zfyu222/obsb-tasks/releases/tag/0.4.3) 已发布。主库源码提交 `ff51aa7`，发行镜像提交 `2b9465f`（tag `0.4.3`）。[CI](https://github.com/zfyu222/obsb-tasks/actions/runs/52479369665) 46s 通过类型检查、95 项测试、构建与实际包检查，三附件下载 SHA-256 与本地构建及本机 Windows vault（`I:\OBSB`）完全一致（`main.js`: `423537659622204a5d1a871020ec2f08faf89279db9f643bcd207fa24badec55`、`manifest.json`: `2e3c260b4a3f03be1bef78f5b261f8f788458b71417e0554fc58a311886a4216`、`styles.css`: `a849b0ade091fb261586f295762a321ba08815e6a064943db19d300f0312f6ff`）。本次为节点类型、状态与父节点校验拒绝增加即时 Obsidian Notice 弹窗提示，将属性栏错误提示提升为面板顶部醒目告警横幅，并在「任务下不能挂领域」报错中明确指出阻挡转换的父节点或子节点名称及处理方式（先转换上级/子领域、Ctrl 多选一并转换或调整层级）。本机当前网络访问 NAS SSH（47823）连接被重置，NAS `/volume2/OBSB-pilot-3a551f90d88f` 分发清单待管理员刷新或等待 6 小时自动刷新，Obsidian 重载及 Android／macOS 实机待验。

2026-12-29 [obsb-chat 0.3.0-beta.47 Release](https://github.com/zfyu222/OBSB/releases/tag/0.3.0-beta.47) 已发布。主库提交 `0c46b67`（tag `0.3.0-beta.47`）。[CI](https://github.com/zfyu222/OBSB/actions/runs/52469020697) 37s 通过类型检查、全套测试（105 通过 / 4 跳过）、构建与 Core 打包；下载四个附件校验 SHA-256 与同工作目录本地构建一致（`main.js`: `f00928b299e85ae5640fcfdd1f5742059de0f1f1e16ee4512e84cc41d04545e0`、`manifest.json`: `452a13571653967da7dec4b64b5497c228d10507ccdd03c676bf2e68f3c906c0`、`styles.css`: `8b232515febba55de561fd3970d66b0a890784a087c4eee38edb0816dcbfd04b`、`obsb-core.json`: `0837cc562ed1ab09cf580cfb069f636827c09f4d14eca928bd4068b4dc807f8e`），三件套已同步至本机 macOS vault（保留 `data.json` 与 `server.json`）。本次在 `buildReminderInstruction` 中明确禁止创建或更新提醒时往笔记正文插入静态“自动化提醒”callout 或倒计时文案，统一由「自动化提醒」面板维护并通过 `notePath` 关联笔记。本次未改动服务端与 Core；NAS `/volume2/OBSB-pilot-3a551f90d88f` 因当前 SSH 账号无访问权限（`Permission denied`）待管理员刷新或等待 6 小时自动刷新，Obsidian 重载及 Windows／Android 实机待验。

2026-12-29 [obsb-tasks 0.4.2 Release](https://github.com/zfyu222/obsb-tasks/releases/tag/0.4.2) 已发布。主库源码提交 `23011f1`，发行镜像提交 `bbd2466`（tag `0.4.2`）。[CI](https://github.com/zfyu222/obsb-tasks/actions/runs/52467764315) 27s 通过类型检查、95 项测试、构建与实际包检查，三附件下载 SHA-256 与本地构建及本机 macOS vault 完全一致（`main.js`: `de03568b5816462bfb719f57d543c266a544be38ec9d23ec8845ef6d6e74031c`、`manifest.json`: `6d31da01c439e58e7fbc814f2e2a7e1e0d039f6f4ed8216e1bede986dd7adfd0`、`styles.css`: `adaf4626a4b2d4a574855773e14a0bceee1832266cb8bac43a4713cea5b38bf4`）。本次将「切换列表」升级为虚拟化层级树视图（领域/子领域/任务/子任务缩进、树形连接线、分支色标、与导图共享折叠状态、领域与父任务进度计数、筛选栏收起/展开全部层级、行内完成勾选，排序模式下平铺并保留完整上级路径），导图视图补充 `data-level` 区分一级/二级领域底色与字重，并修复列表编辑残留 `revealNext` 导致切回导图意外展开已收起分支的问题；已在 Orca 内嵌浏览器核验浅色/深色导图、层级列表、折叠态及按截止日期平铺态。NAS `/volume2/OBSB-pilot-3a551f90d88f` 待管理员刷新，Obsidian 重载及 Windows／Android 实机待验。

2026-12-29 [obsb-chat 0.3.0-beta.46 Release](https://github.com/zfyu222/OBSB/releases/tag/0.3.0-beta.46) 已发布。主库提交 `eb5837b`（tag `0.3.0-beta.46`）。[CI](https://github.com/zfyu222/OBSB/actions/runs/52456262880) 30s 通过类型检查、全套测试、构建与 Core 打包；下载四个附件校验 SHA-256 与同工作目录本地构建一致（`main.js`: `95078391ada844f33b6ee7ead5da4db9d122455d47678b2e345ebad5bf468b67`、`manifest.json`: `3557ce34f0b1a9e9557f46c2b6c2ed6a3eafb16094ecab76adc4c7b27032e71a`、`styles.css`: `8b232515febba55de561fd3970d66b0a890784a087c4eee38edb0816dcbfd04b`、`obsb-core.json`: `6580475510dc206f4a9ec8b1a2b7d15bd650518de3609495222ec73f62ae588a`），三件套已同步至本机 macOS vault。本次为所有用户自动预置每日 09:00 / 21:00 任务待办提醒（服务端 `openStore`/`add`/`listReminders` 与客户端首次刷新双端幂等初始化，用户修改/暂停/删除后不强行重建），实时解析 `Raw/任务管理/当前任务.md`（兼容 format 2 与旧 format 1）并在无未完成待办时静默跳过。客户端升级 `beta.46` 后即可自动生效；NAS `/volume2/OBSB-pilot-3a551f90d88f` 分发清单与服务端镜像待管理员刷新/更新，Obsidian 客户端重载及 Windows／Android 实机待验。

2026-12-29 [obsb-tasks 0.4.1 Release](https://github.com/zfyu222/obsb-tasks/releases/tag/0.4.1) 已发布。主库源码提交 `eb5837b`，发行镜像提交 `1aad006`（tag `0.4.1`）。[CI](https://github.com/zfyu222/obsb-tasks/actions/runs/52455816168) 通过类型检查、94 项测试、构建与实际包检查，三附件下载 SHA-256 与本地构建及本机 macOS vault 完全一致（`main.js`: `b1842da498507d14fda78ff6920bdb1081a6b2417dae92093b231a8778484815`、`manifest.json`: `27b34dbed57e3742b74530ad8edd730587bdba95967afc8e111e32a39db31f8c`、`styles.css`: `64a859f64721de3178a227ee93a46d1920876fe91e39e2e51bb28398092a2547`）。本次隐藏任务管理视图内重复的 `.livesync-status` 浮层，修复遮挡右上角「属性」按钮的问题（全局状态栏仍保留同步状态）。NAS 待管理员刷新，Obsidian 重载及 Windows／Android 实机待验。

2026-12-29 [0.4.0 Release](https://github.com/zfyu222/obsb-tasks/releases/tag/0.4.0) 已发布。主库源码提交 `40ee601` / `25760d7`，发行镜像提交 `9bc1f52`（tag `0.4.0`）。[CI](https://github.com/zfyu222/obsb-tasks/actions/runs/52454512663) 通过类型检查、94 项测试、构建和实际包检查，Release 三个附件下载后 SHA-256 与本地构建及本机 macOS vault 完全一致（`main.js`: `b1842da498507d14fda78ff6920bdb1081a6b2417dae92093b231a8778484815`、`manifest.json`: `63f627f4c415b5a8ff993d6cf9a4e2c2b32332d4029cb103cbde0d91d070ca55`、`styles.css`: `c90550afca859d1dffe7714d17ef43a5def55cd23df4579f34f2a1320702299c`）。本次参考 Enhancing Mindmap 现代风格重构 UI 与布局（单行主工具栏+分段切换、按需筛选条、`Ctrl/Cmd+F`、点阵画布、右下角毛玻璃胶囊+缩放预设/快捷键浮层、聚焦面包屑、可折叠卡片式右侧属性抽屉+边缘把手、双行卡片列表、全套圆角毛玻璃下拉/右键菜单与弹窗及节点宽度测算修正），并在 Orca 内嵌浏览器核验浅色/深色/列表/密集导图及下拉弹出态。数据格式不变，无需迁移。NAS `/volume2/OBSB-pilot-3a551f90d88f` 因无免密 `sudo` 待管理员执行刷新（或等待 6 小时自动刷新），Obsidian 客户端重载及 Windows／Android 实机待验。

2026-12-02 [0.3.13 Release](https://github.com/zfyu222/obsb-tasks/releases/tag/0.3.13) 已发布。主库源码提交 `0f45d5c`，发行镜像提交 `1085b90`。[CI](https://github.com/zfyu222/obsb-tasks/actions/runs/46800261867) 通过 87 项测试、类型检查、构建和实际包检查，三个安装附件下载 SHA-256 与本地一致。任务导图扩大横向展开、收紧同组任务、增加子树间距，连线和小圆点对齐行中部，领域采用灰色层级字重，完成按钮显示小复选框。布局核心任务适配修改已保留 MIT 来源说明。实际包浏览器验证混合状态密集示例、点击完成和折叠并截图，Obsidian／Android 实机待验收。更新插件后重新加载并重开面板生效。

2026-11-23 [0.3.12 Release](https://github.com/zfyu222/obsb-tasks/releases/tag/0.3.12) 已发布，主库源码提交 `04bd6f4`，发行镜像提交 `9c8c8e9`。[CI](https://github.com/zfyu222/obsb-tasks/actions/runs/45103604078) 通过 86 项测试、类型检查、构建和实际包检查；下载三个安装附件 SHA-256 与本地构建一致。按用户反馈撤回 0.3.11 的节点展示文字拖黑复制和文字选区快捷键拦截，恢复名称按钮、名称拖动和双击改名；改名输入框保留原生文字选择与编辑。保留画布框选、多选和“上周／本周／今天”日期快捷筛选。新增回归覆盖名称拖动及双击、编辑器选区和原生编辑按键，实际包也验证双击进入编辑及文字选区；未在 Obsidian／Android 实机验收。更新插件后重新加载插件并重开任务面板，无需迁移；未安装正式客户端或修改 vault。

2026-11-23 [0.3.11 Release](https://github.com/zfyu222/obsb-tasks/releases/tag/0.3.11) 已发布，功能源码提交 `811ef8a`，版本提交 `23cf3e0`，发行镜像提交 `219109e`。[CI](https://github.com/zfyu222/obsb-tasks/actions/runs/45103061975) 通过 86 项测试、类型检查、构建及实际包检查；下载 `main.js`、`manifest.json`、`styles.css` 的 SHA-256 均与本地构建一致。完成日期筛选用于当前／归档／休眠，新增“上周、本周、今天”，周按本地周一至周日的自然周计算；节点文字可拖选并复制，双击文字选词，节点边缘保留拖动和双击改名。实际包浏览器夹具已用鼠标拖选并核验 Ctrl+C 剪贴板，另通过纽约时区边界测试；Obsidian／Android 实机体验待验收。更新插件后重新加载插件并重开任务面板，无需迁移；未安装正式客户端或修改 vault。

2026-11-03 [0.3.10 Release](https://github.com/zfyu222/obsb-tasks/releases/tag/0.3.10) 已发布，主工程源码提交 `0d10038`，发行镜像提交 `f2ab7ca`。[CI](https://github.com/zfyu222/obsb-tasks/actions/runs/41605666650) 通过 81 项测试、类型检查、构建和实际包检查；三附件下载 SHA-256 与本地构建一致。导图任务节点按截止日期显示紧急程度边框，7 天内从浅红渐变到深红，今天到期和逾期最深，已完成、已取消、无截止日期及领域不显示，选中轮廓优先。新增自动测试覆盖渐变、逾期和完成清除；深色主题与实际客户端外观未在浏览器或实机核对。更新插件并重新加载即可，数据格式未改，正式 vault 未修改。

2026-10-30 [0.3.9 Release](https://github.com/zfyu222/obsb-tasks/releases/tag/0.3.9) 已发布，任务插件源码提交 `446020c9c7582f24b28179562c6342d11159185c`。[CI](https://github.com/zfyu222/obsb-tasks/actions/runs/41017431048) 通过 80 项测试、类型检查、构建和实际包检查；三附件下载 SHA-256 与本地一致。修复非法类型草稿反复拦截导航，并支持多选父子整组类型转换／撤销，失败全部不变；父节点及完成状态下拉增加事前校验。浏览器验证非法类型拒绝后的导航及多选，后续浏览器连接中断，整组转换／撤销由自动测试覆盖。更新插件并重新加载后重开旧面板，无需迁移，正式客户端未安装。

2026-10-29 [0.3.8 Release](https://github.com/zfyu222/obsb-tasks/releases/tag/0.3.8) 已发布，任务插件源码提交 `4f84393a24cfaefd727a9ae8bb436dc6f6c22bf1`。[CI](https://github.com/zfyu222/obsb-tasks/actions/runs/40844029712) 通过 75 项测试、类型检查、构建和实际包检查；三附件下载 SHA-256 与本地一致。移除节点底边及导图核心文字基线，保留父子曲线、任务颜色和完成删除线；浏览器实际包外观已核对，更新插件后重新加载即可，无需迁移，未安装正式客户端。

2026-10-29 [0.3.7 Release](https://github.com/zfyu222/obsb-tasks/releases/tag/0.3.7) 已发布，任务插件发行源码提交 `0320bad1227a1558773ac3a3ad1f784ba9ca87d8`。[CI](https://github.com/zfyu222/obsb-tasks/actions/runs/40836802057) 通过 75 项测试、类型检查、构建和实际包检查，三个附件下载 SHA-256 与本地一致。原位编辑按草稿实时伸缩节点宽度，连线及后代同步布局，保留编辑框、光标和组合输入；不额外写文件，退出恢复紧凑展示。浏览器实际包验证伸缩、焦点和 Enter 保存，更新插件后重新加载，无需迁移，未安装正式客户端。

2026-10-08 用户授权公开迁移至 `zfyu222/OBSB`，保持外层框架和插件在同一仓库；不上传内层 vault、运行数据或秘密。迁移保留框架 Git 历史，旧腾讯仓库不删除、不再双向同步。

迁移前扫描了全部历史对象，与本地当前已知密码/Token/Key 比对，并检查私钥和 GitHub Token 特征，未命中。此检查不等于证明所有历史信息均无敏感性；历史部署域名、内网地址、用户名和机器路径仍随框架文档公开。插件新安装不再预填个人 NAS 地址，已有设备设置保留。


首版 [0.1.0 Release](https://github.com/zfyu222/obsb-tasks/releases/tag/0.1.0) 已发布，源码提交 `f19094c49418453c34f0f44b5ebbff2bf08b3e4f`。[发布工作流](https://github.com/zfyu222/obsb-tasks/actions/runs/40315128968) 的 23 项测试、类型检查和构建通过；下载三个 Release 附件核对 SHA-256，均与本地构建一致。主工程当时存在 34 条既有未推送提交，本次保留其推送状态，仅在主工程保存当前任务提交，插件完整源码和 Release 已独立推送。

2026-10-27 [0.1.1 Release](https://github.com/zfyu222/obsb-tasks/releases/tag/0.1.1) 已发布：Tab／Enter 直接建节点、节点名称原位编辑、右侧属性和节点类型自动保存。发行源码提交 `2f24add457d917d621ec9611d34da00e34d40e6a`，[CI](https://github.com/zfyu222/obsb-tasks/actions/runs/40452350574) 的 33 项测试、类型检查、构建通过，下载三个附件与本地构建 SHA-256 比对一致。发行镜像为 `zfyu222/obsb-tasks`；未自动更新客户端。

2026-10-27 [0.2.0 Release](https://github.com/zfyu222/obsb-tasks/releases/tag/0.2.0) 已发布，发行源码提交 `83d76d1dbfaaa0c53dc822dd88ed07940f7fa951`。[CI](https://github.com/zfyu222/obsb-tasks/actions/runs/40493135681) 通过 45 项测试、类型检查、构建及新增实际 bundle 检查。提取 Enhancing Mindmap beta.41 内核，保留 MIT 声明；下载 main.js、manifest.json、styles.css 的 SHA-256 均与本地构建一致，实际发布包中已核对版权声明。生产包浏览器夹具中验证鼠标平移、节点拖入领域和撤销；原 fork 未修改，任务文件无需迁移，客户端实机仍待验收。

2026-10-27 [0.2.1 Release](https://github.com/zfyu222/obsb-tasks/releases/tag/0.2.1) 已发布，发行源码提交 `0bfc0cd6ea795cd59402725e1c943e27a465f921`。[CI](https://github.com/zfyu222/obsb-tasks/actions/runs/40494666198) 通过 46 项测试、类型检查、构建及实际 bundle 检查。完成时间由 ISO 文本改为本地日期时间选择器，新增上海／纽约时区往返保存和自动填写回归；三个附件下载 SHA-256 与本地构建一致。更新插件后重新加载插件，旧任务格式兼容，实机仍待验收。

2026-10-27 [0.3.0 Release](https://github.com/zfyu222/obsb-tasks/releases/tag/0.3.0) 已发布，发行源码提交 `7a523d38dbdb8c3651d3e0bfde384dd9d95d26cc`。[CI](https://github.com/zfyu222/obsb-tasks/actions/runs/40498418928) 通过 57 项测试、类型检查、构建及实际发布包检查。数据改为可读 Markdown 树，原节点 ID、属性与注释保留；新增精确原文备份和逐文件迁移命令，并以同级位置修正移动子树的撤销。实际包验证迁移命令先保存草稿、产生新格式及原文备份；三个附件下载 SHA-256 与本地构建一致。所有设备先更新再迁移；原生搜索需排除格式备份目录，框架 AI 检索规则已更新。未直接迁移正式 vault，Windows／Android 与同步待实机验收。

2026-10-28 [0.3.1 Release](https://github.com/zfyu222/obsb-tasks/releases/tag/0.3.1) 已发布，发行源码提交 `620cd87d8e8c3fe005b97761e8d3c3212f168d25`。[CI](https://github.com/zfyu222/obsb-tasks/actions/runs/40646258392) 通过 59 项测试、类型检查、构建及实际包检查。导图改为 24px 单行节点、较小间距和优先级颜色，完成任务灰色删除线；适配层对提取布局增加首轮布局前间距配置，独立 fork 未修改。三个附件下载 SHA-256 与本地一致；实际包浏览器夹具验证优先级即时变色和完成样式，截图保存在本机 artifacts。更新插件后重新加载，无需数据迁移；实机待验收。

2026-10-28 [0.3.2 Release](https://github.com/zfyu222/obsb-tasks/releases/tag/0.3.2) 已发布，发行源码提交 `8247ec0541f9b2c7048afd887d1ed3e6b33b9740`。[CI](https://github.com/zfyu222/obsb-tasks/actions/runs/40646772246) 通过 59 项测试、类型检查、构建及实际包检查。领域名称移除方框前缀，使用主题灰色常规文字，几何宽度去除图标预留；任务颜色和数据格式不变。三附件下载 SHA-256 与本地一致，浏览器夹具已核对样式，更新插件后重新加载即可，客户端未自动安装。

2026-10-28 [0.3.3 Release](https://github.com/zfyu222/obsb-tasks/releases/tag/0.3.3) 已发布，发行源码提交 `d18ae139d9312433faa688ed49cc6f0081af2ec7`。[CI](https://github.com/zfyu222/obsb-tasks/actions/runs/40647819376) 通过 60 项测试、类型检查、构建和实际包检查。折叠控件参考 Enhancing Mindmap 改为实心／空心圆点，保留 MIT 来源说明，原 fork 未修改。浏览器验证鼠标点击及 Enter 展开，任务数量不变；三附件 SHA-256 与本地一致。更新插件后重新加载，无需迁移，正式 vault 和客户端未改动。

2026-10-28 [0.3.4 Release](https://github.com/zfyu222/obsb-tasks/releases/tag/0.3.4) 已发布，发行源码提交 `a8e97d59bcfbc22f4791c77477935bc0b1e635f4`。[CI](https://github.com/zfyu222/obsb-tasks/actions/runs/40676021117) 通过 64 项测试、类型检查、构建和实际发布包检查。修复点击其他节点或空白后名称输入框残留，失焦保存后只刷新当前节点；覆盖草稿失败保护、IME、Tab 新建后继续编辑及旧输入事件隔离。浏览器实际包验证长名称改名后鼠标切换目标及点击空白退出；三附件 SHA-256 与本地一致。数据格式未改，不需迁移，正式客户端未自动安装。

2026-10-29 [0.3.5 Release](https://github.com/zfyu222/obsb-tasks/releases/tag/0.3.5) 已发布，发行源码提交 `98863a46ca8ed6c17ba536f6f78eb7f0c7494984`。[CI](https://github.com/zfyu222/obsb-tasks/actions/runs/40814444316) 通过 68 项测试、类型检查、构建及实际包检查。增加指针跟随影像、落点轮廓／插入线、目标说明、非法位置提示和取消清理，最多克隆 5 个预览节点；参考 fork 的拖放交互并更新 MIT 来源说明，原 fork 未改动。实际包浏览器真实鼠标拖入领域、一次撤销通过，拖动中视觉由 fixture 可见回放核对；三附件下载 SHA-256 与本地一致。更新插件后重新加载，无需数据迁移，正式客户端未安装。

2026-10-29 [0.3.6 Release](https://github.com/zfyu222/obsb-tasks/releases/tag/0.3.6) 已发布，发行源码提交 `ac889f073b59e2223ad54ff363a658d870cbb134`。[CI](https://github.com/zfyu222/obsb-tasks/actions/runs/40830241905) 通过 72 项测试、类型检查、构建和实际包检查。节点前 ○／✓ 独立按钮可直接完成／恢复待办，自动维护完成时间、属性栏同步、支持撤销／重做；覆盖父任务校验、归档只读、保存失败重试、原位改名同时完成。浏览器实际包鼠标及 Enter 验证通过，三附件下载 SHA-256 与本地一致。更新插件后重新加载，无需迁移，正式客户端未安装。
