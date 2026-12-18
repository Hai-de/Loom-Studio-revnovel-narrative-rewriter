# Revnovel 正文润色

Loom Studio 的原生手动叙事改写扩展。当前 `0.4.0` 通过原生 `narrative.message.actions` 在助手叙事消息操作栏提供“Revnovel 修改正文”，服务端使用 `ctx.timeline.run`、`ctx.narrative.read`、`ctx.narrative.editNode`、`ctx.connections.use` 与 `ctx.network.fetch` 完成改写并写回当前消息，调用 **Revnovel Core 原文改写 API**：

```text
POST https://revnovel.org/core/v1/chat/completions
```

> **宿主兼容性说明**：`0.4.0` 使用统一包 `manifestVersion: 3`，只依赖当前 main 已具备的原生扩展 API。此前基于 canary `narrative.postprocess` 的自动改写已移除；`autoApply` 设置项同步删除。

> 目录内的 `Revnovel 正文润色.loom-script.json` 是早期 JS Extension Points 兼容样本，不属于 `0.4.0` 主线，也未同步新的云契约与可靠性能力。新安装请使用原生扩展。

## 功能

- 在助手叙事消息操作栏显示“Revnovel 修改正文”，点击后对该消息执行改写并原位写回。
- 通过 `narrative.message.actions` 的命令上下文获取当前 `timelineId`、`branchId` 与 `nodeId`，不依赖自动拦截或后处理扩展点。
- 只处理被点击的叙事消息正文，不处理 reasoning、工具参数、工具结果或 State 数据。
- 按 Unicode 字符数均衡分段，默认单段 6000 字，云端 Core API 硬上限 20000 字、下限 60 字。
- 支持受控并发分片与顺序合并、分片级重试、流式空闲超时和单次总超时。
- 使用 `/core/v1/models` 校验配置模型并缓存。
- 改写前保护 `<scene_card>`、`<SUOT>`、`<options>`、`<state>`、`<status_bar>`、`<details>`、代码块、HTML 注释与常见寒暄前缀，完成后原位拼回。
- 解析 SSE 中的 `reasoning_content`（不进入正文）、保活注释和流内 `error` 对象。
- 客户端显示改写中/成功/失败通知；服务端日志只记录字符数、耗时、重试次数和错误摘要，不记录正文与密钥。

## 安装与启用

1. 将此目录安装为全局扩展。
2. 启用 **Server 模块**：
   - `narrative.read`
   - `narrative.write`
   - `connections.use`
   - `network.fetch`
3. 启用 **Client 模块**，并授予 `ui.notify`，用于显示改写中、成功和失败通知。
4. 打开“模型提供商 → 扩展服务连接”，新建 Revnovel 连接：
   - **Base URL**：`https://revnovel.org/core/v1`
   - **API Key**：`sk-rw-...`
   - **模型**：推荐 `rewrite4-flash/中温`，也可用 `rewrite4-flash/低温`、`rewrite4-flash/高温`
5. 在目标 Timeline 的扩展采用设置中启用本扩展。
6. 在任意助手叙事消息的操作栏点击“Revnovel 修改正文”。

> 注意：本扩展只支持 Core 原文改写接口 `/core/v1`。不要填写聊天代理 `/v1` 或裸模型端点 `/rw/v1`。扩展会在请求前校验 `revnovel.org` 的路径并拒绝错误端点。

## Revnovel 请求

插件请求：

```text
POST {baseUrl}/chat/completions
Authorization: Bearer sk-rw-...
Content-Type: application/json
Accept: text/event-stream, application/json
```

请求体：

```json
{
  "messages": [{ "role": "user", "content": "纯正文" }],
  "stream": true,
  "model": "rewrite4-flash/中温"
}
```

- 只发送一条 `user` 消息，不拼 system prompt、INSTRUCTION、JEV 分数或写作提示。
- 始终发送 `stream: true`。
- 模型留空时不发送 `model` 字段，使用服务端默认；配置了模型时会请求 `GET {baseUrl}/models` 校验并缓存结果（缓存 10 分钟）。
- 如果 `/models` 返回 401/403，会直接提示认证错误；如果端点不存在或暂时不可用，则继续尝试改写，不阻塞主流程。
- 云端返回 `HTTP 403` 且包含 `consent_required` / `human_consent_required` 时，错误信息会提示先在 `https://revnovel.org/keys` 阅读并同意隐私披露声明。

## 分段、重试与超时

### 分段

- 输入少于 60 字、超过整篇上限或可改写纯正文不足 60 字时，直接报错，不调用 Revnovel，也不修改原文。
- `chunkChars` 默认 6000，可配置 1000～20000；每段长度按 Unicode code point 计算，不会切开 UTF-16 代理对。
- 分段点优先选择空行、换行、句末标点、逗号或空白。
- 若开启状态栏保护，会先切出保护块，只对保护块之间的正文段分段；保护块原样保留。
- 任一分片最终失败或返回空正文时，整次改写失败，不写回半成品，原消息保持不变。

### 重试

- `retryCount` 默认 2，表示每个分片在首次尝试之外最多再重试 2 次。
- 会重试：超时、网络错误、HTTP 408/425/429/5xx、可识别的服务端流内错误。
- 不会重试：HTTP 400/401/403 等参数或认证错误、扩展停用/宿主取消。
- 每次重试重新计算 `timeoutMs` 和 `idleTimeoutMs`；存在 `Retry-After` 时优先使用，最多等待 30 秒。

### 超时

- `timeoutMs`：单次网络请求尝试的总时长上限，默认 300000 毫秒，最大 600000 毫秒。
- `idleTimeoutMs`：单次尝试中超过该时间没有收到任何响应字节（包括 SSE 保活）即中止，默认 120000 毫秒。
- 每次尝试开始、响应头到达和每收到一个响应块都会重置空闲计时。

### 并发

- `chunkConcurrency` 默认 1，可配置 1～3。
- 并发只影响分片发送；最终仍严格按原文顺序合并。
- 上游返回 429 时会按重试策略退避；如经常触发限流，应保持并发为 1。

## 保护块与纯正文

云端要求调用方先剥离状态栏、选项块和富文本包装，只发送纯正文。扩展会保守地保护：

- `<scene_card>…</scene_card>`
- `<SUOT>…</SUOT>`
- `<options>…</options>`
- `<state>…</state>`
- `<status_bar>…</status_bar>` / `<statusbar>…</statusbar>`
- `<details>…</details>`
- Markdown 围栏代码块（``` 或 ~~~）
- HTML 注释 `<!-- … -->`
- 常见的“好的，这是你需求的最终输出：”类开头寒暄

注意：这是扩展侧的最佳努力保护，不能精确识别所有自定义 State 格式。如果关闭 `protectMarkup`，整段文本会直接发送给 Revnovel。

## 配置

### 扩展服务连接（模型提供商 → 扩展服务连接）

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| API Key | 必须配置 | `sk-rw-...`，存入宿主 SecretStore |
| Base URL | `https://revnovel.org/core/v1` | 仅支持 Core 原文改写接口；拒绝 `/v1` 与 `/rw/v1` |
| 模型 | `rewrite4-flash/中温` | 可填低温/中温/高温预设；留空则不发送 model |

### 扩展行为设置

| 设置 | 默认值 | 范围 | 说明 |
| --- | --- | --- | --- |
| 单段最大字符数 | `6000` | `1000～20000` | 单个分片最多发送的 Unicode 字符数 |
| 分片并发数 | `1` | `1～3` | 同时发送的最大分片数，结果按原顺序合并 |
| 失败重试次数 | `2` | `0～5` | 每个分片额外重试次数 |
| 单段总超时毫秒数 | `300000` | `30000～600000` | 单次请求尝试的总时长上限 |
| 流式空闲超时毫秒数 | `120000` | `15000～300000` | 超过该时间无任何响应字节则中止 |
| 整篇最大正文长度 | `30000` | `1000～200000` | 超过后拒绝改写，不调用服务 |
| 保护状态栏与标记块 | `true` | 开关 | 提取并原样回填状态栏、选项块、代码块等 |

## 失败与取消

- 任意改写失败都会拒绝 RPC，客户端显示错误通知，原叙事消息保持不变。
- 改写成功前会重新读取当前分支 head，并通过 `editNode` 的 `expectedHeadNodeId` 与 `expectedRaw` 做双重 CAS；期间分支发生变化时拒绝覆盖。
- 扩展停用或宿主取消时，服务端通过 `execution.signal` 中止 fetch、取消流读取并释放 reader。
- 客户端只显示“正在改写”与最终成功/失败通知；分段数量、重试与耗时写入服务端日志。
- 手动改写写回方式使用原生 `ctx.narrative.editNode`：独享节点原位更新，多分支共享节点由宿主执行 copy-on-write。

## 开发验证

```bash
node --check server.js
node --check client.js
node --test test/*.test.js
```
