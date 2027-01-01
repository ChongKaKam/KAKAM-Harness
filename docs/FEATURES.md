# 添加与扩展功能

先读 [开发指南](DEVELOPMENT.md) 和 [架构](ARCHITECTURE.md)。现有完整实例是 [`src/features/prompts/`](../src/features/prompts/)；本页的 `bookmarks` 是**教学示例，尚未实现或注册到产品**。服务端与客户端作为同一个 feature 维护。

## Feature 契约

```text
src/features/bookmarks/
  manifest.ts       浏览器 / 服务端共同使用的纯数据
  types.ts          本功能共享 DTO（示例扩展文件，不是必需命名）
  server.ts         Cordis plugin、API、可选 Service
  client.tsx        页面
  components/      需要拆分时才增加
  styles.css        需要本地样式时才增加
```

manifest 的实际类型在 [`shared/types.ts`](../src/shared/types.ts)。它描述 `id`、`name`、`description`、`kind`、`version`、可选 `adminOnly`；没有 `server.entry`、`client.entry`、路由或权限声明语言。依赖放在 server 的 `inject`，UI 位置放在 client registry。不要将其他插件框架的 manifest 字段直接套入本项目。

`enabled` 是服务器返回的运行时状态，不应靠在 manifest 中写 `enabled: false` 实现默认停用。新 plugin 没有历史设置时采用 `kernel.register(manifest, server, enabledByDefault)` 的第三个参数，省略时为 true。已有设置存于 `settings` 的 `feature:<id>` 并优先使用。core 始终启用。

## 示例：私人收藏功能

这个最小纵向示例提供创建与读取，不包含完整的编辑 / 删除 / 手动配色。按以下文件和接入步骤实现后才能工作。

### 1. Manifest 与 DTO

`src/features/bookmarks/manifest.ts`：

```ts
import type { FeatureManifest } from '../../shared/types';

export const manifest: FeatureManifest = {
  id: 'bookmarks',
  name: '收藏',
  description: '保存值得再次阅读的链接',
  kind: 'plugin',
  version: '0.1.0',
};
```

`src/features/bookmarks/types.ts`：

```ts
export interface Bookmark {
  id: string;
  title: string;
  url: string;
}
```

跨多个 feature 通用的 DTO 才放 `src/shared/`。浏览器导入的类型文件不能同时包含 Node 依赖、数据库连接或凭据。

### 2. 数据库追加迁移

在 [`src/kernel/database.ts`](../src/kernel/database.ts) 的数据库初始化中，基础 users 表创建之后增加以下 SQL。必须同时服务全新数据库和已有数据库，不能只改 `CREATE TABLE` 然后假设旧库自动出现新列。

```sql
CREATE TABLE IF NOT EXISTS bookmarks (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  url TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_bookmarks_user ON bookmarks(user_id);
```

给已有表追加列时，参照现有 `PRAGMA table_info` 检测后再 `ALTER TABLE`。避免重命名数据库、丢弃历史列或初始化时清空数据。当前没有外部迁移框架、独立 migration runner 或自动 rollback。

### 3. 服务端 API

`src/features/bookmarks/server.ts`：

```ts
import { randomUUID } from 'node:crypto';
import { Router } from 'express';
import type { Context } from 'cordis';
import { z } from 'zod';
import { requireUser } from '../../kernel/http';
import type { Bookmark } from './types';
export { manifest } from './manifest';

const inputSchema = z.object({
  title: z.string().trim().min(1).max(100),
  url: z
    .url()
    .max(2000)
    .refine((value) => {
      try {
        const url = new URL(value);
        return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password;
      } catch {
        return false;
      }
    }, '请输入不含账号密码的 HTTP(S) 链接'),
});

export const server = {
  name: 'bookmarks',
  inject: ['db', 'http'],
  apply(ctx: Context) {
    const router = Router();
    router.use('/bookmarks', requireUser);
    router.get('/bookmarks', (req, res) => {
      res.json(
        ctx.db.all<Bookmark>(
          'SELECT id,title,url FROM bookmarks WHERE user_id=? ORDER BY rowid DESC',
          req.user!.id,
        ),
      );
    });
    router.post('/bookmarks', (req, res) => {
      const input = inputSchema.parse(req.body);
      const item: Bookmark = { id: randomUUID(), ...input };
      ctx.db.run(
        'INSERT INTO bookmarks(id,user_id,title,url) VALUES(?,?,?,?)',
        item.id,
        req.user!.id,
        item.title,
        item.url,
      );
      res.status(201).json(item);
    });
    ctx.effect(() => ctx.http.register(router));
  },
};
```

Router 中写 `/bookmarks`，浏览器端点为 `/api/bookmarks`；`app.ts` 已统一挂载 `/api`，不要重复前缀。输入的 `userId` 不能用作所有者，所有者始终取认证身份。

新增按 ID 修改 / 删除时，使用 `WHERE id=? AND user_id=?`，根据实际受影响行数处理不存在 / 无权结果。管理员专用操作使用 `requireAdmin`；manifest 的 `adminOnly` 不会替代 API 权限中间件。

### 4. 客户端页面

`src/features/bookmarks/client.tsx`：

```tsx
import { useState, type FormEvent } from 'react';
import { api, post } from '../../client/api';
import { PageHeader, Empty, ErrorNote, Spinner, useLoad } from '../../client/components';
import type { Bookmark } from './types';

export function BookmarksPage() {
  const { data, error, reload } = useLoad(() => api<Bookmark[]>('/bookmarks'));
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState('');
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    setBusy(true);
    setFormError('');
    try {
      await post<Bookmark>('/bookmarks', Object.fromEntries(new FormData(form)));
      form.reset();
      reload();
    } catch (error) {
      setFormError((error as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="page">
      <PageHeader
        eyebrow="YOUR BOOKMARKS"
        title="值得再次阅读"
        description="为有用的内容留一个位置。"
      />
      <form onSubmit={save}>
        <label>
          名称
          <input name="title" required maxLength={100} />
        </label>
        <label>
          链接
          <input name="url" type="url" required maxLength={2000} />
        </label>
        <ErrorNote text={formError} />
        <button type="submit" className="button primary" disabled={busy}>
          {busy ? '保存中…' : '保存收藏'}
        </button>
      </form>
      <ErrorNote text={error} />
      {!data ? (
        !error && <Spinner />
      ) : !data.length ? (
        <Empty title="还没有收藏">保存一个你想再次阅读的链接。</Empty>
      ) : (
        <ul>
          {data.map((item) => (
            <li key={item.id}>
              <a href={item.url} target="_blank" rel="noopener noreferrer">
                {item.title}
              </a>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
```

示例只展示接入闭环；正式卡片布局使用 [UI 指南](UI_GUIDE.md) 的组件写法。`api('/bookmarks')` 自动请求 `/api/bookmarks`；`post` / `patch` / `remove` 封装 JSON，不要重复 `/api` 或将密钥放到客户端。

`useLoad` 返回 `{ data, error, reload }`，依赖变化要明确传第二个参数；请求退出后忽略迟到结果，但它不是统一缓存或自动全局刷新器。需要刷新 Shell 目录、模型或对话列表时用 `useWorkspace().refresh()`；仅刷新当前 feature 列表用自己的 `reload()`。

### 5. 接入两个入口

在 [`src/server/app.ts`](../src/server/app.ts) 导入，并在已有注册序列中、`await kernel.ctx.start()` **之前**加入：

```ts
import * as bookmarks from '../features/bookmarks/server';

// 在 createApp(config) 内；依赖提供者应先注册。
await kernel.register(bookmarks.manifest, bookmarks.server);
```

在 [`src/client/registry.ts`](../src/client/registry.ts) 导入：

```ts
import { Bookmark as BookmarkIcon } from 'lucide-react';
import { BookmarksPage } from '../features/bookmarks/client';
import { manifest as bookmarks } from '../features/bookmarks/manifest';
```

向已有 `clientFeatures` 数组追加以下对象（这是数组项，不是独立模块）：

```ts
{
  manifest: bookmarks,
  component: BookmarksPage,
  icon: BookmarkIcon,
  placement: 'workspace',
}
```

服务端 manifest 与客户端目录取交集，只有服务端启用且当前用户可见时才展示页面。编译期 client 代码即使插件停用仍在 bundle 中，不能在其中保存秘密。

| placement    | 导航位置                               | 推荐导航调用                                   |
| ------------ | -------------------------------------- | ---------------------------------------------- |
| `workspace`  | 工作区                                 | `navigate('bookmarks')` → `#/bookmarks`        |
| `statistics` | 统计                                   | `navigate(id)`                                 |
| `settings`   | 用户设置页；adminOnly 项进入管理员分组 | `navigate('settings', id)` → `#/settings/<id>` |

设置项可提供 `settingsLabel`。现有 `App.tsx` 中的 `settingsRoutes` 是旧 URL 的兼容映射，不是新增设置页的必填注册表。相关信息与功能管理是 Shell 自有页面，不是每个 feature 都需要复制的结构。

### 6. 验证与同步

至少验证：未登录不能访问，A 用户不能读取 / 修改 B 的数据，无效输入失败；停用移除导航并撤销 API，重新启用仍能读取原数据且不会重复注册路由；旧库重启升级成功。浏览器覆盖创建、加载、空列表、错误反馈、刷新和窄屏。

最后同步 README 能力描述和改变了的契约文档；仅新增一个遵循原约定的实例，不必改写整个架构。完整同步矩阵见 [开发指南](DEVELOPMENT.md#规范与文档同步)。

## 服务组合与生命周期

需要被多个 feature 调用的业务逻辑，放入所属能力提供的 Cordis `Service`，参考 [`ModelsService`](../src/features/models/server.ts)。步骤：定义服务方法与身份参数 → 在 `kernel/context.ts` 扩充 Context 类型 → 提供者 `ctx.plugin(ServiceClass, config)` → 消费者 `inject: ['serviceName']` → 通过 `ctx.serviceName` 调用。

同一个 feature 刚创建 Service 后才注册依赖它的路由，可参照 models 中的 `ctx.inject(['models', 'db', 'http'], ...)`。**类型声明不会创建运行时服务**；缺依赖时 Kernel 会拒绝将 feature 视为成功激活。

必需依赖要明确声明。若 A 是可选插件而 B 是 core，不要让 B 硬依赖可随时停用的 A；应将稳定契约放在基础服务或 B 提供的注册表中，由 A 注册贡献并返回 disposer。当前已有 HTTP / Adapter、托管 LLM 能力、Skill、上下文观察与 Memory provider 注册接口。记忆使用现有 MemoryManager 契约，不另建并行注入总线；其他新扩展点需单独设计和验证。

事件、定时器、订阅等都必须有清理路径：

```ts
ctx.effect(() => {
  const timer = setInterval(() => {
    // 执行本 feature 的工作；异步工作需要自行处理拒绝与退出。
  }, 30_000);
  return () => clearInterval(timer);
});
```

`ctx.effect` 的释放负责卸载，不能只创建定时器而依赖进程退出。需要在数据库关闭前等待任务落盘时，参考 chat 注册 `ctx.kernel.onShutdown` 的方式；这是进程关闭协调，不能单独替代可选插件停用时的清理。数据库 `transaction` 是同步的，先完成外部 I/O 再在同步事务里提交关联写入。

## 公开注册

`GET /api/auth/status` 公开返回 `{needsSetup, registrationEnabled}`，禁止缓存。空实例始终开放首位管理员注册，旧安装未设置开关时沿用开放状态。管理员通过 `PATCH /api/admin/registration` 发送严格的 `{"enabled": false}` 或 `{"enabled": true}`，响应与状态查询相同。未登录返回 401，非管理员返回 403，非布尔值或未知字段返回 400。

开关存于 SQLite `settings` 的 `auth:registration`。关闭后 `POST /api/auth/register` 在计算密码哈希前及插入用户的同步事务中都检查开关，关闭时返回 403。已有登录、绑定旧邮箱和管理员添加用户继续可用。

## Codex Web

独立插件 `codex-web` 由 [server.ts](../src/features/codex-web/server.ts) 绑定指定管理员。后台 WebSocket 只连接预配置的 Monitor 网关。产物服务提供项目快照，`ctx.inject(['relayTransfer','http'], ...)` 仅在中转站运行期间注册交换路由，使用同一套 RelayStore 和附件上传实例。中转密钥不能访问 Codex。配置、审批、会话恢复和 API 见 [Codex Web](CODEX_WEB.md)。

## 信息中转站

`relay` 是可停用的工作区插件，入口为 `#/relay`，代码位于 [`src/features/relay/`](../src/features/relay/)。仅依赖 db / http，不调用模型。卡片与附件按认证账户隔离，管理员也不能读取其他账户的内容。`relay_cards` 与 `relay_attachments` 由 SQLite 追加迁移创建，附件字节存放在 `DATA_DIR/relay-attachments`，文件名使用服务器生成的 ID。

| API                           | 行为                                                                                                                            |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/relay`              | 返回本人仍有效的卡片，按创建时间倒序；同时清理到期记录                                                                          |
| `POST /api/relay`             | 创建临时卡片；`content` 必填，最多 100000 字符且不能全为空白；`title` 可选，去首尾空白后最多 120 字符，空标题显示「未命名卡片」 |
| `GET /api/relay/:id`          | 读取本人有效卡片                                                                                                                |
| `PATCH /api/relay/:id`        | 修改 title / content / colorSlot；至少提供一项，colorSlot 为 null 或 0–63 的整数；不接受所有者、到期或持久化字段                |
| `POST /api/relay/:id/persist` | 必须显式传 `{ "confirmed": true }`；记录服务器确认时间并取消到期，重复确认保留首次时间                                          |
| `DELETE /api/relay/:id`       | 删除本人卡片及所有附件，包含已持久化的附件                                                                                      |

### 中转 CLI 权限

在网页会话中，`GET /api/relay/cli/keys` 列出本人设备的 ID、名称、签发和最近使用时间。用 `POST /api/relay/cli/keys` 发送 `{"name":"工作笔记本"}`（1–80 字符），返回一次性展示的 `{id,token}`。服务端在 `relay_cli_keys` 中仅保存密钥摘要和元数据。`DELETE /api/relay/cli/keys/:id` 撤销本人密钥，不改变卡片或附件。

[命令行工具](../README.md#命令行上传与下载) 使用独立的 `Authorization: Bearer drt_…`，只可列表、读取、创建卡片、创建及写入附件上传、下载附件。每次请求按密钥核对启用账户，身份仅用于本插件的数据范围。密钥无效、已撤销或所属用户停用返回 401。混用已登录 Cookie 与密钥，或通过密钥编辑、持久化、取消上传、删除、管理密钥时返回 403。其他插件和聊天不接受该凭据。停用中转插件移除全部中转 API。

### 附件上传与下载

附件 API 使用以下路径。表中的 `cardId` 和 `attachmentId` 来自服务器。

| API                                                          | 行为                                                                                   |
| ------------------------------------------------------------ | -------------------------------------------------------------------------------------- |
| `POST /api/relay/:cardId/attachments`                        | 在正文仍有效的卡片上开始上传，JSON 传 `filename` 和 `sizeBytes`，返回 `{ id, cardId }` |
| `POST /api/relay/attachments`                                | 开始上传新建纯附件卡片的第一个文件，另可传 `title`，上传完成时才创建卡片               |
| `PUT /api/relay/:cardId/attachments/:attachmentId/upload`    | 按 `?offset=` 顺序提交二进制分段，返回 `{ received }`，完成时另返回 `attachment`       |
| `DELETE /api/relay/:cardId/attachments/:attachmentId/upload` | 取消未完成上传                                                                         |
| `GET /api/relay/:cardId/attachments/:attachmentId/download`  | 验证账户和有效期后，以附件下载原始文件                                                 |
| `POST /api/relay/:cardId/attachments/:attachmentId/persist`  | 显式传 `{ "confirmed": true }` 持久化该附件，重复确认保留首次时间                      |
| `DELETE /api/relay/:cardId/attachments/:attachmentId`        | 删除该附件                                                                             |

单个文件上限为 300 MB（314572800 字节）。文件在最后一段完成后出现在所有者的卡片中。最近成功的分段可按相同偏移重试，未完成的上传空闲一小时后清理，服务重启或插件重新启用后需重新开始上传。

分段请求使用 `application/octet-stream`，每段最多 8 MiB，以适应代理的请求体限制。详见 [Cloudflare 413 说明](https://developers.cloudflare.com/support/troubleshooting/http-status-codes/4xx-client-error/error-413/)。

卡片 DTO 含 `contentExpired` 和 `attachments`。附件 DTO 为 `id / filename / sizeBytes / createdAt / expiresAt / persistedAt`，时间为服务器 UTC ISO 字符串。正文自卡片创建、附件自上传完成起固定保留 72 小时。编辑与换色不会续期，确认持久化只取消对应正文或附件的到期时间。到期条件是 `expiresAt <= now`。正文到期后删除标题和正文，仍有有效附件时返回 `contentExpired: true` 的附件卡片，允许下载、持久化或删除现有附件；最后一个有效附件消失后卡片一并移除。

插件激活及每分钟清理到期数据和遗留文件，列表读取也清理到期记录。按 ID 的接口独立校验有效期。停用撤销路由与定时器，重新激活后先清理到期数据，有效和已持久化内容继续保留。

卡片渲染、复制与交互见 [UI 指南](UI_GUIDE.md#信息中转站)。

## Codex 转发

`openai-gateway` 是独立的管理员插件，依赖 `db / http / kernel`。网页管理使用管理员登录 Cookie，SDK 使用 `Authorization: Bearer <Drift 设备密钥>`。每把上游 Key 使用平台 SecretVault 和 APP_SECRET 加密后保存在 SQLite，与管理员配置的 Base URL 配对。功能更名保留插件 ID、设备密钥和下列 HTTP 路径。[用户接入与 Codex 安装脚本](../README.md#在开发机上接入-codex-转发)

| 方法和路径                                  | 行为                                                                                            |
| ------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `GET /api/admin/openai-gateway`             | 返回 `{configured, keys}`，包含本人设备的 ID、名称、显示前缀和签发时间                          |
| `PUT /api/admin/openai-gateway/config`      | 传 `{apiKey}`，保存或轮换当前管理员的默认 OpenAI 官方凭据，响应 `{ok:true}`                     |
| `GET /api/admin/openai-gateway/dashboard`   | 管理员本人转发调用的汇总与每日指标，`days` 可选 1、7、30、90，或提供 UTC 日期 `from` 和 `until` |
| `POST /api/admin/openai-gateway/keys`       | 传 `{name}` 和可选设备路由，以 HTTP 201 一次性返回 `{key}`，设备密钥只存摘要和显示前缀          |
| `DELETE /api/admin/openai-gateway/keys/:id` | 按当前管理员与密钥 ID 撤销，后续请求立即失效                                                    |
| `GET /api/openai/v1/drift/status`           | 校验设备与本地路由，返回 `deviceRef`、`upstreamRef` 和 `status`，不访问上游                     |
| `GET /api/openai/v1/models`                 | 合并该设备获准且可用的上游模型目录，应用模型筛选                                                |
| `POST /api/openai/v1/responses`             | 接收原生 Responses 请求，支持 JSON、SSE 和显式重放工具调用及结果                                |
| `POST /api/openai/v1/chat/completions`      | 接收原生 Chat Completions 请求，支持 JSON 和 SSE，流式请求向上游索取实际用量                    |

管理员池接口共用 `/api/admin/openai-gateway` 前缀。每个操作限当前管理员，网页只获取脱敏凭据。

| 子路径                                                    | 行为                                                                                            |
| --------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `GET /pool`                                               | 上游配置、设备绑定、组织余额与历史、按 Key 的当前账目 `accounts`                                |
| `POST /upstreams`、`PATCH /upstreams/:id`                 | 按 `name`、`baseUrl`、`apiKey` 添加上游，支持轮换、停用及调整模型、路由组、权重、月预算和重置日 |
| `POST /upstreams/:id/test`、`POST /upstreams/:id/recover` | 分别用于读取已保存上游的模型列表和手动恢复可调度状态                                            |
| `PATCH /keys/:id/route`                                   | 签发和修改均支持 `routeGroup`、`fixedUpstreamId`、`upstreamOrder`、`allowCustomUpstreams`       |
| `PUT /upstreams/:id/balance`                              | 未配置组织时保存独立起算余额 `balanceUsd`、可选毫秒时间戳 `confirmedAt`。金额传 `null` 停止跟踪 |
| `PUT /balances`                                           | 记录组织余额和确认时间，最新快照作为本地余额起点                                                |
| `GET /prices`、`PUT /prices`                              | 查看当前有效费率，按模型、层级、输入长度门槛保存本地价格版本                                    |
| `GET /reviews`、`POST /reviews/:id`                       | 兼容旧工具的管理员纠错接口，仅限本人费用不完整的终态尝试。自动计费不调用此接口                  |

创建时省略 `baseUrl` 和旧数据升级时均默认 `https://api.openai.com/v1`。服务器按规范化后的完整地址推导 `source`（`official` 或 `custom`），在 `upstreams`、`accounts` 及看板的 Key 报表返回。仅 `upstreams` 提供地址。详见[上游地址和授权](OPENAI_GATEWAY_KEY_POOL_DESIGN.md#上游地址和授权)。

`allowCustomUpstreams` 默认 `false`，仅自动均衡可设为 `true`，表示允许使用同组现有和未来的自定义服务。固定与顺序模式按显式选中的 ID 授权。签发设备时至少需要一个已启用、凭据可读且授权的上游。

正式站的公开静态脚本 `/install.sh` 为当前用户的 Codex CLI 配置转发。脚本在终端读取设备密钥，也可沿用已有 `codex-drift` 的正式站连接，成功请求模型列表后才写入配置。设置页和设备密钥签发弹窗提供同一条命令。自建站点继续按本站地址生成独立启动器。只检查连接可用 `--check`、`--check-drift` 或 `--check-key`，见[终端接入检查](../README.md#检查开发机接入)。

公开静态文件 `/export-cc-switch.sh` 在设备上读取已有的 `codex-drift` 连接，只在本机生成含设备凭据的 CC Switch 导入文件。

每次请求重新校验设备密钥、签发人当前管理员身份和启用状态。模型 ID、工具能力、图像输入和模型额度由上游项目校验。本站聊天、模型管理的来源、授权与窗口设置仅用于站内功能。

上游可设 `monthlyBudgetUsd`、`resetDay`（1–31 日，北京时间零点，短月取末日）与 `budgetMode`（`metered` 按预估切换、`enforce` 严格限额、`warn` 仅提醒）。`resetDay: null` 沿用 UTC 自然月和欠费后手动恢复。`accounts` 和看板 Key 提供 `cycleStartedAt`、`nextResetAt` 毫秒时间戳，原 `month*` 字段按该周期汇总。组织余额和暂停策略跨周期有效。

升级保留设备密钥和原路由。设备的 `upstreamOrder` 是同组上游 ID 的有序列表，至多 100 个且不得重复。非空时 `fixedUpstreamId` 必须为 `null`，只允许列出的上游，按顺序逐一选择。取消顺序并恢复组内自动均衡时须显式传 `upstreamOrder: []` 和 `fixedUpstreamId: null`。固定上游不跨 Key。自动均衡复用会话和子代理绑定。所有模式都须通过加密历史来源校验和预算检查。生成前遇到明确配额拒绝且未交付响应时可按授权依次切换，每把 Key 最多尝试一次。[密钥池与本地账本](OPENAI_GATEWAY_KEY_POOL_DESIGN.md)

网关强制 `store: false`，由客户端在工具续接和恢复会话时提交历史。Responses 按原字段和顺序转发消息、工具调用及结果，也识别 Codex 的代理消息（内联文本或密文）、携带密文的压缩历史、内联图片结果、推理设置更新和压缩触发项。工具可来自顶层声明、`additional_tools` 或客户端工具搜索的结果；使用 Responses Lite 时，网关仅向 OpenAI 官方传递 CLI 发送的固定格式标志。图片生成工具可使用内联蒙版。实际可用能力取决于 CLI、模型与上游服务。

项目文件 ID、已存储的历史引用（如 `item_reference`、`previous_response_id`）、后台任务、远端容器和文件检索超出当前转发范围。普通消息与结果可带标识符，所需内容仍须随请求发送。读取本地文件等操作在开发机执行。网关校验返回 HTTP 400，`error.code` 区分不支持的条目（`unsupported_item_type`）、缺字段的历史（`invalid_replay_item`）、存储引用（`stored_reference_not_supported`）等原因，`error.param` 指明位置，例如 `input[2].encrypted_content`。错误不会回显输入正文或密文。网关只记录出站请求用量、状态及归属，不创建站内对话或保存提示词、回答正文。

并发按签发管理员合计，网关与网页聊天分别计数，均读取 `MAX_CONCURRENT_CHATS`（默认 5）。达到上限返回 429。上游连续 10 分钟无进展或单次转发达到 60 分钟会超时，客户端断开、停用插件或服务关闭会取消进行中的上游请求。每次出站生成各记一条用量。数据库沿用 `[OpenAI Gateway] 模型名`，用量页显示 `[Codex 转发] 模型名`，按上游最新累计值记录，缺失字段保留 NULL。

### 转发看板指标

`pool.billing` 按出站时段给出终态尝试的已记美元合计 `costUsd` 和计费不完整笔数 `unreviewedCalls`（沿用旧字段名，无审核要求）。没有可确认金额时为 `null`。本期在途预留 `reservedUsd` 与终态未覆盖的参考值 `uncertainUsd` 分开，`pendingCalls` 显示全部在途数。`pool.organizations` 按出站组织分组，缺失组织的记录在 API 中以空串单列，页面按各自 Key 展示。`pool.keys` 同时提供区间、本期、累计费用和可用预算。`pool.incompleteReasons` 按上游和原因汇总区间缺口。[本地账本](OPENAI_GATEWAY_KEY_POOL_DESIGN.md#费用预留和余额)

`pool.deviceActivity` 包含本人仍有效的全部设备、当前绑定、区间与累计用量、最近实际出站、检查、模型列表和本地拦截。`pool.recentAttempts` 每把上游最多返回最近 5 条尝试，含在途，独立于时间筛选。响应头 `X-Drift-Request-Id` 对应同一设备请求的 `requestId`，切换上游时共用该编号。设备自检返回设备 UUID 的前 8 个字符、固定上游的同长度编号（其他模式为 `null`）与粗略的本地可用状态。主备顺序另返回 `routeMode: "ordered"`，不暴露候选列表。`ready` 不保证特定模型或请求可用。

看板按出站日期（UTC，旧版缺少出站时间时按完成日期）展示所选时段及逐日数据，仅计当前管理员实际发往已授权上游、已有终态的生成请求。模型列表请求不参与统计。鉴权失败和本地并发拦截在出站前结束，上游拒绝的生成请求计入失败。每次出站调用单独计数，同一次 Codex 工具交互可能产生多次调用。

| 指标         | 口径                                                                                                                                          |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------------------- |
| 缓存命中率   | 在同时上报有效输入和缓存用量的请求中，缓存输入 Token 之和除以输入 Token 之和。上游报告 0 时计入样本，字段缺失或缓存数超过输入数时跳过该样本。 |
| 调用成功率   | 成功调用数除以成功、失败和取消调用的总数。                                                                                                    |
| 平均返回时间 | 有耗时记录的成功请求，从网关发起上游请求至完整 JSON 或流式终止事件的平均毫秒数。                                                              |
| Token 消耗   | 分别合计实际上报的输入、输出和总 Token。缓存输入已包含在输入中，每个字段完全没有上报时保留空值。                                              |

网关用量与 `openai_gateway_metrics` 在同一个 SQLite 事务写入。升级时通过旧版的模型名前缀关联已有网关记录，保留其状态和用量，缓存与耗时留空。看板响应包含样本数；没有样本或分母为零时，对应比率与均值返回 `null`。响应的 `pool` 同时提供每把上游的尝试、命中请求率、费用覆盖、当前余量以及设备请求最终成功、切换原因和历史未归属数量。

## 添加模型 Adapter

实际契约在 [`src/adapters/registry.ts`](../src/adapters/registry.ts)：

```ts
interface ModelAdapter {
  embed?(
    connection: ProviderConnection,
    model: string,
    inputs: string[],
    signal: AbortSignal,
    dimensions?: number,
  ): Promise<EmbeddingResult>;
  discover(connection: ProviderConnection): Promise<string[]>;
  generate(
    connection: ProviderConnection,
    model: string,
    messages: ProviderMessage[],
    signal: AbortSignal,
    effort?: ReasoningEffort,
  ): AsyncIterable<ProviderEvent>;
}
```

`ProviderEvent` 是 `{ type: 'text', text }` 或 `{ type: 'usage', usage: { input, output, total } }`；相关类型均从该契约文件导入，`ReasoningEffort` 来自共享 DTO。Adapter 必须处理取消、协议错误、流结束及真实用量，不能将无 usage 伪造成零。

Embedding 使用非流式可选 `embed`，结果为 `{ vectors: number[][], dimensions: number, usage: EmbeddingUsage | null }`，其中 usage 的三个字段分别允许 null。OpenAI-compatible 在 Responses 来源下调用 `/embeddings`，发送 `encoding_format: 'float'`，仅在指定时发送 dimensions；Anthropic / Jev 不支持。协议依据 [OpenAI Embeddings API](https://developers.openai.com/api/reference/resources/embeddings/methods/create)。`ModelsService.embed(user, modelId, inputs, signal, options?)` 托管逐调用授权、数量 / index / 有限 float32 数值 / 非零 / 维度校验与 SQLite 用量写入；策略和插件不要绕过该入口。输入为 1–128 个非空字符串，每条最多 100000 字符、合计最多 512000 字符，维度为 1–16000。可选 options 含 `expectedDimensions`（锁定既有向量空间）、`dimensions`（不得与模型已配置维度冲突）和固定业务 `purpose` 标签。

模型级 `kind: 'llm' | 'jev' | 'embedding' | 'image'` 独立保存；旧模型迁移时从 Jev 来源初始化类型。`embeddingDimensions` 是配置维度，`validatedDimensions` 是最近成功验证的维度，未指定 / 未验证为 null。`GET /api/models` 默认只返回可用 LLM，可显式查询 `kind=embedding / jev / image / all`。管理员模型创建 / 修改接口支持 kind 和 embeddingDimensions，Embedding / image 不具备 vision / toolCalling，也不进入聊天默认选择。改维度或来源配置清空旧验证值，记忆索引重建见 [Memory API](MEMORY_API.md#向量索引)。

管理员通过 `POST /api/admin/models` 或 `PATCH /api/admin/models/:id` 为具体 LLM 配置 Token 限额。一个来源下的不同模型可以使用不同的值，包括 1,000,000 Token 的窗口。配置以该来源实际开放的容量为准。两个字段均可独立留空，已有模型升级后均为空。PATCH 省略字段沿用已保存值，显式传 `null` 可清除该项。模型改为 Jev、Embedding 或 Image 时清空限额。

| 模型字段              | 含义与约束                                                                                 |
| --------------------- | ------------------------------------------------------------------------------------------ |
| `contextWindowTokens` | 总窗口，输入与预留输出共用，最小为 2。留空时跳过模型窗口预检。                             |
| `maxOutputTokens`     | 单次生成的输出上限，最小为 1。两个字段都有值时须小于总窗口。留空时沿用来源协议的输出策略。 |

普通生成和每轮工具调用使用同一份模型配置。服务端先通过 `ModelsService.authorize(user, modelId, kind)` 按 ID 复核模型状态和类型。与模型目录共用的查询同时读取账号当前的启用状态、角色和模型授权，运行期间停用账号、降级或撤权在下次调用时生效。将模型传给 `ModelsService.connection(model)` 可取得来源与限额。来源级目录探测使用来源 ID。输出上限映射至 Responses 的 `max_output_tokens`、Messages 的 `max_tokens` 或 Gemini 的 `generation_config.max_output_tokens`。上下文估算、预留空间及历史压缩见 [上下文管理](CONTEXT_MANAGER.md)。

在 Cordis scope 中通过 `ctx.effect(() => ctx.adapters.register(id, adapter))` 注册。`ModelsService.adapter(apiMode)` 将 `responses` 路由到 `openai-compatible`，其他协议使用同名 Adapter，分别为 `anthropic-messages`、`gemini-interactions` 和 `jev`。来源表保留 `api_mode`，新来源默认 Responses。旧 Chat Completions 来源的迁移见下文。

Gemini Interactions 通过 `x-goog-api-key` 鉴权，以分页 `GET /models` 探测，以 `POST /interactions?alt=sse` 生成。请求使用 `store: false` 并由站内构造 `input` 历史。工具续接保留模型步骤及签名，按调用 ID 添加 `function_result`。思考摘要与签名留在供应商协议数据中。用量采用 Google 累计上报，输出栏合计已上报的正文与思考 Token，总量直接使用 `total_tokens`。此模式接入 LLM 的文本、图片输入及工具调用。 [Google API 参考](https://aistudio.google.com/api-reference/interactions-api/create-interaction)

升级时，平台在同一 SQLite 事务中将历史 `chat-completions` 来源转换为 `responses`，暂停并标记其中原本已启用的 LLM。管理员在「模型与接入」核对来源，可以选择支持的文本协议，测试具体模型，再手动启用。迁移保留模型 ID、授权、排序和历史用量；Embedding 和图片模型继续使用各自的专用端点。新建、编辑和草稿探测均拒绝显式传入旧文本协议。独立的 [Codex 转发](#codex-转发) 面向外部 SDK，其 HTTP 接口独立于此处的 Harness。

新增协议时同步共享 `ApiMode` / `apiModeLabels`、provider Zod、管理表单、ModelsService 映射与注册；已有协议值保持兼容。聊天、连通性测试、探测都传入来源的 apiMode，不在调用点硬编码 Adapter ID。如果未来协议需要独立于来源的 Adapter ID，再设计相应迁移。

思考档位是 `none / low / medium / high / xhigh / max`。None 省略上游字段。Responses 使用 `reasoning.effort`，Anthropic 使用 adaptive thinking 和 `output_config.effort`，两者原样传递 `max`。Gemini 使用 `generation_config.thinking_level`，Max 在出站前报告不支持。聊天提交与管理员连通性测试共用档位校验和请求构造。协议转换放在 Adapter 层，聊天页面只提交统一 DTO。思考增量保留在协议续接中，协议错误由用户显式重试。

普通生成和工具调用在选择 Max 时检查上游 HTTP 400 / 422 的参数错误及 SSE 错误事件。HTTP 错误体最多检查 32 KiB，不持久化或返回原始错误；仅明确拒绝 effort 参数 / Max 值时生成固定安全提示，引导用户调低强度后显式重试。无关参数、鉴权、超时、过载等继续使用原有错误提示，不推断模型不支持 Max。已上报用量在流错误前交付并保留，不自动降级或追加请求。协议与错误回归见 `tests/reasoning-effort.test.ts`。

用量计数必须来自供应商，累计 usage 以最新值替换，不将多次事件重复相加。`TokenUsage` 是共享 `MessageUsage` 的类型别名。新增或变更计数方式时同时验证统计页、消息历史及 SSE done 的一致性。参考 `tests/anthropic-adapter.test.ts`（图片、认证、分页、六档思考、缓存计数、缺失/零用量、失败及取消）与 `tests/models-iteration.test.ts`（权限、迁移、顺序、来源链接及消息用量）。

## 来源探测与模型连通性测试

已授权模型列表 `GET /api/models` 带来源的 `apiMode`、能力与限额。Responses 的 [GPT-6.3 Astra 预设](../README.md#内容与模型设置) 只更改表单草稿。管理员仍须保存白名单配置并按用户授权，探测和测试各走原有接口。

- 已保存来源会在服务启动、添加或编辑时即时检查。周期检测使用 `nextSourceProbeDelay` 按中国时间（UTC+8）每天 08:00、10:00、12:00、14:00、16:00、18:00 调用 `ModelsService.adapter(apiMode).discover`，夜间暂停；按固定时刻调度，与服务器本地时区及重启时间无关。管理员来源页每 30 秒刷新绿 / 红状态和检查时间。该后台检查不发送聊天请求、不产生 Token 用量，也不保存模型列表；红灯表示来源的模型列表接口不可用，不能代替具体模型的生成测试。服务重启后先显示待检查 / 检查中，状态仅存进程内；更换配置时忽略旧检查的迟到结果。
- `POST /admin/providers/discover` 接收未保存的 `{ baseUrl, apiMode, apiKey?, id? }`。编辑来源时，省略 apiKey 会沿用 id 对应的已存密钥；显式空字符串表示免鉴权。只调用 Adapter.discover，不写来源、白名单或用量。现有来源也可调用 `POST /admin/providers/:id/discover`。
- `POST /api/admin/models/:id/test` 仅供管理员手动调用。请求体允许两个可选字段，`mode` 为 `text`（默认）或 `tools`，`reasoningEffort` 默认为 `none`。服务端使用已保存的模型、来源、协议与限额，管理员可以在模型启用前完成验收。
- `mode: "tools"` 适用于已保存且声明 `toolCalling` 的 LLM。两轮沿用 Harness 默认的 Auto 工具选择。首轮要求模型准确调用一次 `read_probe({name: "probe.txt"})`，服务端用临时内存工具返回随机验证码。第二轮通过原协议回传工具结果，检查助手正文是否引用该码。每轮发起前复核管理员权限与模型配置，合计限时 60 秒，任一轮失败即结束。本地上下文预检拒绝的轮次显示为未发起，不生成用量行。已发起 HTTP 请求后发生断流、超时或连接失败，保留该次尝试和已上报用量，缺失为 NULL，结束探测。每轮独立计量，`toolRounds` 按顺序返回已发起的轮次。只有已尝试的各轮均上报用量时才合计；诊断日志展示最近一轮。测试结果供管理员判断模型适用性，工具能力开关仍由管理员保存。
- `features/models/connection-test.ts` 对 LLM 调用与聊天相同的 generate 流，对 Jev 调用原生 decide，单次简短请求，60 秒截止。DTO `ModelConnectionTest` 包含 ok、model、apiMode、reasoningEffort、firstTextMs（未收到则 null）、latencyMs、textChunks、usage、可选脱敏 error 与 diagnostics（请求、HTTP 响应、模型输出、错误、截断标志）。已有有效用量在后续失败时保留，累计值取最新。
- Embedding 测试通过同文件的 `testEmbeddingConnection` 发送一条固定短文本；额外返回 kind、configuredDimensions、actualDimensions、dimensionsMatch。自动维度的 dimensionsMatch 为 null，成功时实际维度仍保存；配置不匹配、无效或零向量判失败，已上报用量仍保留。管理页显示配置 / 实际维度、校验、耗时和逐字段 Token；不把缺失 output_tokens 补成零。
- 显式管理员测试才创建 `ProviderDiagnostics`，通过 `ProviderConnection.diagnostics` 与 `providerFetch` 观察实际适配器请求和已消费的响应字节，不使用第二次请求或全局 fetch 拦截。请求、响应和输出各保留最多 32,768 字符；已知密钥、URL 凭据 / 查询值和敏感字段脱敏，响应头只保留类型、请求 ID 和重试提示。普通聊天仍不暴露原始上游错误。日志只返回当前管理员浏览器，不写数据库 / 控制台；HTML、非 JSON、半截流、超时也保留已获得的诊断信息。
- API 校验 / 权限错误使用 HTTP 错误码。诊断完成后返回 HTTP 200，客户端根据 `ok` 显示测试结果。文本连接测试要求收到可显示的正文，工具测试要求完成两轮协议。用量归入发起测试的管理员，独立于聊天，不保存测试文本。
- 前端来源表单探测后展示列表，保存成功再打开白名单添加弹窗。输入地址、密钥或协议变化即清除过期结果；取消不能保存配置或自动添加模型。

`tests/streaming-latency.test.ts` 使用受控流在结束帧发送前验证首个文字已转发，同时覆盖拆分 UTF-8 / SSE 边界。集成测试使用本地模拟供应商覆盖草稿探测不写库、权限、失败用量与思考参数。Gemini 另有 `tests/gemini-interactions.test.ts` 覆盖签名续接、图片输入和上下文预算。

### 工作区能力的设置页

一个 feature 同时有工作区页面和设置页时，在同一条 `ClientFeature` 注册中保留 `placement: 'workspace'` 与 `component`，增加可选 `settingsComponent: ComponentType`。Shell 将其加入设置目录，`#/settings/<id>` 渲染该组件，普通 `#/<id>` 仍渲染工作区组件；无需重复 manifest、feature 实例或导航。停用、权限过滤继续使用同一个 manifest。参考 Skill 库的 `PromptsPage` / `PromptsSettings`，以及 Memory 的记忆工作区 / 策略设置；Memory 子路由 `#/memory/pending` 聚合待纳入，不新增 Kernel 实例或全局状态系统。

## 注册托管的 LLM 能力

新增能力仍是普通 feature，manifest 声明 `capability: true`，由 server / client 两个入口显式注册。核心 `extensions` 提供能力目录、用户模式、管理员 Auto 策略与辅助调用记录。能力插件不直接接入 chat；参考 [`search/server.ts`](../src/features/search/server.ts)：

1. 在 server 的 inject 中声明 extensions，以及实际使用的其他服务。
2. 在 `ctx.effect` 中调用 `ctx.extensions.register(definition)` 并返回 disposer。
3. definition 提供 id、name、description、icon（globe / puzzle）、settingsId、ready、英文 decisionInstructions 和异步 execute。
4. execute 接收 `ExtensionScope`，使用 `scope.llm(stage, prompt, zodSchema)` 生成并校验 JSON；使用 `scope.track(stage, modelName, work)` 记录其他上游调用。必须传递 `scope.signal`，不得另配辅助模型凭据或自行绕过授权。通过 `run` 与 `update()` 保存查询、来源及状态，返回追加给最终回答的上下文。
5. capability 的 client 使用 `placement: 'settings'` 与 `settingsParent: 'extensions'` 注册自己的设置页，由托管页链接访问，不新增 Shell 导航。服务端配置路由必须 requireAdmin。

Search 的 Auto 判断指令按顺序要求：用户明确禁止联网时关闭；明确要求联网搜索或核实外部事实时开启；回答需要当前 / 易变事实、对话中未提供的外部资料或推荐所需的最新信息时开启；其余稳定知识、问候及仅凭已提供材料即可完成的分析、代码检查、改写、翻译和创作关闭。翻译或创作包含前述检索需求时仍开启。中英文口语中的“看看 / 查一下 / check / look at”需结合对象和上下文判断，不单凭词语触发，也不因联网可能补充背景而开启。这些是模型判断指令，不是程序强制规则；LLM + Jev 的英文预处理要求保留联网意愿、材料是否已提供及追问指代，实际判断仍受模型、摘要及辅助输入预算限制。此标准仅适用于 Auto。

`ExtensionsService.prepare` 可选第六参含 `contextMessages`、`hasHistorySummary`、`queryContext` 和 `progress`：contextMessages 用于提供压缩后的历史与未注入私人参考块的当前提问，hasHistorySummary 标明首条为历史摘要，progress 只刷新活动计时。返回消息保留原请求内容并追加成功能力的结果。`ExtensionRun.fallback?: 'skip'` 表示 Auto 运行失败后跳过，该能力保留 error 和真实调用记录；字段随现有 JSON 检查点持久化并通过 SSE / snapshot / done 返回，无须表迁移。输入预算、超时、降级与 On / 停止边界以 [拓展核心](ARCHITECTURE.md#llm-拓展能力核心) 为准。

当前接口：

| API                                 | 权限与内容                                                                                                                   |
| ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `GET /extensions`                   | 当前用户的模式和活动能力可用性；不返回密钥或管理员模型选择                                                                   |
| `PATCH /extensions/preferences`     | 当前用户单项更新 `{ id, mode }`，保留其他能力选择；兼容整组 `{ modes: { [id]: 'auto' / 'on' / 'off' } }`，返回保存后的 modes |
| `GET /admin/extensions`             | 管理员读取活动托管能力和 policy                                                                                              |
| `PATCH /admin/extensions/:id`       | 管理员写 `{ enabled, strategy: 'llm' / 'llm-jev', llmModelId: UUID / null, decisionModelId: UUID / null }`                   |
| `GET /admin/search`                 | 管理员读取 baseUrl、hasKey、maxQueries、maxResults                                                                           |
| `PATCH /admin/search`               | 管理员写检索配置；省略 apiKey 保留，空字符串清除                                                                             |
| `GET /models?kind=all` / `kind=jev` | 在原有已启用、已授权范围内列出全部类型 / 仅 Jev，默认 kind=llm                                                               |

`POST /conversations/:id/messages` 新增可选 `extensions` 模式快照，省略等同全部 Off。幂等仍使用 requestId，重复提交不会重复搜索。SSE 新增 `{ type: 'extensions', messageId, extensions: ExtensionRun[] }`，重连必须沿用完整 snapshot 替换，不能把查询或用量重复追加。

`ModelAdapter.decide` 为可选的决策接口，输入 state + instructions，产出 usage 或 `{ type: 'decision', enabled }`。Jev 的 `generate` 明确拒绝聊天；discover 使用 TypeSafe `models[].name`，decide 使用 `/systemone`，管理员连通性测试使用英文 state / Choice 验证有效决策而非伪造文本片段。401 明确提示鉴权失败，并在诊断日志中保留脱敏后的上游错误；不把语言支持问题混同为鉴权失败。协议依据 [TypeSafe API](https://docs.typesafe.ai/api)、[模型列表](https://docs.typesafe.ai/models)；检索依据 [Perplexity Search](https://docs.perplexity.ai/api-reference/search-post)。

检索流程参考 [Open WebUI 的查询生成与搜索预处理](https://github.com/open-webui/open-webui/blob/main/backend/open_webui/utils/middleware.py) 的阶段划分，没有复制其运行时。失败、权限与用量边界见 [架构](ARCHITECTURE.md#llm-拓展能力核心)。

## 聊天提交与并发

新会话初始化专用工作区，`GET /api/conversations/:id` 和 SSE snapshot 的 `harness` 标识区分运行范围。历史会话提交新消息返回 409。新会话提交持久保存请求指纹；同一 requestId 改变参数或重新提交已被替换的回答也返回 409。工作区版本、显式授权及继续执行、运行中的补充 API、SSE 状态详见[对话 Harness](HARNESS.md#http-契约)。开发新的聊天工具请复用已有 conversationTools，模型可请求访问，批准和发布只能由经认证的用户操作。

`chat.createChatFeature(config.maxConcurrentChats)` 在服务端装配时绑定每用户活动回复上限，默认 5；环境变量配置见 [README](../README.md#聊天并发与再次生成)。每对话仍只允许一个活动回复，满额返回 409；不排队，重复 requestId 仍返回原 messageId。任务释放、订阅与重启边界以 [生成任务](ARCHITECTURE.md#生成任务与浏览器订阅) 为主要说明。

`POST /api/conversations/:id/messages` 的可选 `replaceLastMessageId` 指向本人对话最后一个 user 消息，需搭配新的 requestId，允许替换已完成、失败或已停止的末条 assistant。输入继续使用 modelId、reasoningEffort、content、images、skills、extensions、productionMode 与可选的 [harnessMode](HARNESS.md#本轮模式)；换模型重新执行授权、图片与工具能力检查。替换保留 user ID 和旧用量，创建新 assistant ID；旧问答不进入本次模型上下文，不增加重复提问。产物模式保留原提问的值，既有产物按原保留期与权限管理；新会话工作区文档单独管理版本。

## 对话分组 API

分组路由由 chat 的 `groups-server.ts` 注册到现有 router，沿用 `requireUser`、数据库生命周期和统一错误处理，无新增 feature / 全局服务。

| 接口                                  | 输入 / 返回                                                                                          |
| ------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `GET /api/conversation-groups`        | 返回当前账户的 `{ id, name, icon, colorSlot }[]`                                                     |
| `POST /api/conversation-groups`       | `name` 必填（trim 后 1–60 字符）；`icon` 默认 `folder`；`colorSlot` 默认 null，返回创建的分组（201） |
| `PATCH /api/conversation-groups/:id`  | 部分修改 `name`、`icon`、`colorSlot`，至少一个字段                                                   |
| `DELETE /api/conversation-groups/:id` | 仅删除当前账户的分组，将原成员的 `groupId` 置 null，保留对话 / 消息                                  |
| `POST /api/conversations`             | 增加可选 `groupId: UUID \| null`，省略为 null；传入时验证当前账户拥有目标分组                        |
| `PATCH /api/conversations/:id`        | 增加可选 `groupId`，null 移出分组，可与 title 同时修改；保留旧 colorSlot 输入兼容                    |
| `GET /api/conversations`              | 每项增加 `groupId: string \| null`；按更新时间降序返回全部私人对话                                   |

`icon` 为 `folder / book / code / briefcase / sparkles` 或一个 emoji 字素（最长 32 个 UTF-16 code units，支持肤色、旗帜与 ZWJ 组合），以共享 `groups.ts` 验证；`colorSlot` 为 null 或 0–63 整数。跨账户分组 / 对话返回 404，未登录返回 401，输入错误返回 400。分组整理同一账户的对话。新会话移组后重新校验文件可见范围，已发布项目条目留在原项目。历史三层记忆仍归原分组。

## Skill 库 API

领域 DTO 在 `features/skills/types.ts`，存储与输入校验在同目录 store.ts，管理插件仍由 `features/prompts/server.ts` 注册。所有接口使用当前账户，不提供管理员读取他人技能的通道。

| API                                    | 输入与行为                                                                                                               |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `GET /api/skills?q=...`                | 摘要列表：id/name/title/description/tags/colorSlot/version/fileCount；q 匹配标题、简介、正文及标签，不返回正文和参考文件 |
| `GET /api/skills/:id?version=N`        | 当前或指定版本的完整指令与 files；跨用户、已删除或缺失版本返回 404                                                       |
| `POST /api/skills`                     | title/content 必填；description/tags/files 可选；生成稳定 name 和 v1，返回完整 Skill                                     |
| `PATCH /api/skills/:id`                | 部分修改内容，至少一个字段；可带 version 做乐观并发校验，过期返回 409；生成新版本，不修改已有版本                        |
| `PATCH /api/skills/:id/color`          | 修改 colorSlot（null 或 0–63），不产生指令版本                                                                           |
| `DELETE /api/skills/:id`               | 归档技能，保留历史消息、版本数据和加载记录；不再允许使用或读取                                                           |
| `GET/PATCH /api/skills/preferences`    | 当前账户 summaryModelId；保存时验证模型启用、类型和授权                                                                  |
| `POST /api/skills/description`         | 接受 title/content，通过已保存模型生成简介草稿与真实 usage，不保存 Skill                                                 |
| `GET /api/conversations/:id/skills`    | 当前用户对话的已保存持续选择，含 id/version/title/scope                                                                  |
| `POST /api/conversations/:id/messages` | 增加可选 skills 数组，每项 id/version/scope；scope 默认 conversation，也可 turn；省略继承，空数组清空                    |

`/api/prompts` 保留旧列表字段和旧写入返回值，其 CRUD、颜色与简介接口统一代理到版本化 Skill 存储。旧调用者不需迁移 ID；新客户端仅使用 /skills。feature ID 仍为 prompts，用于保留启停设置及旧路由，不代表存在第二个提示词库。

主指令最长 20000 字符，标题 80、简介 160；标签最多 8 个、每个 24 字符，大小写无关去重。最多 16 个参考文件，每个 40000 字符，正文与参考内容合计 200000 字符。仅接受 references/ 或 assets/ 下的 md/txt/json/csv 相对路径，拒绝绝对路径、空路径段、点路径段及重复路径。

每轮最多选择 8 个 Skill；主文档与引用片段累计最多 80000 个 UTF-16 字符。模型读工具为 `skills_read({skillId,path,offset,limit})`，单次 limit 为 1–12000，与其他聊天工具共用最多 16 次调用。单独使用 Skill 最多 8 次模型请求；交付计划可在同一调用预算内扩展请求轮数，见 [产物契约](LLM_PRODUCTION.md#接入与任务)。返回 content、totalCharacters 和 nextOffset；同样的技能/路径/offset/limit 重复读取终止本轮。首次主文档载入和工具读取均记录具体版本与范围。

`ModelsService` 返回 toolCalling 布尔能力；管理员创建模型时可设置，修改时省略保留旧值。Jev 不支持此能力。旧模型默认 false，不进行付费自动探测；支持 Responses、Anthropic Messages 和 Gemini Interactions 的工具映射，但具体兼容供应商仍需支持对应协议。

Adapter 的 generate 保持文本/用量接口；可选 generateTurn 接受 tools 和本轮 steps，返回 text、usage 以及最终 turn（calls＋不透明 continuation）。只在完整协议结束后执行工具，不执行半截 JSON。Responses 推理项和 Anthropic 签名块必须原样续传，不发送到浏览器。协议依据：[OpenAI Function calling](https://developers.openai.com/api/docs/guides/function-calling)、[Responses 状态](https://developers.openai.com/api/docs/guides/migrate-to-responses)、[Anthropic 工具结果](https://platform.claude.com/docs/en/agents-and-tools/tool-use/handle-tool-calls)。

简介仍由 `ExtensionsService.registerUtility('prompt-description', 'Skill 简介')` 托管，逐调用验证当前用户模型权限，Adapter.generate 的思考程度 none，记录真实用量。输出最多读取 4000 字符，返回压缩至 160 字符的纯文本草稿；每用户一个活动简介请求，60 秒超时；关闭编辑窗口、插件卸载或关机取消。模型偏好私有，生成不加入聊天 Auto/On/Off 目录，也不隐式修改卡片。

## 对话 context-manager

Memory 插件通过 `extensions.registerMemoryProvider` 接入，提供 prepare / complete / invalidate / removeScope / applied；基础 chat 不注入可停用的 MemoryManager。回复旁的 Remember it 使用本人已完成消息 ID 调用私有 API，LLM 只生成带原文证据的摘要预览；用户选择当前分组 / 长期确认后保存，长期仍须管理页显式纳入。所有策略及直接创建路径都受 Manager 的待纳入、来源、版本与权限校验约束；纳入 / 候选批准不能注册为模型工具。

独立 PostgreSQL/pgvector 的三层记忆、默认 LLM + Prompt 策略、Remember 预览 / 确认、纳入 / 撤出、来源回溯 API、模型和索引配置详见 [Memory API](MEMORY_API.md)，构建期策略与专属设置 UI 的双注册见 [Memory Agent 指南](MEMORY_AGENTS.md)。平台 SQLite 的集中迁移规则不适用于 Memory 的独立 PostgreSQL 表，后者由 `kernel/memory-database.ts` 初始化迁移；专属 schema / 扩展由管理员准备，迁移 CLI、连接恢复、独立数据库健康接口和共享 Compose 接入见 [Memory 数据库](MEMORY_DATABASE.md)。

自动压缩、轨迹节点摘要、完整设置与手动重试 API 以 [上下文管理指南](CONTEXT_MANAGER.md) 为主要说明。

请求观察的 `memoryRanges` 和 `currentOffset` 以每次实际请求为基准，工具说明或交付要求前插后同步平移，详见 [请求元数据契约](CONTEXT_MANAGER.md#开发契约与验证)。

`context-manager` 是可停用的普通插件，页面位于设置；每轮回复的查看入口由聊天页接入。插件向 `extensions` 核心注册 `ContextObserver`，契约位于 [`context-observer.ts`](../src/features/extensions/context-observer.ts)：`begin` 接收当前用户、本轮 ID、被替换轮次、历史和当前输入，返回 `request` / `finish` recorder。`request` 观察每次回答模型请求的消息、工具定义、续接中的可见助手正文与调用 / 结果，`finish` 保存回复、状态、错误与实际用量。观察器只记录，不修改模型输入；压缩使用另行注册的 `ContextProcessor`，chat 不注入 context-manager 服务。

快照按本轮助手消息 ID 保存，编辑末问或重试生成新的快照并保留替换关联。带旧 Memory 元数据的快照展示五个部分：System prompt、长期记忆、分组记忆、Session 记忆、当前 prompt；旧快照兼容原四分区。Session 部分包含最近一次回答模型请求实际发送的历史、Skill 主指令 / 读取结果、Search 上下文和工具定义；当前 prompt 单独呈现。`requestCount` 为去重后的回答模型请求数；为 0 时仍是尚未发送的输入。新 Harness 的工作区参考和工具读取结果按权限另行处理，观察器不会另存可绕过撤权的正文副本。当前聊天没有系统消息，System 明确为空。历史 Memory provider 的范围元数据将实际注入正文分入长期 / 分组 / Session，不能靠字符串猜测、重复计入当前 prompt 或把 Skill / 记忆的用户级指令标成 system。图片只保存名称、大小等元数据，协议不透明推理与供应商凭据不进入快照。快照持久化的统计仍为 UTF-16 字符数、UTF-8 文本字节数和图片数量；真实 Token 沿用上游上报值。

抽屉的「上下文字符分布」直接读取快照各分区已有的 `characters`，以各分区之和为总量和占比分母，无需分词器、Worker、新 API、数据库字段或模型调用，已有快照同样适用。计数沿用 UTF-16 字符口径（JavaScript 字符串长度），包含空格、换行以及快照中已捕获的工具定义、结果和续接可见正文；补充平面字符（如部分 emoji）计为 2，空字符串计为 0。图片、消息角色与协议序列化开销、供应商不透明推理不计入；快照中的条目标签与图片元数据不作为正文统计。没有文本时显示 0 与空图，不虚构占比。图表描述所选快照最近一次请求的输入文本（`requestCount` 为 0 时为待发送输入），不含回答输出，也不累加本轮多次请求；字符数量不换算为 Token，不覆盖供应商上报或充当计费数据。图表与交互见 [UI 指南](UI_GUIDE.md#上下文抽屉与交接)。

| API                                                           | 输入与行为                                                                                                       |
| ------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `GET/PATCH /api/context-manager/preferences`                  | 当前账户的交接 / 压缩 / 轨迹摘要设置；部分合并，模型和预算校验见上下文管理指南                                   |
| `GET /api/context-manager/conversations/:id/turns`            | 当前账户对话的已捕获轮次摘要，包含状态、模型、数量统计与替换关联                                                 |
| `GET /api/context-manager/conversations/:id/turns/:messageId` | 指定轮次的分区上下文、回复、错误与数量统计；未捕获的历史轮次不事后重建                                           |
| `POST /api/context-manager/conversations/:id/handoff`         | `{ messageId, modelId? }`，只使用截至指定轮次的证据生成 Markdown；模型省略时使用当前账户偏好，返回文本与真实用量 |

所有接口由 `requireUser` 保护，同时检查对话和账户归属；管理员不能读取他人快照。对话删除级联清理记录。停用撤销 API、停止新轮次捕获并取消交接、压缩与轨迹摘要调用，已有聊天和已接收的 recorder 仍可完成；重新启用保留数据，并按持久化消息状态整理未完成记录。

Hand-off 使用 `registerUtility` 托管的显式辅助调用，不加入聊天 Auto / On / Off 菜单。该接口可选第三个参数 `{ maxCharacters, timeoutMs }`，缺省仍为 4000 / 60000；hand-off 使用 32000 字符输出上限与 120000ms 超时。完整交接输入超过 240000 个 UTF-16 字符时明确拒绝，不静默丢弃历史。模型逐次执行当前账户授权，真实用量计入统计；历史文本仅作待总结证据，指令要求交接用户意图变化、进度、后续方向、文档资料与不确定事项。输出只返回浏览器，供复制或下载 Markdown；关闭抽屉、切换选中轮次、插件停用或服务关闭会取消尚未完成的辅助调用，不停止原聊天。

## 产物与聊天工具注册

规划与审阅由服务端设置 `readOnly`。只读模式只允许 provider 在 `readOnlyTools` 中显式声明且本轮 `tools()` 实际返回的工具。生成声明与执行时都核对权限，跳过交付要求和默认写入指令。Skill 文档读取仍走本轮会话及版本限制。[模式与补充处理](HARNESS.md#本轮模式)

`llm-production` 为 Core，服务端和客户端仍显式双注册。`ctx.extensions.registerConversationTools(provider)` 注册受控异步工具，并通过 disposer 撤销；统一派发不依赖某个可选插件。工具参数、服务 / API、空间及保留规则见 [产物契约](LLM_PRODUCTION.md)。`ModelAdapter.generateImage` 为可选非流式接口，使用 `ModelsService.generateImage` 授权、实际用量和格式校验。Web 预览通过同一 owner / 过期校验的私有 `/content` API 获取字节，媒体类型受控，不作为公开静态文件或模型执行入口；范围见[Web 预览](LLM_PRODUCTION.md#web-预览)。

`conversationTools(user, request, requireDelivery = false, readOnly = false)` 接收原始当前提问和用户选择的强制策略；provider 可选 `requirement(user, request, requireDelivery?)` 预检，`requirements(scope)` 声明动态交付要求，`tools(user, scope?)` 按当前计划决定工具可用性。selection 提供 toolsFor(scope) 和 pending(scope)，Chat 每轮刷新工具并在结束前验证真实交付。要求包含 toolName、instructions、failureMessage、satisfied(scope) 与可选 stopOnFailure / maxRounds；扩轮最多 16，调用总数仍为 16。作用域及 requireDelivery 由服务器绑定，完成策略由 provider 声明，Chat 不硬编码业务工具。`generateTurn` 的 effort 后新增可选 `{ requireTool?: boolean }`，兼容现有调用；Adapter 按协议映射，当前 OpenAI-compatible 发 required，Anthropic 由交付指令和完成校验约束。明确触发、计划与协议限制集中在 [产物契约](LLM_PRODUCTION.md#触发与交付校验)。

ClientFeature 可提供 `settingsComponent` 与 `topbarComponent`：前者在设置容器呈现同一能力的设置，后者仅在当前 feature 页面贡献顶栏操作。Shell 不硬编码产物导航；聊天的 topbarComponent 使用产物组件，侧栏统一管理由产物 feature 的 workspace 注册提供。交互见 [UI 指南](UI_GUIDE.md#产物空间)。

同一 feature 还可注册 `adminSettingsComponent` / `adminSettingsLabel`，设置容器仅向管理员展示入口，路由使用 `#/settings/admin:<featureId>`；普通用户直接访问也不能加载该组件。产物容量复用此注册方式，不新增独立插件；`GET/PATCH /admin/llm-production/settings` 仍由服务端 `requireAdmin` 校验，目录权限不能代替 API 鉴权。容量、持久化和边界见 [产物契约](LLM_PRODUCTION.md#空间与保留时间)。
