# Codex Web

Codex Web 是面向一位指定管理员的可选工作区插件。它通过 KAKAM Monitor 管理的 [Codex App Server](https://learn.chatgpt.com/docs/app-server) 运行独立项目。普通网页对话继续使用「模型与接入」。开发机使用的 OpenAI API 转发、转发账本和 Codex Web 各自独立。

## 使用

1. 从侧栏打开「Codex Web」。连接指示显示网关返回的 ChatGPT 套餐，刷新只检查登录与模型目录。实际可用模型和额度由账号及 Monitor 的服务策略决定。目录可见不能证明推理一定成功。
2. 点击「新建项目」，填写名称。项目内的对话共享工作目录，各自保留独立历史。点击顶部对话标题切换对话，使用右上角的编辑图标新建对话。「管理项目」可改名、归档或恢复。归档保留原目录、历史和快照。
3. 点击输入框的回形针，选取信息中转站的 Markdown 正文、单个附件或本人的一份有效产物。选择「本机文件」会先按原上传规则建立中转附件，再复制到项目。导入完成后，草稿会出现文件的相对路径，确认提问后才发送。中转站停用时只保留产物导入。
4. 直接输入任务，例如「请读取我刚导入的资料，整理差异并在项目根目录写入 核对表.md」。选择 Monitor 默认模型或从当前可见列表选择模型。发送会使用网关所登录账号的 Codex 额度。模型可以自行读取当前项目内的资料，能否解析 PDF、Office 文件等取决于容器中可用的工具。
5. 在右侧「项目文件」查看目录。窄屏点击顶部文件夹按钮。打开文件可下载、在下一轮引用、保存到产物或发到中转站。对完整回复执行「保存到产物」会保存一份 Markdown，执行「发到中转站」会新建一张正文卡片。项目快照也可以从「产物空间 → Codex 项目」访问。
6. 需要审批时核对命令、文件操作、补丁和申请原因。文件移动同时显示原路径和新路径。不能确认时拒绝。普通沙箱内操作按 Codex 自身规则执行。

### 思考程度和审批方式

输入框下可调整下一轮的模型、思考程度和审批方式。上次发送的选择随对话保存，刷新后可继续使用。运行中的任务沿用发送时的设置。新对话从 Monitor 默认模型、模型默认思考程度和手动审批开始。

- **思考程度**随模型目录变化。切换模型时保留兼容的档位，其他档位回到「默认」。选择「持续」后仍受 Web 单轮时限约束。Monitor 服务策略可固定思考程度，若要逐轮调整，请在服务策略中留空。
- **手动审批**由你决定是否批准当前请求，批准只对本次操作有效。
- **自动审批**使用 [Codex 原生审查](https://developers.openai.com/codex/config-reference/)（`auto_review`）。Codex 按风险批准或拒绝适用的请求。「查看过程」记录收到的操作类别与审查状态，仍需本人决定时会显示审批卡片。两种方式获批的操作都可能在项目沙箱外、共享的 Codex 容器内执行。只在可信项目中启用自动审批。

## 在已有 Monitor 上接入

**信任范围**　网关共享登录身份、额度、容器和工作卷。服务密钥限制可用模型和会话。项目目录用于组织文件，无法提供不同信任域之间的系统级隔离。工作目录写入限制也不能保证阻断对容器内其他文件的读取。只接入自己信任的服务和资料。需要多租户隔离时应另行部署独立的执行服务。

### 1. 绑定账户

在 Drift「设置 → 管理员 → 功能与插件」查看 Codex Web。未配置时首次默认停用，管理员临时启用后打开侧栏入口可以查看自己的账户 ID。也可从已登录会话的 `GET /api/auth/me` 取 `user.id`。只填写指定管理员的 UUID。配置后只有该账户可以看到、使用、启停插件，仍需具备有效管理员角色。

在 Monitor「Codex 接入管理」用 ChatGPT 账号登录，给 Drift Space **单独注册服务**。设置允许的模型、默认模型、思考强度、搜索和并发连接数。每个活动任务使用一个连接，状态检查短暂使用另一个连接。将一次性返回的服务接入密钥写入 Drift 服务器私有配置。Drift 不需要 Monitor 管理密钥、ChatGPT Cookie、OAuth 凭据或 OpenAI 推理密钥。切换或退出共享账号会影响其他调用服务。重新注册服务后，原服务的原生会话归属不会自动转移。

### 2. 准备独立工作目录

在同机 Docker 环境中，确认网关的网络名、挂载到 `/workspace` 的命名卷和应用进程 UID。下例使用 Monitor 默认的 Compose 项目和容器名，请以实际部署为准。只向 Drift 挂载工作卷中的 `drift-space` 子目录。不要挂载 Codex 账号卷、Monitor 管理目录、宿主机目录或 Docker socket。

```sh
docker network inspect kakamlab-codex-net --format '{{.Name}}'
docker inspect kakam-monitor-codex-gateway-1 --format '{{range .Mounts}}{{if eq .Destination "/workspace"}}{{.Name}}{{end}}{{end}}'
docker exec kakam-monitor-codex-gateway-1 sh -ec 'umask 077
test ! -L /workspace/drift-space
mkdir -p /workspace/drift-space
test -w /workspace/drift-space
id -u'
```

两个镜像默认使用 node 用户。Docker Engine 和 Compose 需要支持命名卷 `volume.subpath`，该子目录必须预先存在。使用支持的环境并确保两个进程以相同 UID 访问它。不要放宽整个卷的权限。使用其他卷名时设置 `CODEX_WORKSPACE_VOLUME`。

### 3. 配置 Drift

保留已有 `.env`、APP_SECRET、Compose 组合、应用数据卷及 Memory namespace。填入以下变量，已有共享 Memory 的服务器把 Codex 覆盖文件追加到原有组合末尾。无 Memory 的实例使用 `compose.yaml:compose.codex-web.yaml`。

```dotenv
CODEX_WEB_OWNER_ID=指定的管理员UUID
CODEX_APP_SERVER_TOKEN=Monitor签发的专用服务接入密钥
CODEX_WORKSPACE_VOLUME=kakam-monitor_codex-workspace
COMPOSE_FILE=compose.yaml:compose.memory-shared.yaml:compose.codex-web.yaml
```

[Compose 覆盖文件](../compose.codex-web.yaml) 在私有网络使用 `ws://codex-gateway:4500/ws`，两端共享同一绝对路径 `/workspace/drift-space`。非 Compose 环境需显式配置 `CODEX_APP_SERVER_URL` 和 `CODEX_WEB_PROJECT_ROOT`，也要在同一路径提供同一份可写存储。只允许私有服务名 codex-gateway 或回环地址使用明文 ws，其他地址需 wss，路径固定为 `/ws`。URL 不得携带凭据、查询或片段。项目根目录需独立于 DATA_DIR。

通过 `docker compose --env-file .env config --quiet` 验证组合，不打印展开后的凭据。发布执行[发布手册](RELEASE.md)的预检、备份和部署步骤。上线后检查健康、普通对话、插件目录和 Codex Web 连接状态。已手工停用的插件会保持停用。使用「刷新连接」验证身份和目录可用性，另行获得授权后才执行真实推理验收。

### 4. 存储与恢复

- Drift 的 SQLite 保存 `production_projects`、`codex_threads`、`codex_turns` 和已保存的 `production_artifacts`。项目名改动不移动目录。工作副本保存在网关工作卷的 `drift-space/<项目 UUID>/`，原生会话由网关保存。备份需要覆盖 Drift 数据卷以及由 Monitor 管理的 Codex 账号、原生会话和工作卷。账号卷含凭据，按密钥管理。
- 导入生成独立副本，使用随机前缀并写入 `inputs/`。原件的编辑、删除和到期不影响副本。当前目录最多展示 500 项，不展示隐藏项。文件桥接只接受普通文件，拒绝绝对路径、路径穿越、符号链接和多硬链接。导入、下载和发布单文件上限为 20 MiB。常见文本文件不超过 256 KiB 时可在详情查看源码。
- 只有显式保存的快照计入[产物容量](LLM_PRODUCTION.md)。相同回复重复保存返回已保存的产物。再次保存工作文件会保留新快照。清理产物不影响工作副本。工作目录使用工作卷的磁盘空间，需在服务器监控剩余空间。中转正文上限 100000 字符，正文和附件各自默认保留 72 小时。
- 暂停使用时优先停用插件。停用会请求中断活动任务并撤销路由，保留数据和既有产物。如需禁止外部连接，再在 Monitor 停用对应服务。无需停止普通聊天或清理任何数据卷。

## 接口与生命周期

所有接口位于 `/api/codex-web`，仅接受 Drift 网页身份。浏览器不能指定网关、原生 thread ID、cwd、provider、沙箱、工具或管理策略。会话与文件访问按所有者和资源 ID 双重检查。项目和对话使用本地 UUID。

| 接口                                                                                  | 行为                                                                                                                                      |
| ------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /status`                                                                         | 校验项目根目录和 `account/read`，返回连接状态、套餐和网关过滤的模型目录。模型含 `id`、`name`、`isDefault`、`efforts` 及 `defaultEffort`。 |
| `GET /projects`、`POST /projects`                                                     | 列出项目和对话，或传入 `name` 创建项目与首个本地对话。                                                                                    |
| `PATCH /projects/:projectId`、`POST /projects/:projectId/threads`                     | 改名或设置 `archived`，创建空对话。                                                                                                       |
| `GET /threads/:threadId`                                                              | 每页 20 轮，使用 `before` 指定最早一轮的本地 ID 取得更早历史。                                                                            |
| `POST /threads/:threadId/turns`                                                       | 传入 `requestId`、`prompt` 和可选 `model`、`effort`、`approvalsReviewer`。受理后返回 202。相同请求 ID 幂等，内容或设置冲突返回 409。      |
| `GET /turns/:turnId/events`                                                           | SSE 首帧 `snapshot`，后续 `append` 只追加正文并替换状态，新的 `snapshot` 整体替换。                                                       |
| `POST /turns/:turnId/stop`、`POST /turns/:turnId/approval`                            | 主动停止，或用 `approvalId` 和布尔值 `accept` 决定当前审批。                                                                              |
| `GET /projects/:projectId/files`、`GET /projects/:projectId/download`                 | `path` 是项目相对路径。目录查询默认根目录。                                                                                               |
| `POST /projects/:projectId/import-relay`、`POST /projects/:projectId/import-artifact` | 用 `cardId` 和可选 `attachmentId`，或 `artifactId` 选取当前有效的资料。                                                                   |
| `POST /projects/:projectId/publish`、`POST /projects/:projectId/export-relay`         | 用 `path` 保存项目快照或生成新的中转附件。                                                                                                |
| `POST /turns/:turnId/publish`、`POST /turns/:turnId/relay`                            | 将完整回复写入项目产物或中转站。中转相关接口随 relay 的启停独立注册和移除。                                                               |

每轮建立服务端 WebSocket，执行 `initialize` 和 `initialized`。检查 `account/read` 返回的身份为 `chatgpt`，并用最新 `model/list` 校验显式指定的模型和思考档位。未登录或使用 API Key 时拒绝生成，不回退到其他模型来源。建立或恢复原生会话后校验提供商为内置 `openai`、工作目录匹配、沙箱为 `workspace-write` 且无额外写入根目录、命令网络访问关闭、审批为 `on-request` 且审阅方与所选方式一致。Monitor 管理的网页搜索策略独立生效。

- `effort` 只接受模型支持的已知档位。省略时按会话实际模型解析默认档位，显式发给 `turn/start` 以清除上一轮覆盖。无可用默认档位时省略。历史中的 `requestedModel` 和 `requestedEffort` 保留用户选择，`model` 与 `effort` 记录解析后的设置，收到 `thread/settings/updated` 时按返回值更新思考程度。旧版记录的思考程度保持为空。
- `approvalsReviewer` 只接受 `user`（默认值，含旧版对话）和 `auto_review`，随 `thread/start`、`thread/resume` 和 `turn/start` 传递。只从 `item/autoApprovalReview/started` 和 `completed` 提取类别与状态，不保存审查推理或命令参数。网页不会代替用户点击批准。路由到网页的审批中，无法核验的请求、目录外的文件移动和扩大权限的请求默认拒绝。宿主机不支持嵌套沙箱时，命令可能失败或需要单独审批，插件不会自动降级成无限制执行。

每项目最多运行一轮。切换到同项目的其他对话可以编辑草稿或返回运行中的对话，任务结束后才能发送。草稿只在当前 Codex Web 页面内保留。跨项目上限沿用 `MAX_CONCURRENT_CHATS` 的数值，计数独立于普通对话。断开网页、切换页面或锁屏只断开订阅。任务空闲 10 分钟或累计 60 分钟后请求停止。回复正文最多 500000 字符。网关断线、进程重启、停用或停止回执丢失时不自动重放。保留最后检查点，未确认的远端任务仍可能继续。先核对项目文件和远端状态，后续发送复用已绑定的原生会话。
