# NAS 公共 CLI

在受信的 Linux x86_64 Docker 主机上独立部署。此目录可单独复制和构建。运行时无需检出知识库项目、挂载用户目录或启动 OBSB。当前对外提供 CodeBuddy 国内站的一个机器登录。镜像还包含用于适配测试的 Codex 和 Antigravity，暂未为它们配置共享授权。

## 安装与维护

在本目录内执行以下命令。脚本按 UID 1026、GID 100 运行，修改身份时要同步调整镜像中的 RUNTIME_UID、脚本和调用方。请将脚本放在仅管理员可写的位置，保存为 LF 换行格式。

```sh
sudo docker build -t nas-cli:1 .
sudo chmod 700 nas-cli
sudo ./nas-cli install
sudo ./nas-cli status
sudo ./nas-cli login
sudo ./nas-cli status
```

如需离线部署，在构建机通过 `docker save -o cli.tar nas-cli:1` 导出镜像。将镜像和启动脚本复制到 NAS 并核对校验和。在 NAS 上以 `sudo docker load -i cli.tar` 代替构建，再执行安装步骤。已有 signed-in 状态可跳过登录。使用受信交互终端选择国内站并亲自完成授权。状态检查通过 ACP 建立空会话，不提交模型问题。登录过期时重新登录。

## 供受信服务调用

在宿主机执行 `sudo /volume2/nas-cli/nas-cli run --version` 检查版本。需要真实问答时可运行 `sudo /volume2/nas-cli/nas-cli run -p '请回复 OK'`，会消耗订阅额度。命令在临时容器中运行，默认看不到宿主机文件。调用方应自行限制允许的参数，不要把任意 CLI 参数、Docker 套接字或认证目录交给不受信用户。

- `nas-cli-egress` 是脚本专用的出站网络。没有开放 HTTP 端口。需要在宿主机单独限制内网访问。
- `nas-cli-codebuddy-auth` 是唯一持久授权卷。妥善保护它，不加入笔记同步、Git 或发行包。已有登录的服务共享订阅额度，请按订阅允许的用户和使用范围部署。
- 需要会话持久化的服务可使用自己的控制容器，按用户隔离 HOME，仅将授权卷挂载到控制容器的 `$HOME/.local/share/CodeBuddyExtension/Data/Public/auth`。不把该卷挂载给执行终端命令的容器。更新镜像后重启固定了镜像摘要的调用服务并重新探测。
