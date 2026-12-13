# Drift Space 开发协作约定

产品为 **Drift Space**，仓库为 **KAKAM-Harness**，平台层为 **KH-Kernel**。用户明确的新要求优先。变更契约时在同一次改动中更新对应规范。

## 开始工作

先读[开发指南](docs/DEVELOPMENT.md)，执行 `git status --short`，保留现有改动。按任务查下表并读实际源码。接口以源码和锁文件为准，核实后修正冲突的文档。优先扩展已有实现，避免重复的全局状态、路由、样式或插件运行时。

| 任务                             | 先读                                                                                        |
| -------------------------------- | ------------------------------------------------------------------------------------------- |
| Kernel、权限、服务、聊天生命周期 | [架构](docs/ARCHITECTURE.md)、`src/kernel/`、相关 feature 的 `server.ts`                    |
| 工作区、补充、搜索、授权         | [Harness](docs/HARNESS.md)、`src/features/harness/`、`src/features/chat/server.ts`          |
| 新能力、API、模型、信息中转      | [功能扩展](docs/FEATURES.md)、`src/features/prompts/`、两个注册入口                         |
| 多 Key 转发、预算与费用          | [密钥池与账本](docs/OPENAI_GATEWAY_KEY_POOL_DESIGN.md)、`src/features/openai-gateway/`      |
| Memory、Embedding、策略          | [Memory API](docs/MEMORY_API.md)、[策略开发](docs/MEMORY_AGENTS.md)、`src/features/memory/` |
| 页面、组件、主题、手机           | [UI 指南](docs/UI_GUIDE.md)、`src/client/main.tsx`、同类组件                                |
| 提交、推送、部署、Origin、备份   | [发布手册](docs/RELEASE.md)、[README](README.md)、`deploy.sh`、`compose.yaml`               |

## 架构与权限

- 使用 Cordis 3.18.1。KH-Kernel 管理注册、启停与关闭。`src/features/<id>/{manifest.ts,server.ts,client.tsx}` 聚合产品能力。core 必须启用，plugin 可停用。两个入口是 `src/server/app.ts`、`src/client/registry.ts`，无自动扫描或任意代码安装。
- manifest 为浏览器可用的纯数据。客户端不引入服务端模块、Node 或凭据。共享 DTO 放 `src/shared/` 或 feature 的纯类型文件，使用 `import type`。依赖声明在 `inject`，共享服务用 Cordis Service 和 `src/kernel/context.ts`，副作用用 `ctx.effect` 注册并清理。
- Context 不存当前用户。网页 API 从 `req.user` 取身份，跨服务显式传用户。私人资源按资源 ID 和用户 ID 双重限定，管理员无权读取他人聊天。`adminOnly` 仅管目录，管理接口使用 `requireAdmin`。输入用 Zod、参数化 SQL 和 HttpError。中转密钥仅可传输本人内容，不授予网页身份、编辑、持久化、删除或密钥管理权限。
- 追加迁移集中在 `src/kernel/database.ts` 和 `src/kernel/memory-database.ts`，请求内不改 schema。SQLite 事务同步，PostgreSQL 可异步，网络与模型调用放在事务外。共享库的 schema 和 vector 扩展由管理员准备，应用角色只迁移业务表。[数据库运维](docs/MEMORY_DATABASE.md)
- 首位注册用户为管理员，后续为普通用户。公开注册开关保留首次设置、登录和管理员建号。邮箱、显示名称、密码必填。密码只判非空，不裁剪空格或添加复杂度限制。

## 模型与对话

- 模型按来源和具体模型配置。探测、测试、聊天均走 `ModelsService.adapter(apiMode)`。每次主模型、辅助 LLM、Jev、图片、Embedding 调用前检查白名单、类型、启用状态与当前用户授权。聊天只列授权 LLM，默认排序后首个可用项。`none` 省略思考字段，不承诺关闭推理。
- Token 只取上游报告，累计值取最新，缺值保留 NULL。转发的本地估算、待核对和预留分列，每次尝试按出站归属记录。来源表单和定时探测只请求列表，不隐式保存或发送付费聊天。管理员主动测试已保存模型，保留首段、总耗时和失败前的用量，按 `ok` 判断结果。两轮只读工具测试逐轮授权和计量。
- 文本协议共用请求构造入口，每次发送前核对窗口、输出预留和工具续接。[上下文管理](docs/CONTEXT_MANAGER.md)通过 extensions 注册观察器和异步处理器。压缩只替换请求历史，保留原文，完成回答后再生成节点摘要。
- 聊天提交与 SSE 订阅分离。离页、离线、锁屏、卸载只清订阅，主动停止才发停止 API。每对话一个活动回复，每用户默认五个，受 `MAX_CONCURRENT_CHATS` 控制。保留提交幂等、重连快照替换、账户隔离、空闲与总时限、安全错误和关机保存。任务不能跨进程重启续跑。
- 编辑、重试和再次生成只替换本人末轮，沿用提交路由，换 requestId，保留旧用量。只读规划和审阅在服务端限制直发口令、补充、工具与写入。模型返回事件后才确认该批补充已应用。新会话工作区独立，历史聊天只读，旧记忆、偏好和产物不自动迁入。发布与授权固定文件版本。
- 聊天通过 extensions 使用可选能力，显式辅助任务走 utility 接口。Skill 是用户级指令，只能读取受控版本与文档。协议推理块不进正文，不执行 Skill 脚本或任意网络任务。[Skill 边界](docs/SKILLS_TODO.md)
- [产物](docs/LLM_PRODUCTION.md)是 Core，身份和资源由服务端绑定。Auto 由主模型选工具。必须产物先核对配置和授权，允许澄清，交付计划不可缩减，逐项验证真实文件、类型及明确格式。不能用文字冒充交付，不自动重试付费图片，不执行模型脚本。新文件默认私有，临时保留 3–7 天，项目发布版本默认不过期。
- [Memory](docs/MEMORY_API.md)按服务器 namespace 和 owner 隔离。策略经 extensions 注册，配套同 ID、settingsKey 和 configVersion 的 UI。Manager 控制权限、作用域、模式、幂等与预算，策略不拿数据库连接。长期条目新建或改正文都须本人明确纳入，记录真实时间。Remember 绑定已完成原问答与哈希，确认和回溯重新校验。模型不得确认自己的候选。
- 向量走 `ModelsService.embed(user, modelId, inputs, signal)`。测试显示配置与实际维度，来源、模型配置或向量空间不同须重建，不混查。

## 界面

- Shell 保持黑白灰，灯塔 Logo 和图标按[品牌规范](docs/UI_GUIDE.md#品牌-logo标签页与安装图标)切换。Color Pattern 用 `usePatternColors()`、稳定 key 和手动 `colorSlot`，不随机配色。分组可着色，对话条目、气泡和助手头像保持灰度。状态用明暗兼容的语义红绿与文字。删除分组解除归属并清理对应 Memory，保留会话与消息。
- 复用公共组件、按钮和表单。遵循 `styles.css` 和最后导入的 `modern-borderless.css` 的语义字号、4px 网格、表面和阴影。局部样式在组件旁加命名空间，不追加全局覆盖。保留焦点、选中态、Markdown 结构与安全渲染。四档字号，说明至少 12px，不缩放整页或随字号加宽侧栏。
- 桌面左下角用户入口与手机底部「设置」共用设置页。管理员入口仅在设置，统计独立分组。手机保留对话 / 工作区 / 设置及安全区，工作区打开现有侧栏，软键盘缩小视口时隐藏底栏。照顾中文输入法、触控与键盘。弹窗复用原生 dialog，轻量浮层参考 ModelPicker 的 Escape 和焦点恢复。

## 验证与交付

- 默认按[验证矩阵](docs/DEVELOPMENT.md#选择有意义的验证)做最少的针对性检查。仅在失败、跨核心边界、明确回归风险或用户要求全面验收时扩大范围。不要例行跑全量套件。构建已含类型检查。E2E 先构建，再选相关 Chrome 桌面 / Pixel 7 用例。只改文档检查格式、链接与示例。
- 测试用临时 SQLite、临时 PostgreSQL/pgvector 和本地模拟服务。禁止以生产数据、真实用户或付费模型作夹具。真实环境文件、数据库、令牌、Cookie、密钥及备份不进日志或 Git。
- 按[同步矩阵](docs/DEVELOPMENT.md#规范与文档同步)更新功能、架构、UI、命令、环境示例或运维文档。每条规范以一处为主，其余链接引用。区分当前能力与计划。
- 发布遵循[发布手册](docs/RELEASE.md)和本次授权。普通实现不自动发布，已授权的提交、推送与部署连续完成。查分支与上游，逐文件暂存并核对，提交用 `type(scope): summary`。不使用 `git add .`、强推或硬重置。
- 仅部署已推送到 main 的指定提交。核对远端工作树，仓库外备份环境文件和完整数据，启用 Memory 时同窗口导出 PostgreSQL。保留 APP_SECRET、Compose 组合、项目、卷和 namespace。快进拉取后用 `deploy.sh`，验证实际版本、应用与数据库健康及公开域名。不得清空生产用户或数据卷。交付分别报告变更、实际检查、限制、提交、推送与上线状态。
