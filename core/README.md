# OBSB Core 桌面原型

桌面与 NAS 共用的 CLI 调用模块，已接入管家及 NAS 独立预览服务。当前验证环境为 Windows、Node.js 25.8.0。普通设备使用 NAS 下发的独立包，无需安装 npm 依赖。源码开发、运行测试或构建前，在工程根目录执行 `npm --prefix plugins/obsb-chat ci`。构建会将 YAML 解析器一同打入 CLI。

公共规则涵盖检索、导图阅读、笔记编辑、Obsidian Markdown、读书笔记、标签和递归摘要。将终端工作目录设为测试库后，执行 `node <Core绝对路径>/cli.mjs tags` 查询 Raw 标签频次，执行 `node <Core绝对路径>/cli.mjs validate "Raw/示例.md"` 检查单篇笔记。两个命令均只读。完整整理、结构操作及历史恢复见[管家服务器命令](../plugins/obsb-chat/README.md#服务器命令)。

管家及服务器在本地调用时提供绑定的用户、个人 Skills 路径与文件摘要清单。公共规则附入首轮上下文，个人 Skills 按需读取。个人 Skill 增删或内容改变会改变会话键，下一轮交接近期对话并加载新规则。服务器只接受登录身份派生的清单，客户端无法通过对话接口指定服务器目录。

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

`probe` 只检测版本并展示宿主配置的模型。未列出的工具也可使用其默认模型。切换外部登录或 CLI 默认模型后请新建对话。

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
