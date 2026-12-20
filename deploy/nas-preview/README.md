# OBSB 在 NAS 上的独立测试环境

适用 x86_64 Linux 和本机 Docker。开发机在工程根目录执行 `npm --prefix plugins/obsb-chat ci` 和 `node deploy/nas-preview/build.mjs`，把 `artifacts/obsb-nas-preview/` 目录整体带到 NAS 上的独立测试目录。每次构建有独立编号。重复安装同一包保留其数据卷，改用新包会得到新的测试环境。无需在 NAS 上安装 Node 或各 CLI。 启动前先在 NAS 独立安装公共 CLI 运行环境。运行镜像为 `nas-cli:1`，安装目录示例为 `/volume2/nas-cli`，见工程内 `deploy/nas-cli/README.md`。这套环境在同一台机器只安装一次。

管理容器能访问本机 Docker 套接字，权限相当于宿主机管理员。仅使用自己构建且已核对来源的包，管理员保管目录，避免其他人替换镜像或脚本。SHA256SUMS 用于校验传输。Agent 容器没有 Docker 套接字。详见 [Docker 安全说明](https://docs.docker.com/engine/security/)。

## 完整部署包

构建机预先准备下文指定摘要的 CouchDB、同版 LiveSync CLI 和公共 CLI 镜像。先运行 `npm --prefix plugins/obsb-chat ci` 和 `docker build -t nas-cli:1 deploy/nas-cli`，再执行 `node deploy/nas-preview/build.mjs artifacts/obsb-full --full`。目标目录必须不存在。构建时需要访问 GitHub 校验三个独立插件。只在构建成功后复制完整输出目录。包用于新建独立环境，不包含账号、已有笔记、订阅登录或证书。请私下保管，不要上传至公共发行页。

在新 NAS 的独立目录执行以下命令。已有公共 CLI 环境时跳过公共镜像导入、安装和登录。同步镜像包含全局标签 `obsidiansb/livesync-cli:1.0.30`，已有相应服务时先确认镜像一致，避免替换其他服务的镜像。

```sh
sha256sum -c SHA256SUMS
sudo docker load -i nas-cli/images.tar.gz
sudo sh nas-cli/nas-cli install
sudo sh nas-cli/nas-cli login
sudo docker load -i sync-images.tar.gz
sudo sh preview.sh install
sudo sh preview.sh test
sudo sh preview.sh add pilot
sudo sh preview.sh admin pilot on
sudo sh sync.sh --database
sudo sh preview.sh start
sudo sh sync.sh pilot
sudo sh preview.sh health
sudo sh preview.sh releases
```

首次安装会在空卷写入构建阶段核验的五个包，重复安装保留 NAS 现有清单。核对 `packages.json` 后按下文配置 HTTPS。用户通过 `/install` 下载空白库，另附的 `obsb-chat.zip` 只含管家三个文件。导入镜像与初始化插件清单可以断网完成。真实订阅登录、模型请求和后续 GitHub 更新需要联网。

## 断网验收

打包时从 `preview.sh` 读取任务 UID，自动在任务镜像内准备同编号的 Linux 用户。CodeBuddy 非交互问答需要这条用户记录。若调整运行 UID，请重新构建镜像并运行 `test`。版本检测和登录检查无法单独验证问答模式。

任务容器限制为 1 GiB 内存，最多使用两个 CPU。内核缺少 CFS 配额时绑定 CPU 0 和 1。缺少 pids 控制器时，任务内的进程创建受 nproc 512 限制，同一系统 UID 下的进程和线程共同计数。此限制只对本次启动的任务生效，不修改宿主系统配置。

以下命令在包所在的 NAS 目录中执行。若已经有 Docker 权限，可去掉 sudo。首次建号只显示一次随机密码，请直接保存到密码管理器。已有账号时跳过 add。

```sh
sha256sum -c SHA256SUMS
sudo sh preview.sh install
sudo sh preview.sh test
sudo sh preview.sh add pilot
sudo sh preview.sh offline pilot codebuddy
sudo sh preview.sh start-offline
sudo sh preview.sh health
sudo sh preview.sh stop
```

当前 NAS 通过 `OBSB_AGENT_TOOLS=codebuddy` 启用 CodeBuddy。打开聊天或刷新时，服务在 NAS CLI 镜像里检查已启用工具的版本和公共登录状态。未安装的工具不会出现，未登录的工具不可选。桌面独立探测本机安装。添加其他共享工具前需为其适配独立授权目录及状态检查。

`offline` 使用模拟 CodeBuddy 检查读写和续接。独立的 `test` 回归套件覆盖三个适配器，不使用订阅。start-offline 启动真实服务，所有模型不可用。只监听宿主机回环地址 14160，health 检查接口拒绝匿名请求。stop 只停止本包服务，保留账号、CLI 状态和镜像。

## 管理账号

首个账号由 NAS 管理员通过 `sh preview.sh add alice` 创建，密码只显示一次。执行 `sh preview.sh admin alice on` 开通网页管理权限，用 `off` 撤回。管理员用浏览器访问同一 HTTPS 入口的 `/admin` 并单独登录，可在建号时指定角色、查看用量和公共工具状态、修改其他账号的角色。管理员同时具备开发者资格。按下方步骤准备独立同步服务后，网页建号会自动启动每人独立的 LiveSync。

管理后台的「删除账号」会先移入回收站。停用时服务停止该账号的同步进程，保留 NAS 知识库和同步数据。详见[设备、停用和回收站](../../server/README.md#设备停用和回收站)。有停用或回收站账号时，旧版管理服务无法识别停用状态，不要直接回退管理服务。

## 订阅验收

先在 NAS 出站策略中限制测试容器对宿主机管理端口和内网的访问。脚本创建独立 Docker bridge 并关闭容器间直连，这项设置不能代替内网隔离。请用交互式 SSH 终端登录。不要把密码、验证码或 CLI 登录文件发到聊天中。

```sh
sudo /volume2/nas-cli/nas-cli login
sudo /volume2/nas-cli/nas-cli status
sudo sh preview.sh verify pilot codebuddy
sudo sh preview.sh start
```

在受信终端完成一次 CodeBuddy 国内站授权。已有登录可跳过 login。授权保存在独立的 `nas-cli-codebuddy-auth` 卷内。所有获准使用该服务的账号共用这份登录和额度，各自保留会话和工作目录。status 仅检查登录状态，实际可用性以 verify 为准。服务已启动时跳过 start，在管家中刷新即可。

verify 会消耗对应的订阅额度。它临时创建一份随机编号笔记，用两轮对话核对检索、原生会话续接和编辑，完成后清理临时工作目录。它不挂载原有笔记库，CLI 自己可能保留测试对话。验收期间请不要同时对同一账号发起其他请求。

桌面可通过 SSH 本地端口转发访问测试服务，例如在已配置别名的 Windows 上运行 `ssh -N -L 127.0.0.1:14160:127.0.0.1:14160 zfyynas`。在临时 Obsidian 库的配套管家中填写 `http://127.0.0.1:14160`。不改已有服务、路由、正式库和 LiveSync。移动设备需另配可信 HTTPS 入口。

## 可选的同机 HTTPS 入口

如果已有可信证书与反向代理，可将独立域名的上游设为 `127.0.0.1:14160`。代理应保留 Authorization，关闭缓存，避免记录请求体和凭据，并为问答留出足够的响应时间。

如果同机代理已经固定转发到 NAS 指定 IPv4 地址的 14096 端口，可单独启动包内的 `https-relay.mjs`。先确认端口空闲、代理保留原始 Host、回环服务健康。将下面的示例地址替换为本机 IP 和客户端请求的完整 Host。安装和启动服务不会自动开启转发。

```sh
project=$(sed -n 's/^project=//p' preview.sh)
sudo docker run -d --name "$project-relay" --network host --read-only \
  --user 1026:100 --cap-drop ALL --security-opt no-new-privileges \
  --memory 96m --pids-limit 48 --log-driver none \
  -v "$PWD/https-relay.mjs:/https-relay.mjs:ro" \
  -e RELAY_IP=192.0.2.1 -e RELAY_HOST=obsb.example.org:8443 \
  --entrypoint node "$project:manager" /https-relay.mjs
```

转发容器只挂载该脚本。它在 TCP 连接阶段拒绝外机来源，只接受指定 Host 和已列出的 OBSB 方法及路径。设备在管家的「账号与设备」登录，管理员在 `/admin` 登录，两个入口的令牌互不通用。根路径没有网页。用另一台电脑验证 HTTPS 的 `GET /v1/me` 匿名返回 401，根路径返回 404，直连 14096 无法得到 HTTP 响应。测试结束或更换后端前应先运行 `sudo docker stop "$project-relay"`，`preview.sh stop` 只停止管理容器。

## NAS 安装包与更新

打包前在开发机执行 `npm --prefix plugins/obsb-chat ci`。构建脚本把当前管家的 manifest.json、main.js、styles.css 和白名单 Core 打入预览管理镜像。首装用随包管家和 Core 初始化推荐清单，同时从 GitHub 核验独立插件。先启动在线管理服务，再执行以下命令。

```sh
sudo sh preview.sh seed
sudo sh preview.sh releases
```

管理进程每 6 小时检查一次。管理员或获授权的发布任务确认发行附件就绪后，可以立即运行 `sudo sh preview.sh refresh`，与定时检查共用同一套下载和校验逻辑。用 `releases` 分别检查 upstream、packages、previous、last.errors。检查 NAS 不会向客户端推送更新。

| 组件 | 来源及选择规则 |
| --- | --- |
| 管家 | `zfyu222/OBSB` 的稳定版，低于预置预览版本时沿用预览版。拒绝旧 OpenCode 管家。 |
| Core | 初始来自管理镜像。之后接受主库稳定版随附的 `obsb-core.json`，桌面开发者指定源码目录后不自动替换。 |
| 任务 | `zfyu222/obsb-tasks` 的稳定版 |
| 导图 | `zfyu222/obsidian-enhancing-mindmap`，包含该 fork 的 beta |
| LiveSync | `vrtmrz/obsidian-livesync`，固定 1.0.30，对应 NAS CLI |

NAS 只从指定仓库获取发行附件，核验附件摘要、版本和文件名。失败时保留上次完整清单，停止切换。检查结果、推荐清单与内容寻址包位于管理卷的 `server/releases`。已安装版本不会自动降级。更新时只核验新增包，已缓存包下载时再复核摘要。当前版本未实现自动清理历史包。

使用相同版本的 HTTPS 转发脚本。`GET /install`、`/install/OBSB.zip` 和 `/install/obsb-chat.zip` 是公开的初装入口，管家包只含三个发行文件。空白库另含启用列表，配套 HTTPS 入口会附加仅含公开地址的 `server.json`。转发容器只使用已核对的 RELAY_HOST，忽略外部传入的预填地址。需要允许公开分发这些程序文件后再开放此入口。`GET /v1/releases` 和 `/v1/releases/<SHA-256>` 仅供已授权设备使用。普通客户端只连接受信 NAS。若替换已有容器，先核对已部署的脚本和镜像版本，勿启动其他项目编号的管理容器指向旧数据。

## 整理、恢复与回退

在打包目录下通过管理脚本操作。下面的 `alice` 和 `recovered` 是示例账号。备份前先确保该用户没有运行中的 Agent，等待设备完成同步，暂停写入。恢复目标必须是已创建、未配置同步且没有任何笔记、Skills 和历史的新账号。

```sh
sh preview.sh test-restore
sh preview.sh verify-nightly alice codebuddy
sh preview.sh usage alice
sh preview.sh backup alice before-switch
sh preview.sh verify-backup alice before-switch
sh preview.sh restore-backup alice before-switch recovered
```

- `test-restore` 使用合成数据。验收实际订阅的 `verify-nightly` 只在临时目录处理随机笔记，会消耗已登录 CLI 的订阅用量。
- 备份位于数据卷 `server/backups/<用户ID>/<备份名>/`，包含 Git bundle、暂存差异、成功基准、InBox、Raw、Drived、Assets 和个人 Skills。若存在 `template/`、根目录非隐藏 Markdown、`.gitignore` 或 `.livesync/ignore`，也一并保留。附件只按字节复制并核对 SHA-256。备份名不可重复。验证命令在独立临时目录还原，完成后清理。回迁不会覆盖非空目标。
- 旧版独立 Git 库迁移时，在离线受信副本上执行 `python3 -I -B tools/account_archive.py legacy --root <新版数据根> --owner <目标账号ID> --vault <旧库> --state <包含nightly-state.json的目录> --archive <新归档路径>`。用相同的 root、owner 和 archive 先执行 `verify`，核对成功后对新账号执行 `restore`，再开通同步。缺少基准或基准不属于该库历史时先停止并找回状态。勿对现用库直接操作。
- 上述文件与源数据在同一个卷上，需要纳入独立的受保护备份。归档不含 Obsidian 配置、设备凭据、服务器订阅登录、SQLite 账号和偏好、LiveSync 连接设置及 CouchDB 数据。整机灾备需另行保护这些服务状态，恢复到新账号后需要重新授权和配对。勿公开归档，勿将备份放入同步目录。
- 管家自身无法启动时，可直接访问 `/install/previous.zip` 下载上一个不同版本。管理员用 `sh preview.sh rollback-manager` 离线切换推荐版本并隔离故障版本，之后从 `/install/obsb-chat.zip` 获取回退包。已装故障版的设备退出 Obsidian 后覆盖管家的三个发行文件，保留其他文件，再启动客户端。回退不更改独立插件或公共工程。高于被隔离版本的修复版可正常更新。

## 托管 LiveSync 测试库

仅用于独立空库。以下步骤供基础包使用，完整包按上文执行即可。前置条件为已启动本版预览服务、已建测试账号、NAS 有 Python 3、curl 和下列两个本机镜像。基础包需另行准备镜像，`sync.sh` 不联网拉取。CouchDB 镜像摘要固定在脚本中，CLI 由 LiveSync 1.0.30 源码和工程的 `deploy/livesync/Dockerfile` 构建。运行目录由管理员独占，不能放在 Git、笔记目录或共享同步目录内。

```sh
sudo docker image inspect couchdb:3.5.2.1@sha256:199ff89f9a930df6032a216570ae0169fcc36c449bb02b40fafeb6efecdb606f obsidiansb/livesync-cli:1.0.30 >/dev/null
sudo sh sync.sh --database
sudo sh preview.sh stop
sudo sh preview.sh start
sudo sh sync.sh pilot
```

第一步创建本包专用的 Docker 内部网络、CouchDB 和 `sync-state`，不发布数据库端口。管理容器重启时读取私网地址。如果数据库地址发生变化，重新启动管理容器。最后一条命令按用户名绑定已有的 OBSB 账号。后续从管理面板建号时无需重复运行脚本。管理服务启动时通过标准输入将管理员密码写入管理容器独享的 tmpfs 文件，仅该容器的服务用户可读。管理服务按固定项目名、镜像与独立网络启动对应账号的工作进程。面板开通的索引在管理卷的 `users/<账号 ID>/runtime/sync`，原脚本创建的索引仍留在 `sync-state` 内。每位用户有独立数据库、[数据库成员](https://docs.couchdb.org/en/stable/api/database/security.html)、加密口令、CLI 和索引。配置文件在管理卷的 `server/livesync/`，仅挂载到对应的同步容器。任务容器和客户端均不接收数据库管理员凭据。中断后若存在本账号创建的待完成记录且数据库仍为空，可在管理面板重试。没有匹配记录的同名库会停止，请人工核对，不要删除原库。

管家通过 `GET /v1/livesync` 取得当前设备专用同步凭据和本人的库口令。同步经 `/v1/couch/` 访问受限接口，不能使用管理 API。每次请求检查设备归属和有效期。退出或撤权同时中断长轮询，其他设备不受影响。仅接入配套客户端的原生请求模式。更换已部署的服务时也要同步更新 HTTPS 转发脚本。

客户端参见[初始化说明](../../docs/Obsidian初始化配置.md#新设备首次接入)。Windows 与 CLI 均关闭 Customisation Sync 和 Hidden File Sync。加密覆盖同步正文，文件路径未混淆。NAS 工作目录和客户端仍保存可编辑的明文 Markdown。备份需同时保护管理卷、同步数据库、管理员凭据和笔记。停用预览服务不会停止独立的同步容器，暂停整个环境时应先停止转发和各用户同步进程，再停止管理容器及数据库，保留持久数据。
