# OBSB Server 多用户预览版

单个 Node.js 服务管理账号、设备和对话。联网模式下每轮使用两个临时 Linux 容器，分别处理模型请求和工具执行，结束后清理。当前只监听本机，适合在独立测试目录验收。配套管家开发版已接入该接口。新版独立测试环境与原有 LiveSync 数据分开。

## 首次同步来源

新账号的空白桌面或手机通过 GET `/v1/livesync` 加入已有同步。已有普通笔记的未绑定设备先生成随机来源 ID，通过 POST 同一路径发送 `{source}`，不传文件名和笔记内容。服务端检查账号目录和 CouchDB 均为空，允许 LiveSync 版本记录，拒绝墓碑及未知文档。SQLite 每个账号只接受一个初始来源，设备配置前复验。已有配置的设备按原绑定续接。首次导入不适用于已有 Git 历史的库。

开发机用 `OBSB_COUCH_TEST=1 node --test server/tests/binding.test.mjs` 验证并发首次绑定、重启、磁盘与数据库不一致。测试要求已缓存部署指定的 CouchDB 镜像，仅创建回环监听的临时实例。

## 个人 Skills

按授权设备解析本人 `users/<账号 ID>/skills/`。GET `/v1/skills` 只列出名称与内容 SHA-256。向该路径 POST `{ name }` 读取一篇，POST `{ name, base, content }` 做条件更新，新增时 base 为 null，删除时 content 为 null。拒绝目录链接、多重硬链接、越界文件名和无效文本。本人 Agent 占用期间或摘要不符返回 409。部署时管理进程、任务镜像、桌面 Core 和转发脚本均需更新。执行容器只在 `/skills` 看到所属账号的目录，模型控制容器通过清单获知名称，并通过执行容器按需读取。

## 通用偏好

登录设备通过 `GET /v1/preferences` 读取本人偏好。首次返回 `{ "revision": 0, "values": null }`。写入时向同一路径 POST 当前版本号和完整的[四项偏好](../docs/Obsidian初始化配置.md#22-livesync-与-obsb-的配置分工)。服务端从设备授权解析账号，通过 SQLite 条件写入递增版本。未知字段或非法值返回 400，撤权返回 401，过期版本返回 409，客户端重新读取并合并。更新已有预览环境时同时更新 HTTPS 转发脚本，管理服务启动时自动建表。

## 在群晖上试运行

可选用 [NAS 独立测试包](../deploy/nas-preview/README.md)。在开发机上运行 `node deploy/nas-preview/build.mjs` 生成可离线导入的 x86_64 镜像和脚本。NAS 只需要现有 Docker 环境。测试版自带独立数据卷、三种 CLI 和管理员命令，不读取现有知识库。管理容器需要 Docker 套接字，只在受信测试环境使用。以下是直接使用宿主机 Node.js 的另一种部署方式。

## 启动离线演示

需要支持 `node:sqlite` 的 Node.js 24 或 25、本机 Docker Linux Engine 和可用的 Docker CLI。宿主进程使用专用非 root 账号，能调用本机 Docker。Docker 守护进程权限很高，服务代码与镜像由管理员维护，不能向 Agent 提供 Docker socket。参考 [Docker 安全说明](https://docs.docker.com/engine/security/)。

从工程根目录或预览包解压目录执行。以下命令每次选用全新的空目录。初次构建会下载基础镜像，测试中的模拟 CLI 完全离线。

```powershell
$env:OBSB_ROOT = Join-Path ([IO.Path]::GetTempPath()) ("obsb-" + [guid]::NewGuid())
$env:OBSB_AGENT_IMAGE = "obsb-agent:fixture"
node server/image.mjs --fixture
node server/main.mjs add alice --developer
node server/main.mjs add bob
node server/main.mjs serve
```

Linux 下将前两行改为以下写法，后续命令相同。

```sh
export OBSB_ROOT="$(mktemp -d)"
export OBSB_AGENT_IMAGE=obsb-agent:fixture
```

- 拿到每条建号命令返回的用户 ID 和一次性显示的随机密码，妥善保存。密码可重复登录。设备每次登录得到独立令牌，有效期 30 天。控制库保存加盐 scrypt 密码派生值和令牌摘要。密码、令牌不要写入笔记或命令历史。
- 服务默认地址为 `http://127.0.0.1:4160`，端口可用 `OBSB_PORT` 修改。只运行一个服务实例。不要向公网或局域网直接暴露该端口。接入真实设备前需要 HTTPS 和访问控制。
- 在同一数据根目录执行 `node server/main.mjs developer bob on` 或 `off` 切换角色。新状态可从本人信息接口读取。目前只有角色标记，Git 开发者初始化和写权限核验待接入。
- 模拟 CLI 固定读取 `vaults/<用户ID>/Raw/示例.md`，请在测试库放入这篇笔记。发送“编辑”时它会给正文追加 ` edited` 并写入自己的 `skills/test.md`。发送“等待”用于测试中断。其他消息返回样例正文。测试账号、测试库与正式数据务必分开。

## 从 Obsidian 测试

在临时 Vault 中安装配套开发版插件，点击 AI 管家顶部的「账号与设备」。电脑同机测试可用 `http://127.0.0.1:4160`，输入建号时返回的账号与密码。手机和其他设备须通过可信 HTTPS 反向代理访问，转发请求时保留 Authorization 并允许长请求。应用服务请继续监听本机，勿直接暴露 Docker 或服务控制目录。服务端和插件请使用同一预览包，旧预览包缺少停止接口。

## 管家接口

统一使用 JSON。登录之外的请求携带 `Authorization: Bearer <token>`。POST 需要 `Content-Type: application/json`。登录只交给受信的客户端，当前没有外部 AI 授权。

| 方法和路径 | 请求与结果 |
| --- | --- |
| POST `/v1/login` | 发送 `{"name":"alice","password":"…","label":"电脑"}`，返回 token、device 和 expires（毫秒时间戳）。 |
| GET `/v1/me` | 返回本人 id、name、developer 和当前 device。 |
| GET `/v1/devices` | 仅列出本账号有效设备。 |
| DELETE `/v1/devices/<设备ID>` | 撤销本人的指定设备，清除该设备的服务端对话状态，终止运行中任务。已写入的内容不会回滚。 |
| GET `/v1/agents` | 当前镜像可启动的工具、版本及管理员配置的模型列表。ready 为 false 时管家禁止发送。就绪要求当前用户的 CLI 登录检查通过且配置了专用网络，不保证订阅额度、授权有效期或实际网络连通。 |
| POST `/v1/turn` | 首次发送 `{"agent":"codex","model":"","question":"问题"}`，返回 chatId、text、resumed 和 cached。新管家每轮另带唯一 UUID 字段 requestId，后续带上同一 chatId。model 留空沿用默认模型，cached 为 null 表示未知。 |
| POST `/v1/stop` | 发送 `{"requestId":"当前请求的 UUID"}`。只停止本设备对应的任务，接受时返回 202。原请求终止后返回 409，code 为 `stopped`。若停止请求先到，短暂记住该设备最后一个取消编号，避免迟到的发送启动任务。 |

不接受用户 ID、文件路径、原生游标、命令行参数或调用方提供的历史。请求体最多 128 KiB，问题最多 32000 个 UTF-16 码元。对话属于当前用户的当前设备。切换工具或模型用最近六轮可见问答节选交接。SQLite 保存游标和节选，撤权删除相应记录，原生 CLI 可能在个人运行目录另存历史。控制库包含明文问答节选，按个人数据保护。

同一个库同时只运行一个任务，冲突返回 409。客户端中止 HTTP 请求可停止执行。失败不推进历史，下次使用上一次成功的问答重建上下文。无效令牌返回 401，其他账号或设备的会话返回 404。所有账号共享可选模型范围，无按用户模型限制。

## 数据与权限

| 数据根目录下的路径 | 容器内位置 |
| --- | --- |
| `server/accounts.sqlite` | 不挂载，保存用户、设备和会话 |
| `vaults/<用户ID>/` | `/vault`，可读写，作为命令工作目录 |
| `users/<用户ID>/skills/` | `/skills`，可读写，自动加载和同步待开发 |
| `users/<用户ID>/runtime/agent/` | `/agent`，独立 HOME，持久化 CLI 会话 |
| `server/<CLI>/<用户ID>/` | 登录和控制容器的 `/controller`，保存个人 CLI 登录与原生会话。不要同步、提交或打包。离线测试使用独立的 `offline-<CLI>` 目录。 |
| 打包进镜像的 Core | `/opt/obsb/core`，只读 |

新账号按随机 ID 分配空目录并写入空库标记。第一次整理、历史命令或备份时创建独立 Git 仓库，以空提交为最初基准。已有库缺少成功基准时停止，不能用当前 HEAD 代替。可按[独立预览部署](../deploy/nas-preview/README.md#托管-livesync-测试库)启用 LiveSync 和设备撤权。禁止将正式数据目录用作测试根目录。容器根文件系统只读，任务进程使用非 root 用户，默认禁网。容器内 CLI 可以运行命令。工作目录或提示词无法替代隔离。挂载选项见 [Docker 运行参数](https://docs.docker.com/engine/containers/run/)。

### 手动整理和历史

管理镜像包含 Git、Python 3.11 和 PyYAML。每个账号的 Git 对象、基准和运行锁位于 `users/<ID>/runtime/nightly/`。日常执行容器只可见笔记目录中的 Git 指针。整理执行容器仅挂载 `users/<ID>/worktrees/nightly/`，不挂载正式笔记、个人 Skills、控制器凭据或 Git 对象。整理前和应用前检查 CouchDB 冲突，检测不到同步状态或发现未解决冲突时停止。发现任意冲突即暂停该用户整轮整理。仅比较已同步到服务端的版本，离线未上传的修改无法提前获知。

发送带 `requestId` 的 `/run-nightly` 后，接口返回 HTTP 202。由发起设备查询 `GET /v1/nightly`，完成后结果保留一小时，服务重启后查看库中整理日志。停止、撤权和同账号互斥沿用普通对话机制。无定时任务。结构操作和历史恢复由管理进程在独立工作树中调用原有工具，预览与应用核验请求、设备、对话、Git 版本、笔记内容及补丁。详见[命令表](../plugins/obsb-chat/README.md#服务器命令)。

管理员可用 `node server/main.mjs usage <账号>` 查看成功返回的 CLI 用量累计，按工具、模型和指标列出。模型留空表示采用该 CLI 的默认模型。input、output 和 cached 依 CLI 原始口径分别累计，可能互相包含，不能相加估算费用。未知指标不写零。

## 服务端 CLI 与订阅登录

直接构建时，任务镜像使用构建进程的非 root UID，在 Windows 或 root 下默认使用 1000。跨机部署时将 `OBSB_AGENT_UID` 设成运行服务的系统用户编号再执行 `node server/image.mjs`。NAS 打包脚本会自动传入该编号。容器内的用户记录用于 CodeBuddy 查询运行身份，不会修改宿主机账号。

服务器可用 `OBSB_AGENT_TOOLS` 指定工具，多个名称用逗号分隔。仅探测、展示并接受所选 CLI，未设置时支持全部工具，空值或未知名称会报错。当前 NAS 管理镜像设为 `codebuddy`，所有用户共用这一配置。桌面不读取这个开关。下文的多工具示例适用于直接在宿主机运行的通用服务。

| 构建命令 | 镜像 | 调用方式 |
| --- | --- | --- |
| `node server/image.mjs --fixture` | `obsb-agent:fixture` | 模拟 CLI，快速调试管家交互 |
| `node server/image.mjs --codex-test` | `obsb-agent:codex-test` | 真实 Linux Codex 0.177.4，离线模拟模型响应，终端实际读写临时笔记 |
| `node server/image.mjs` | `obsb-agent:preview` | Codex 0.177.4、CodeBuddy 2.191.1、Antigravity 1.5.30，使用各自的订阅登录 |

请先重建镜像。两个测试镜像只能离线运行，不能登录。管理员在 NAS 终端按用户配置 CLI。管家只需要登录 OBSB，客户端不接收模型凭据。每个账号在每种 CLI 下保留一份登录，不支持切换同一工具下的多个订阅。管理员统一安排有权使用的席位，个人账号只供本人使用，参见 [OpenAI 账号共享说明](https://help.openai.com/en/articles/10471989-openai-account-sharing-policy)。不要复制桌面登录文件。

### 在 NAS 上首次登录

以下命令用于独立的 Linux 测试环境。已有测试账号时沿用原 `OBSB_ROOT` 并跳过建号。管理员先限制到 NAS 管理端口、局域网和其他内部服务的流量，再开放必要的登录与模型服务出口。关闭容器间直连不会阻止访问宿主机和内网，见 [Docker bridge 选项](https://docs.docker.com/engine/network/drivers/bridge/)。

```sh
export OBSB_ROOT="$(mktemp -d)"
export OBSB_AGENT_IMAGE=obsb-agent:preview
export OBSB_AGENT_NETWORK=obsb-egress
node server/image.mjs
docker network create --driver bridge --opt com.docker.network.bridge.enable_icc=false obsb-egress
node server/main.mjs add alice
node server/main.mjs login alice codex
node server/main.mjs login alice codebuddy
node server/main.mjs login alice antigravity
node server/main.mjs status alice codex
node server/main.mjs serve
```

只需登录打算使用的工具。用同一个非 root 系统账号启动服务和执行登录命令。长期运行须把 `OBSB_ROOT` 设为服务账号独享的持久目录，不能放在临时目录或同步库。保管好建号时显示的 OBSB 密码。登录授权码仅在官方页面与受信终端之间使用。

| 工具 | 管理员需要完成的操作 | 登录检查 |
| --- | --- | --- |
| [Codex](https://developers.openai.com/codex/auth/) | 按 `codex login --device-auth` 的提示在浏览器用 ChatGPT 授权。账号或组织可能需要先开启设备码登录。 | `codex login status` 必须报告 ChatGPT 登录 |
| [CodeBuddy](https://www.codebuddy.ai/docs/cli/quickstart) | 在交互界面选择所属站点并按提示登录，必要时执行 `/login`，完成后用 `/exit` 退出。无浏览器的 NAS 仍需实测站点的回调流程。 | 通过 ACP 初始化并建立空会话，不提交模型问题，可能产生空会话记录 |
| [Antigravity](https://antigravity.google/docs/cli/headless/) | 按 `agy login --no-browser` 的提示选择 Google 账号订阅，使用浏览器完成授权。不要选云项目按量付费。 | `agy login --status` 的退出状态 |

登录结束后可用 `node server/main.mjs status alice <CLI>` 复查。服务器和管家不保存 API Key，不提供 API 计费回退。续期由原 CLI 处理。过期时重新登录并刷新管家，不用重启服务。检查仅确认本机登录状态，无法证明账号的套餐或剩余额度。未配置出站网络时所有真实工具均不可用。可选的 `OBSB_AGENT_MODELS` 指向模型列表 JSON 文件，如 `{"codex":["模型ID"]}`，未指定时沿用各 CLI 默认模型。

### 任务隔离与验收范围

1. 登录和状态检查使用无知识库挂载的临时容器。控制容器只挂载当前用户对应 CLI 的目录。工作进程的输入只包含任务、模型选项和当前会话。信任边界包含管理员、Docker 守护进程、任务镜像和 CLI。
2. 执行容器仅挂载本人笔记、个人 Skills 和运行目录。两个容器共享本轮网络和回环地址，文件与进程相互隔离，不发布端口。Codex 使用[原生实验性执行服务](https://github.com/openai/codex/blob/rust-v0.177.4/codex-rs/exec-server/README.md)。
3. [CodeBuddy](https://www.codebuddy.ai/docs/cli/cli-reference) 控制端禁用内置工具和外部 MCP。[Antigravity](https://antigravity.google/docs/subagents/?app=cli) 选择无默认工具的专用 Agent。模型可请求在执行容器里运行完整的 Shell 命令，命令结果经原生会话返回。每次请求须输出一条 JSON 命令或最终回答。一轮最多 16 次模型调用，格式异常、超时或会话不匹配会终止任务。工具可访问执行容器网络，需单独配置网络限制。
4. 三个真实 Linux CLI 已验证未登录状态。CodeBuddy 国内站已在 NAS 通过真实订阅测试，覆盖重启后复用、正文检索、引用、会话续接、缓存统计和编辑。Codex 用真实 CLI 和离线模型完成双用户读写，Antigravity 的命令转交使用模拟 CLI 验证。授权过期后的续期、多用户的真实订阅隔离和其余两种服务器订阅尚待验证。升级工具后需重新验收，停止不回滚已写入的文件。

## 回归测试

```powershell
node server/image.mjs --fixture
node server/image.mjs --codex-test
node server/image.mjs
$env:OBSB_CODEX_TEST = "1"
$env:OBSB_DOCKER_TEST = "1"
node --test server/tests/api.test.mjs
```

Linux 可运行 `OBSB_DOCKER_TEST=1 OBSB_CODEX_TEST=1 node --test server/tests/api.test.mjs server/tests/livesync.test.mjs`。未设置时仅运行 HTTP 与存储测试，跳过容器集成。集成使用两个临时账号和不同内容的同名 Markdown，校验并发读写、状态隔离、会话恢复、换模型、取消与设备撤权。测试不会使用 OBSB_ROOT 指向的数据。
