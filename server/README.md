# OBSB Server · 多用户服务端

单个 Node.js 服务管理账号、设备和对话。联网模式下两个 Linux 容器分别处理模型请求和工具执行。NAS 共享 CodeBuddy 的普通对话按用户复用这对容器。当前只监听本机，适合在独立测试目录验收。配套管家开发版已接入该接口。新版独立测试环境与原有 LiveSync 数据分开。

## 首次同步来源

新账号的空白桌面或手机通过 GET `/v1/livesync` 加入已有同步。已有普通笔记的未绑定设备先生成随机来源 ID，通过 POST 同一路径发送 `{source}`，不传文件名和笔记内容。服务端检查账号目录和 CouchDB 均为空，允许 LiveSync 版本记录，拒绝墓碑及未知文档。SQLite 每个账号只接受一个初始来源，设备配置前复验。已有配置的设备按原绑定续接。首次导入不适用于已有 Git 历史的库。

开发机用 `OBSB_COUCH_TEST=1 node --test server/tests/binding.test.mjs` 验证并发首次绑定、重启、磁盘与数据库不一致。测试要求已缓存部署指定的 CouchDB 镜像，仅创建回环监听的临时实例。

## 个人 Skills

按授权设备解析本人 `users/<账号 ID>/skills/`。GET `/v1/skills` 只列出名称与内容 SHA-256。向该路径 POST `{ name }` 读取一篇，POST `{ name, base, content }` 做条件更新，新增时 base 为 null，删除时 content 为 null。拒绝目录链接、多重硬链接、越界文件名和无效文本。本人 Agent 占用期间或摘要不符返回 409。部署时管理进程、任务镜像、桌面 Core 和转发脚本均需更新。执行容器只在 `/skills` 看到所属账号的目录，模型控制容器通过清单获知名称，并通过执行容器按需读取。

## 通用偏好

登录设备通过 `GET /v1/preferences` 读取本人偏好。首次返回 `{ "revision": 0, "values": null }`。写入时向同一路径 POST 当前版本号和完整的[四项偏好](../docs/Obsidian初始化配置.md#22-livesync-与-obsb-的配置分工)。服务端从设备授权解析账号，通过 SQLite 条件写入递增版本。未知字段或非法值返回 400，撤权返回 401，过期版本返回 409，客户端重新读取并合并。更新已有预览环境时同时更新 HTTPS 转发脚本，管理服务启动时自动建表。

## 书签同步

登录设备通过 `GET /v1/bookmarks` 读取本人书签数组（对应 Obsidian 的 `.obsidian/bookmarks.json`）。首次返回 `{ "revision": 0, "items": null }`。写入时向同一路径 POST `{ "revision": <当前版本>, "items": [...] }`，校验节点结构、嵌套深度（最多 16 层）、总数（最多 500 项）与序列化大小（最大 100 KiB），通过 SQLite 条件写入递增版本。非法数据返回 400，撤权返回 401，过期版本返回 409，客户端重新读取并执行三方合并。与 `/v1/preferences` 分离以兼容旧版客户端。更新已有预览环境时同时更新 HTTPS 转发脚本，管理服务启动时自动建表。

## 可选插件

登录设备通过 `GET /v1/plugins` 读取本人已启用的可选插件列表（当前支持 `obsb-tasks`；`obsidian-enhancing-mindmap`、`obsb-chat` 和 `obsidian-livesync` 为必选）。首次返回 `{ "revision": 0, "enabled": null }`。写入时向同一路径 POST `{ "revision": <当前版本>, "enabled": [...] }`，通过 SQLite 条件写入递增版本并按账号同步到所有设备。必选、未知或重复插件返回 400，撤权返回 401，过期版本返回 409。更新已有预览环境时同时更新 HTTPS 转发脚本，管理服务启动时自动建表。

## 自动化提醒

登录设备通过 `GET /v1/reminders` 读取本人提醒列表及待处理提醒（`{ serverTime, reminders, due }`），通过 `POST /v1/reminders` 执行 `create`（支持结构化 `reminder` 或快捷中文/ISO 文本 `quick`）、`update`、`delete`、`toggle`、`ack`、`snooze` 和 `ack-all`。每账号最多 100 条提醒，支持一次性、每天、工作日、每周多选、每月（1–31 号，月末自动顺延至当月最后一天）和分钟/小时/天间隔重复（最长 365 天，可选 `date`+`time` 指定首次触发时间）。管理服务定时扫描并触发到期提醒（错过的重复提醒自动跳到下一次未来时间，避免重复刷屏；一次性提醒触发后自动停用，延后时重新启用）。跨设备同步确认与延后状态。更新已有预览环境时需同时更新 `reminders.mjs` 与 HTTPS 转发脚本，管理服务启动时自动建表。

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
- 在同一数据根目录执行 `node server/main.mjs developer bob on` 或 `off` 切换角色。新状态可从本人信息接口读取。开发者模式仅在桌面提供，管家在克隆、提交和推送前检查权限。
- 模拟 CLI 固定读取 `vaults/<用户ID>/Raw/示例.md`，请在测试库放入这篇笔记。发送“编辑”时它会给正文追加 ` edited` 并写入自己的 `skills/test.md`。发送“等待”用于测试中断。其他消息返回样例正文。测试账号、测试库与正式数据务必分开。

## 从 Obsidian 测试

在临时 Vault 中安装配套开发版插件，点击 AI 管家顶部的「账号与设备」。电脑同机测试可用 `http://127.0.0.1:4160`，输入建号时返回的账号与密码。手机和其他设备须通过可信 HTTPS 反向代理访问，转发请求时保留 Authorization 并允许长请求。应用服务请继续监听本机，勿直接暴露 Docker 或服务控制目录。服务端和插件请使用同一预览包，旧预览包缺少停止接口。

## 账号管理

在独立 NAS 部署目录执行 `sh preview.sh admin alice on`，为已存在的 alice 账号授予管理员权限。用 `off` 撤销。直接运行服务时使用同一数据根目录执行 `node server/main.mjs admin alice on`。默认没有管理员。网站单独校验管理员密码，设备令牌没有后台权限。

用浏览器打开 NAS 的 HTTPS 地址加 `/admin`。创建账号时选择角色，默认为普通用户。修改已有角色时，展开其他账号，选择角色，点击「保存角色」并确认。自己的角色只能由另一位管理员在网页上修改。失去管理员角色后，该账号的后台会话立即失效，设备授权和笔记同步保持不变。

| 角色 | 权限 |
| --- | --- |
| 普通用户 | 使用本人的知识库、设备、同步和 AI 服务 |
| 开发者 | 包含普通用户权限，可启用桌面开发者模式，GitHub 写权限单独核验 |
| 管理员 | 包含开发者权限，可登录后台、创建账号、管理其他人的角色和密码、开通同步和查看用量 |

角色不会改变知识库的归属。后台不展示他人的笔记、密码或对话。管理员能够重置其他账号的密码并以该账号登录，请仅将管理员角色授予信任的人。

新账号密码由服务端随机生成，只在建号响应中返回一次，请当场安全保存并清除。账号列表不返回笔记、对话、设备令牌、同步口令或既有密码。用量累计值只包含 CLI 实际上报的字段，未上报的项目不能按零计算。

### 设备、停用和回收站

在后台按账号名或角色筛选，展开后可查看设备名称、授权到期日和用量。设备丢失时点「撤销设备」，只中断该设备的同步和任务。后台会话单独管理。有效设备数表示授权仍有效，不代表当前在线。

| 操作 | 效果 |
| --- | --- |
| 停用账号 | 阻止登录、退出后台、撤销全部设备授权，保留账号聊天记录，中止正在执行的服务器任务，停止专属同步进程。已写入的内容和设备上的笔记保留。 |
| 启用账号 | 按当前角色恢复登录，已配置的托管同步会重新启动。原设备需重新登录，旧令牌始终失效。 |
| 删除账号 | 输入目标账号名确认。账号移入回收站，效果包含停用。账号名仍保留，不自动清空。 |
| 恢复账号 | 从回收站恢复到「已停用」，核对角色后手动启用。 |
| 永久删除 | 仅在回收站中可用。输入目标账号名和当前管理员密码。永久删除 OBSB 登录身份、角色、偏好、同步绑定和用量记录，释放账号名。 |

不能停用或删除自己。若同步进程未能停止，账号仍禁止访问，展开后可重试。永久删除前会再次检查该账号的同步进程。永久删除账号不会清理 NAS 上按原账号 ID 隔离的知识库、个人 Skills、Git 历史、同步配置、已停止的同步容器、CouchDB 数据或备份。需要保留可恢复的登录身份时请使用回收站。同名新账号使用新的 ID 和独立存储，原设备应使用新库绑定。

### 为其他账号重置密码

在「使用中」或「已停用」展开目标账号，点击「重置密码」。核对账号名，输入操作人自己的管理员密码，再输入两次对方的新密码，点击「确认重置密码」。无需对方的旧密码。新密码至少 8 个字符，包含英文字母和数字。请用安全渠道单独交付。

该操作适用于普通用户、开发者和其他管理员。成功后，目标账号的旧设备授权和后台会话全部失效，账号聊天记录保留，进行中的 AI 任务中止。笔记、同步库、角色和启用状态保留。已停用的账号需先启用才能登录，回收站中的账号需恢复后才能重置。管理员本人改密请使用顶部的「修改密码」。

### 修改自己的管理员密码

登录网页后台，在顶部选择「修改密码」，输入当前密码，再输入两次新密码，点击「保存新密码」。新密码至少 8 个字符，包含英文字母和数字，不能与当前密码相同。成功后该账号的所有后台会话退出，请用新密码重新登录。已登录的 Obsidian 设备保留授权和同步，新设备使用新密码。若设备丢失，请在「账号与设备」单独撤销该设备。

只有管理员本人的后台会话能调用 `POST /admin/password`。服务根据会话识别账号，校验当前密码，在写入前复核权限。管理员无法在此修改其他人的密码。

### 开通家庭成员账号

1. 在配置好[独立同步服务](../deploy/nas-preview/README.md#托管-livesync-测试库)的 NAS 上，管理员在后台网页创建普通账号。新行会自动展开。先保存初始密码，再等「同步开通中」变为「同步已配置」。
2. 如出现「同步开通失败」，查看镜像、私网和数据库状态，点击「重试开通同步」。原账号及密码不变。若管理服务重启，未完成的建号仍会显示待重试状态。已有账号可用「检查同步服务」核对并启动已停止的专属同步容器。
3. 查看公共工具状态。若 CodeBuddy 未就绪，由 NAS 管理员在[独立运行环境](../deploy/nas-cli/README.md)检查登录及网络，新增用户无需单独授权。
4. 把 NAS 的 `/install` 地址和 OBSB 账号交给家庭成员，密码单独安全交付。对方使用独立空白库登录。请用一条消息和一篇临时笔记复核实际可用性，登录状态无法保证订阅额度。

只有在已配置同步后端的 NAS 部署中，面板建号才自动开通同步。直接执行 `sh preview.sh add` 创建的账号可在面板点击「开通同步」，也可使用 `sh sync.sh alice`。

后台使用 `POST /admin/login` 和 `POST /admin/logout`。登录令牌只保存在网页内存中，最长有效 30 分钟。使用 `GET /admin/agents` 查看工具，使用 `GET /admin/accounts` 查看账号。对 `/admin/accounts` POST 时指定 name 和 action，除 create 外还需列表中对应的 id，避免误操作同名新账号。创建时 role 可选，变更角色时必填，取值为 user、developer 或 admin。支持 role、sync、disable、enable、delete、restore、purge、pause、revoke 和 reset-password。delete 和 purge 需用 confirm 重复账号名，purge 还需提交操作人的当前 password。revoke 需指定 device。reset-password 需操作人的当前 password 和目标账号的新密码 next。每次请求复核管理员身份。

## 管家接口

统一使用 JSON。登录之外的请求携带 `Authorization: Bearer <token>`。POST 需要 `Content-Type: application/json`。登录只交给受信的客户端，当前没有外部 AI 授权。

| 方法和路径 | 请求与结果 |
| --- | --- |
| POST `/v1/login` | 发送 `{"name":"alice","password":"…","label":"电脑"}`，返回 token、device 和 expires（毫秒时间戳）。 |
| GET `/v1/me` | 返回本人 id、name、developer 和当前 device。 |
| GET `/v1/devices` | 仅列出本账号有效设备。 |
| DELETE `/v1/devices/<设备ID>` | 撤销本人的指定设备，清除该设备的服务端对话状态，终止运行中任务。已写入的内容不会回滚。 |
| GET `/v1/agents` | 当前镜像可启动的工具、版本和模型列表。共享 CodeBuddy 在公共登录环境中查询支持的模型，手工配置优先。ready 为 false 时管家禁止发送。就绪要求 NAS 公共 CLI 登录检查通过且配置了专用网络，不保证订阅额度、授权有效期或实际网络连通。 |
| POST `/v1/turn` | 首次发送 `{"agent":"codex","model":"","question":"问题"}`，同步调用返回 chatId、text、resumed 和 cached。新管家普通对话另带唯一 UUID 字段 requestId 及 `"async":true`，服务端校验后立即返回 HTTP 202（`running:true`）并在后台持续运行，客户端切后台或临时断网不中止任务；后续带上同一 chatId。model 留空沿用默认模型，cached 为 null 表示未知。 |
| GET `/v1/chats` 和 `/v1/chats/<id>` | 仅返回当前账号的非空会话标题列表（按更新时间倒序）或最近 6 轮问答。标题来自最早保留的问题。无权读取的会话返回 404。需同步更新 HTTPS 转发脚本。 |
| POST `/v1/turn` 读取增量与结果 | 原设备发送 `{"watch":"当前请求的 UUID","offset":0}`，返回 requestId、offset、delta 和 events（异步模式附带 `running`）。下次偏移加上 delta 的 JS 字符串长度。有新步骤时可立即返回空正文，否则最多等待 2.5 秒。异步任务完成后结果保留一小时，再次轮询返回 `running:false` 及完整回答，停止或失败返回对应状态码与执行记录；撤权立即清除。 |
| 执行记录 `events` | 增量和最终回答均可附带本轮累计的记录，最多 96 条。客户端按 seq 去重，kind 为允许展示的操作类别，ms 为相对服务端本轮开始的毫秒数。记录不包含命令或工具输出。 |
| POST `/v1/stop` | 发送 `{"requestId":"当前请求的 UUID"}`。只停止本设备对应的任务，接受时返回 202。原请求终止后返回 409，code 为 `stopped`。若停止请求先到，短暂记住该设备的取消编号，避免迟到的发送启动任务。 |

不接受用户 ID、文件路径、原生游标、命令行参数或调用方提供的历史。请求体最多 128 KiB，问题最多 32000 个 UTF-16 码元。对话属于当前用户的当前设备。切换工具或模型用最近六轮可见问答节选交接。SQLite 保存游标和节选，撤权删除相应记录，原生 CLI 可能在个人运行目录另存历史。控制库包含明文问答节选，按个人数据保护。

同一账号的多台设备可续接同一会话，同时向同一会话提问返回 409。客户端中止 HTTP 请求可停止执行。失败不推进历史，下次使用上一次成功的问答重建上下文。无效令牌返回 401，其他账号的会话返回 404。升级前备份 accounts.sqlite，首次打开数据库在事务内按设备所属账号迁移现存对话，保留编号和上下文。回退旧服务需恢复配套备份。撤销单台设备不会删除账号对话，彻底清除账号会级联删除会话。所有账号共享可选模型范围，无按用户模型限制。

## 数据与权限

| 数据根目录下的路径 | 容器内位置 |
| --- | --- |
| `server/accounts.sqlite` | 不挂载，保存用户、设备和会话 |
| `vaults/<用户ID>/` | NAS 共享 CodeBuddy 使用 Markdown 副本作为 /vault，其他镜像直挂 |
| `users/<用户ID>/skills/` | NAS 共享 CodeBuddy 使用个人 Skill 副本作为 /skills，其他镜像直挂 |
| `users/<用户ID>/runtime/agent/` | 其他镜像的 /agent |
| `server/<CLI>/<用户ID>/` | 登录和控制容器的 `/controller`，保存个人 CLI 登录与原生会话。不要同步、提交或打包。离线测试使用独立的 `offline-<CLI>` 目录。 |
| 打包进镜像的 Core | `/opt/obsb/core`，只读 |

新账号按随机 ID 分配空目录并写入空库标记。第一次整理、历史命令或备份时创建独立 Git 仓库，以空提交为最初基准。已有库缺少成功基准时停止，不能用当前 HEAD 代替。可按[独立预览部署](../deploy/nas-preview/README.md#托管-livesync-测试库)启用 LiveSync 和设备撤权。禁止将正式数据目录用作测试根目录。容器根文件系统只读，任务进程使用非 root 用户，默认禁网。容器内 CLI 可以运行命令。工作目录或提示词无法替代隔离。挂载选项见 [Docker 运行参数](https://docs.docker.com/engine/containers/run/)。

### 手动整理和历史

管理镜像包含 Git、Python 3.11 和 PyYAML。每个账号的 Git 对象、基准和运行锁位于 `users/<ID>/runtime/nightly/`。NAS 共享 CodeBuddy 的日常执行副本不带 Git 元数据。整理执行容器仅挂载 `users/<ID>/worktrees/nightly/`，不挂载正式笔记、个人 Skills、控制器凭据或 Git 对象。整理前和应用前检查 CouchDB 冲突，检测不到同步状态或发现未解决冲突时停止。发现任意冲突即暂停该用户整轮整理。仅比较已同步到服务端的版本，离线未上传的修改无法提前获知。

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

前述镜像用于适配器开发和离线验收。NAS 服务使用独立的 `nas-cli:1` 镜像。安装与更新由 NAS 管理员统一负责。请先确认所用订阅允许预期的服务和用户范围。

### 在 NAS 上首次登录

1. 按[公共 CLI 安装说明](../deploy/nas-cli/README.md)执行 install。使用受信终端完成一次国内站登录。已有登录时只需检查 status。
2. 按[部署说明](../deploy/nas-preview/README.md)安装 OBSB 服务。管理进程将任务代码以只读方式挂入 CLI 镜像，使用独立的出站网络。需要限制与宿主机和内网之间的流量，见 [Docker bridge 选项](https://docs.docker.com/engine/network/drivers/bridge/)。
3. 在后台查看已发现的工具和状态。管家打开聊天或刷新时重新检测。过期时在 NAS 上续登并刷新。OBSB 不保存 API Key。登录状态不代表剩余额度。共享 CodeBuddy 自动提供模型列表，仍可选 CLI 默认模型。可用 `OBSB_AGENT_MODELS` 指向模型列表 JSON 文件覆盖自动发现，如 `{"codebuddy":["模型ID"]}`。

### 并行对话与写回

NAS 共享 CodeBuddy 的普通对话使用用户运行目录下独立的 `chat-*` 临时目录。每轮开始时复制可见 Markdown 和个人 Skill，排除隐藏目录与 Assets，本轮结束时清理副本。回答成功、进程检查和设备授权通过后，管理进程只对变化文件核对原始摘要并写回。若其他对话或同步已修改同一目标，放弃本轮待写内容并返回 `write_conflict`。移动和删除笔记仍走结构命令。各文件单独写入，无法保证磁盘故障或外部进程同时写入时跨文件原子性。

对话请求返回 409 时，`chat_busy` 表示同一对话正在回答，`maintenance` 表示需要独占，`capacity` 表示并行数达到上限，`sync_starting` 与 `sync_pending` 分别表示同步正在切换与尚未开通。客户端显示相应原因，不重发写操作。

### 检索与工具响应

管家「查找相关笔记」的单行主题请求会先在本轮快照的 InBox 和 Raw 做标题与正文的字面匹配，排除隐藏目录、附件和规则中列出的任务归档路径。最多发送 16 个候选路径，完整正文合计上限 10000 个字符。较长笔记及思维导图只给出路径，模型需要继续读取相关正文。没有足够依据时仍按规则补搜。其他对话保留原来的工具检索方式。

NAS 终端将模型输出分为两类。OBSB_COMMAND 与 OBSB_END 独占首尾两行，中间是原始脚本。OBSB_ANSWER 单独占第一行，后面是 Markdown 正文。旧会话的单字段 JSON 仍可解析。无法解析的指令不执行，普通对话在尚未输出正文时最多请求一次格式修正，不重新发送用户请求或重放已执行的命令。HTTP 错误只传固定错误码、公开阶段和服务器耗时，避免携带工具参数、正文和订阅信息。

### 工作区复用

首次普通对话按账号启动一个控制容器和一个执行容器。两者共享该账号的最多 4 个并发任务。控制容器按需创建 CodeBuddy ACP 进程，执行容器按任务槽位使用独立的非特权 UID、私有 tmpfs 和工作目录。管理服务通过 Docker 标准输入输出转交命令和结果。只有发生工具调用时才传入本轮 Markdown 与个人 Skills 快照，结束时取回差异并校验，用户内容和公共授权不会挂载到同一容器。单槽位临时目录上限 256 MiB，返回差异 JSON 上限 10 MiB，超过限制时本轮不发布。结构命令与整理仍独占知识库。

每个 ACP 进程同时只接一个普通任务，空闲 10 分钟后退出。同一账号、设备、模型、工作目录、登录文件状态吻合时可以使用同一个进程轮流加载不同的对话。上下文仍按对话、原生会话和规则摘要校验。执行记录中的 reuseCli 表示实际借用了进程，resume 表示续接原生会话。取消、超时或撤权不重发提示和命令。

容器按需常驻，全局最多保留 4 对空闲容器。可用内存低于 2 GiB 时回收空闲组。每 3 分钟通过 SIGUSR2 续期，管理服务失联 12 分钟后容器自行退出。正常停服、挂载目录变更、撤权或健康检查异常会回收对应组。运行中的其他对话完成后再回收。测试可传入 dockerRunner 选项 idleMs 为 0 关闭复用。

### 任务隔离与验收范围

1. 登录和状态检查使用无知识库挂载的临时容器。共享 CodeBuddy 登录检查或调用成功后，120 秒内可省去重复探测，调用失败后重新检查。每次调用仍使用真实订阅，设备鉴权保持逐请求执行。控制容器挂载当前用户的独立会话目录和机器级 CodeBuddy 授权卷。工作进程的输入只包含任务、模型选项和当前会话。信任边界包含管理员、Docker 守护进程、任务镜像和 CLI。
2. 执行容器仅挂载本人笔记、个人 Skills 和运行目录。两个容器共享该工作区的网络和回环地址，文件与进程相互隔离，不发布端口。Codex 使用[原生实验性执行服务](https://github.com/openai/codex/blob/rust-v0.177.4/codex-rs/exec-server/README.md)。
3. [CodeBuddy](https://www.codebuddy.ai/docs/cli/cli-reference) 控制端禁用内置工具和外部 MCP。[Antigravity](https://antigravity.google/docs/subagents/?app=cli) 选择无默认工具的专用 Agent。模型可请求在执行容器里运行完整的 Shell 命令，命令结果经原生会话返回。每次响应只能包含一条完整命令或最终回答。工具可访问执行容器网络，需单独配置网络限制。
   - 服务器 CodeBuddy 普通对话每轮最多调用模型 32 次。连续 3 分钟没有模型输出或工具进展时终止，ACP 整轮最多 10 分钟。管理进程另留 1 分钟收集和校验文件。客户端轮询和容器心跳不会延长时限。单条命令仍限 30 秒。其他终端协议对话保留 16 次模型调用上限，完整整理沿用独立时限。
   - 共享 CodeBuddy 在副本内工作。超时、停止或失败时丢弃未提交的修改，不自动重发命令。若客户端只提示网络中断，重试前请先核对服务器会话和文件是否已写回。
4. 三个真实 Linux CLI 已验证未登录状态。CodeBuddy 国内站已在 NAS 通过真实订阅测试，覆盖重启后复用、正文检索、引用、会话续接、缓存统计和编辑。Codex 用真实 CLI 和离线模型完成双用户读写，Antigravity 的命令转交使用模拟 CLI 验证。另已验证两个临时用户同时共用 CodeBuddy 授权读取各自的随机编号。授权过期后的续期和其余两种服务器订阅尚待验证。升级工具后需重新验收，停止不回滚已写入的文件。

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
