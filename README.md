# Revnovel 正文润色

Loom Studio 的叙事正文后处理器。当前 `0.3.0` 是原生扩展主线，通过宿主 `contributes.connections`、`ctx.connections.use`、`ctx.network.fetch` 保存和借用 Revnovel API Key，并调用 **Revnovel Core 原文改写 API**：

```text
POST https://revnovel.org/core/v1/chat/completions
```

> 目录内的 `Revnovel 正文润色.loom-script.json` 是早期 JS Extension Points 兼容样本，不属于 `0.3.0` 主线，也未同步新的云契约与可靠性能力。新安装请使用原生扩展。

## 功能

- 自动模式关闭时（默认）：在助手叙事消息底部显示“修改正文”按钮，手动调用 Revnovel。
- 自动模式开启时：最终叙事正文在正式 Transcript / Narrative Node 提交前经过 Revnovel 改写；失败时保留原文并记录诊断。
- 只处理最终叙事正文，不处理 reasoning、工具参数、工具结果或 State 数据。
- 按 Unicode 字符数均衡分段，默认单段 6000 字，云端 Core API 硬上限 20000 字、下限 60 字。
- 支持受控并发分片与顺序合并、分片级重试、流式空闲超时和单次总超时。
- 使用 `/core/v1/models` 校验配置模型并缓存。
- 改写前保护 `<scene_card>`、`<SUOT>`、`<options>`、`<state>`、`<status_bar>`、`<details>`、代码块、HTML 注释与常见寒暄前缀，完成后原位拼回。
- 解析 SSE 中的 `reasoning_content`（仅用于活跃进度，不进入正文）、保活注释和流内 `error` 对象。
- 通过统一进度通知显示准备、请求中、流式接收字数、完成、重试、合并等阶段。
- 日志只记录字符数、耗时、重试次数和错误摘要，不记录正文与密钥。

## 安装与启用

1. 将此目录安装为全局扩展。
2. 打开“模型提供商 → 扩展服务连接”，新建 Revnovel 连接：
   - **Base URL**：`https://revnovel.org/core/v1`
   - **API Key**：`sk-rw-...`
   - **模型**：推荐 `rewrite4-flash/中温`，也可用 `rewrite4-flash/低温`、`rewrite4-flash/高温`
3. 启用 Server 模块，并在目标 Timeline 的扩展采用设置中启用本扩展。
4. 默认“自动改写”关闭；打开后会改写后续叙事最终稿。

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

- 输入少于 60 字：自动模式跳过并返回诊断；手动模式明确报错。
- `chunkChars` 默认 6000，可配置 1000～20000；每段长度按 Unicode code point 计算，不会切开 UTF-16 代理对。
- 分段点优先选择空行、换行、句末标点、逗号或空白。
- 若开启状态栏保护，会先切出保护块，只对保护块之间的正文段分段；保护块原样保留。
- 任一分片最终失败或返回空正文时，整次改写失败，不提交半成品。

### 重试

- `retryCount` 默认 2，表示每个分片在首次尝试之外最多再重试 2 次。
- 会重试：超时、网络错误、HTTP 408/425/429/5xx、可识别的服务端流内错误。
- 不会重试：HTTP 400/401/403 等参数或认证错误、用户主动取消。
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
| 自动改写 | `false` | 开关 | 是否拦截最终叙事稿自动替换 |
| 单段最大字符数 | `6000` | `1000～20000` | 单个分片最多发送的 Unicode 字符数 |
| 分片并发数 | `1` | `1～3` | 同时发送的最大分片数，结果按原顺序合并 |
| 失败重试次数 | `2` | `0～5` | 每个分片额外重试次数 |
| 单段总超时毫秒数 | `300000` | `30000～600000` | 单次请求尝试的总时长上限 |
| 流式空闲超时毫秒数 | `120000` | `15000～300000` | 超过该时间无任何响应字节则中止 |
| 整篇最大正文长度 | `30000` | `1000～200000` | 超过后整次跳过，不再分段 |
| 保护状态栏与标记块 | `true` | 开关 | 提取并原样回填状态栏、选项块、代码块等 |

## 失败与取消

- 自动模式失败会保留原文并返回 Diagnostic；手动模式失败会抛错，由宿主显示统一错误通知。
- 宿主取消请求时，扩展会通过 `AbortSignal` 中止 fetch、取消流读取并释放 reader。
- 手动改写成功后的落库方式仍由宿主 Narrative Postprocessor 合同决定（当前为替换节点）；保留原稿的 Swipe 方案需要宿主支持。

## 开发验证

```bash
node --check server.js
node --test test/*.test.js
```
