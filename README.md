# OBSB 2.0 · Obsidian 知识库与 AI 管家

笔记以普通 Markdown 保存在 Obsidian 仓库。AI 管家负责连接 NAS、安装独立插件、同步通用偏好和选择 Agent。任务管理和思维导图仍由各自的插件提供。

## 在新设备上开始

1. 请管理员在[NAS 网页后台](server/README.md#账号管理)为你创建独立账号，等同步开通后领取账号与密码。
2. 安装 Obsidian 1.11.4 或更高版本。用浏览器打开管理员提供的 HTTPS 地址加 `/install`，下载并解压空白库。在 Obsidian 打开包含 `.obsidian` 的文件夹，确认来源可信后启用插件。
3. 打开「AI 管家 → 账号与设备」，核对预填的服务器地址，登录自己的账号。管家从 NAS 安装 LiveSync、任务管理、思维导图和桌面 Core。首次同步完成前请保持库为空。

普通设备无需访问 GitHub。管家在已登录启动、登录成功和运行期间每小时检查 NAS 推荐版本，发现更新立即安装。桌面可在服务器和本机 CLI 间切换，手机只用服务器。本地 Agent 以当前用户权限运行，需自行安装 Node.js、对应 CLI 并完成订阅登录。完整记忆整理和历史恢复在服务器上执行。

## 2.0 架构

| 使用场景 | 数据与程序由谁管理 |
| --- | --- |
| 日常笔记 | Obsidian 直接打开 Markdown 库。LiveSync 同步笔记与附件，关闭 Customisation Sync 和 Hidden File Sync。管家单独同步个人 Skills 和四项通用偏好 |
| 本机对话 | 桌面 Core 调用本机 Codex、CodeBuddy 或 Antigravity，直接处理本机笔记。对话历史留在当前设备的当前库 |
| 服务器对话 | NAS 按账号隔离数据与会话，使用管理员维护的 CLI 订阅。同一账号的电脑和手机可继续服务器对话 |
| 程序更新 | 各项目发布到 GitHub，NAS 缓存校验过的发行包，管家按推荐清单安装。开发者工作副本通过 Git 单独维护，库内插件照常自动更新 |

详见[架构与目录](docs/OBSB新阶段总方案.md)和[交付清单](docs/GitHub发布与迁移.md#交付清单)。

## 操作说明

- [新设备、首次同步和已有笔记](docs/Obsidian初始化配置.md) · [管家使用、服务器命令和开发者模式](plugins/obsb-chat/README.md)
- [NAS 独立部署和回退](deploy/nas-preview/README.md) · [账号管理与服务端权限](server/README.md#账号管理)
- [框架开发入口](docs/框架开发入口.md) · [公共库和发行流程](docs/GitHub发布与迁移.md) · [实施与验证进度](docs/OBSB新阶段实施计划.md)

## 数据范围

公共仓库仅管理框架、工具和公共 Skills。用户笔记、附件、设备配置、凭据及运行数据应留在各自的私有目录。文档中的历史部署地址不提供公共服务。项目整体许可证尚未选定，第三方组件遵循各自许可证。
