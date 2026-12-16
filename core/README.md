# OBSB Core 桌面原型

普通对话统一调用 ACP v1 的初始化、新建、加载及提问接口。CodeBuddy 使用 `codebuddy --acp`，Antigravity 使用 `agy acp`，Codex 由 Core 内置适配层把 ACP 消息转换成 App Server 线程和轮次请求。无需安装独立 ACP 服务。继续使用 CLI 本机订阅登录。工具发现、登录检查、一次性命令行问答与离线专用测试保留各自入口。

桌面管家通过 Node IPC 请求流式正文，执行阶段只转交工具类别。加载会话时过滤历史回放，忽略其他会话和思考内容。仅累计 CLI 报告的实际用量。NAS 每个 CodeBuddy 进程同时只接一个任务，空闲后可用 session/new 或 session/load 切换会话。每轮重新检查规则和个人 Skills，重新绑定回调、超时和输出上限。桌面管家按库、用户、Agent、模型与运行配置复用 Node 工作进程和 CLI，优先使用上次处理当前会话的空闲进程。新对话独立创建会话，切回时用原生 ID 续接。每个进程同时只接一轮，并发时另开进程。最多保留 3 个空闲进程，空闲 60 秒后退出。停止、失败、账号变更或卸载会释放对应进程。更新 Core 时允许在途任务完成。命令行直接调用 turn 仍为单次执行。

桌面与 NAS 共用的 CLI 调用模块，已接入管家及 NAS 独立预览服务。当前验证环境为 Windows、Node.js 25.8.0。普通设备使用 NAS 下发的独立包，无需安装 npm 依赖。源码开发、运行测试或构建前，在工程根目录执行 `npm --prefix plugins/obsb-chat ci`。构建会将 YAML 解析器一同打入 CLI。

公共规则涵盖检索、导图阅读、笔记编辑、Obsidian Markdown、读书笔记、标签和递归摘要。将终端工作目录设为测试库后，执行 `node <Core绝对路径>/cli.mjs tags` 查询 Raw 标签频次，执行 `node <Core绝对路径>/cli.mjs validate "Raw/示例.md"` 检查单篇笔记。两个命令均只读。完整整理、结构操作及历史恢复见[管家服务器命令](../plugins/obsb-chat/README.md#服务器命令)。

普通对话通过原生指令提供基础规则和公共 Skill 索引。个人 Skill 的描述以普通数据在首轮提供，不提升为开发者指令。正常续聊只追加新问题。Agent 按需读取对应的 `<名称>/SKILL.md`。公共范围由 Core 的发行名单指定，个人范围由管家或服务器根据绑定身份和本轮快照生成。服务器不接受对话客户端指定的目录。两类规则的正文摘要值均参与会话键计算，规则变化时重建会话和 CLI 并交接近期对话。

目录名作为调用名。建议在 Markdown 顶部的 YAML 中写明 `name` 和单行 `description`，描述说明使用场景。索引也支持常见的折叠与多行块描述，合并空白后最多取 512 个 UTF-16 代码单元。旧文件缺少描述时保留名称。安装包的读书和导图示例仍附在对应正文中，个人同步仍只传 SKILL.md。

Core 在当前请求中收到压缩完成事件后，会在下次用户提问时补发一次个人描述。没有事件或单轮任务中途丢失描述时，原生指令要求按清单重读 YAML 文件头。CodeBuddy 桌面版通过进程环境变量 `OBSB_PERSONAL_SKILLS` 找回目录和可用名称，NAS 使用本轮隔离目录。个人目录、名称、描述和用户问题均不写入 CodeBuddy 启动参数。公共规则通过进程参数传入，不生成项目规则文件。NAS 控制进程继续禁用内置工具。

一次性问答和无原生能力的适配器使用每轮索引。Antigravity 未声明追加能力、原生会话参数被拒绝、CodeBuddy 指令过长或桌面自定义 Agent 在初始化前退出时也使用兼容方式。可在启动 Core 前设置 `OBSB_NATIVE_INSTRUCTIONS=0` 强制每轮索引。已提交的用户请求不会自动重放。

执行 `node core/tests/live-skills.mjs --packaged codex codebuddy antigravity` 用本机登录和临时构建的独立 Core 做真实模型验证。去掉 `--packaged` 可直接测试源码。临时目录中第一轮读取合成公共规则的随机编号，续接后读取个人规则的另一个编号。Codex 还会在两轮间主动压缩临时线程并检查完成事件。执行 `node core/tests/live-skills.mjs --controller codebuddy` 在本机验证真实 CodeBuddy 与 NAS 控制协议，模拟执行器只返回合成文件内容，不执行模型生成的命令。

## 原生指令实验（2026-12-16，Windows）

以下为独立探针的实测结果。每次用本机 CLI 登录和临时目录，按三个不同样张分别查询随机编号。只在原生配置中写入答案，用户消息不带编号或 Skill 索引。第二问前关闭 CLI，再启动新进程加载同一会话。第三问前请求压缩。命中说明模型能够拿到对应信息，不能据此断定厂商内部始终保留原始指令或免收输入费用。

| CLI | 入口 | 观察 |
| --- | --- | --- |
| Codex 0.177.4 | App Server 的 `developerInstructions` | 仅在建线程时传入，续接不传也能命中。收到原生压缩完成事件后第三问命中。续接时改值曾取到旧编号，压缩后才取到新版。 |
| CodeBuddy 2.191.1 | `--agent obsb --agents` 自定义主 Agent | 重启续接命中。用 ACP 的 `_meta["codebuddy.ai"].isCompactSession` 请求压缩并收到结构化摘要，第三问命中。改值续接曾取到旧版。单独使用 `--append-system-prompt` 或通用 `_meta.systemPrompt.append` 的 ACP 测试未命中。 |
| Antigravity 1.5.31 | ACP 的 `_meta.antigravity.systemPrompt.append` | 初始化能力声明支持 append。只在新建时传入，跨进程续接及 `/compact` 后均命中。另测续接时改值也命中新版。只看到用量更新，未收到独立压缩完成事件。临时项目的 `AGENTS.md` 同样可用。 |

复测会消耗对应 CLI 订阅额度，并可能留下原生测试会话。以下命令仅在显式运行时调用模型。

```powershell
node core/tests/live-instructions.mjs --meta --omit-on-load codex antigravity
node core/tests/live-instructions.mjs codebuddy
node core/tests/live-instructions.mjs --meta --revise antigravity
```

对照组可用 `--revise codex codebuddy` 检查规则更新，或单独用 `--append codebuddy` 测试追加参数。探针遇到旧值或未命中会返回非零。研发时应保留规则变化重建会话，避免把个人描述、用户问题或笔记提升为开发者指令。项目文件仅在隔离目录测试，不向用户库写入规则文件。NAS 控制进程与执行器分离，需要单独验证。

## 本机验证

在工程根目录运行以下命令。检测仅执行三个 CLI 的版本命令，测试使用本地模拟进程。两者均不需要真实模型回答。

```powershell
node core/cli.mjs probe
node --test core/tests/cli.test.mjs
node core/build.mjs
```

最后一条会输出新建的独立目录，默认位于 `artifacts/`。可传入尚不存在的目标路径。进入独立目录后使用 `node cli.mjs probe`。开发者修改公共规则时维护 `.opencode/skills/` 中的源文件，重新构建后再测试成品。

## Agent 与模型

每种 Agent 使用该端 CLI 的订阅登录和默认模型。本机先分别运行 `codex login`、`codebuddy` 或 `agy login` 完成需要的授权。Codex 调用前检查 ChatGPT 登录。Core 过滤常见模型密钥环境变量，不改写个人 CLI 配置。若自行配置过第三方模型服务或密钥，请先在对应 CLI 中切回订阅登录。可将环境变量 `OBSB_AGENT_MODELS` 设为受信任 JSON 文件的绝对路径，列出各工具下拉菜单中的模型。无需配置账号、登录目录或密钥。下面的示意 ID 需换成对应 CLI 支持的值。修改环境变量后重启宿主，修改文件后在管家点刷新。

```json
{
  "codex": ["example-a", "example-b"],
  "codebuddy": ["example-c"],
  "antigravity": []
}
```

没有手动配置时，桌面 `probe` 从 `codex debug models` 读取可见条目，从 CodeBuddy 的 `--help` 读取当前支持的模型 ID，从 `agy models` 读取首列。NAS 通过共享登录环境检测 CodeBuddy。查询失败时保留 CLI 默认模型。显式配置按工具覆盖自动列表，空数组表示仅使用默认模型。显示的模型不保证当前订阅有可用额度。切换外部登录或 CLI 默认模型后请新建对话。

## 终端与文件权限

**桌面版以当前系统用户权限运行命令，能访问 Vault 以外的文件。** 选择本地 Agent 即使用完全访问，无额外切换开关。每次启动独立传参，不写 CLI 全局设置。仅用于可信环境。问答、普通编辑和结构操作的区别由任务规则约束，不能替代系统隔离。取消执行不能回滚已经写出的文件。

| Agent | 本次调用 |
| --- | --- |
| Codex | `--ask-for-approval never` 和 `--sandbox danger-full-access`。保留钩子信任设置。 |
| CodeBuddy | `--dangerously-skip-permissions` 并移除内置工具只读列表。按当前版本帮助，部分高风险操作仍会要求确认。 |
| Antigravity | `--dangerously-skip-permissions`，取消计划模式和终端沙箱参数。支持通过终端检索正文，无需 Core 按文件名预筛。 |

`createCore({ models }).turn({ owner, agent, model, vaultPath, question, cursor, history })` 返回 `{ text, cursor, resumed, cached }`。宿主按用户、库和对话分别保存游标和近期可见问答。未提供缓存数据时 `cached` 为 `null`。桌面使用 `node cli.mjs turn <agent> <vaultPath>`，其余字段通过标准输入传入 JSON。单次提问可用 `ask`，也具备终端权限。

切换工具、模型或公共规则后不复用旧游标，至多传递最近六轮的 12000 个 UTF-16 码元。保留用户问题和可见回复，排除工具日志。CLI 可能在本地保存历史。NAS 必须先完成用户隔离，再由服务器解析用户、库和会话，禁止客户端指定原生游标、目录或历史。

## 真实 CLI 问答

可用以下命令自动创建并清理临时样例库。每次生成随机巡检编号，使用标题不含检索词的笔记验证全文检索、引用和原文未改，再用第一条消息里的标记验收追问，并检查第二轮按要求追加正文。使用真实模型，可能联网和产生费用，CLI 可能保留合成会话。带 `--plugin` 时通过实际插件构建产物和打包的 Core 进程调用指定的 CLI，仅模拟 Obsidian 宿主。

```powershell
node core/tests/live-smoke.mjs codex codebuddy
npm --prefix plugins/obsb-chat run build
node core/tests/live-smoke.mjs --plugin codex codebuddy antigravity
```

以下示例会使用当前 CLI 的登录和模型服务，可能联网和产生费用。示例假设临时库中有 `Raw/样例.md`，内容为“绿植每周三浇水”。

```powershell
$OutputEncoding = [System.Text.UTF8Encoding]::new($false)
'绿植哪天浇水？请附来源。' | node core/cli.mjs ask codex 'D:\OBSB测试库'
'绿植哪天浇水？请附来源。' | node core/cli.mjs ask codebuddy 'D:\OBSB测试库'
```

预期回答包含“周三”和指向样例笔记的 Obsidian 链接。应另用不存在的内容测试证据不足的处理。程序不自动安装 CLI、登录账号或创建 Git 仓库。

接口、边界和阶段验收见 [新阶段实施计划](../docs/OBSB新阶段实施计划.md)。
