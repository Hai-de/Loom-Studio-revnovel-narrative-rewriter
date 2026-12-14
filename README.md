# Revnovel 正文润色

> **迁移说明（2026-12-04）**
> 本扩展的 Revnovel 改写逻辑已迁移到 `extensions/js-extension-points` 的
> “导入 Revnovel 模板”。新版本以 JS Extension Points 用户脚本运行，使用脚本级
> 类型化设置、Secret grant、`api.credentials.use()` 和
> `api.narrative.registerPostprocessor()`。
>
> 当前目录的原生 `narrative.postprocess` 版本已改为使用宿主 Extension Connections：
> API Key、Base URL 与模型保存在“模型提供商 → 扩展服务连接”中。
> JS Extension Points 模板仍使用通用 `api.credentials.use()`；等待 main 侧动态凭证/
> 动态 connection API 设计完成后再统一。

Loom Studio 的叙事正文后处理器。它通过通用的 `narrative.postprocess` Extension API 注册“修改正文”动作：

- 自动模式关闭时（默认）：只在助手叙事消息底部显示图标按钮，点击后调用 Revnovel 并替换当前正文。
- 长正文按云端单次 3000 字符上限自动分段，优先在段落、换行或句末标点附近切开，并按顺序合并结果。
- 自动模式开启时：最终叙事的自然语言正文在正式 Transcript / Narrative Node 提交前经过 Revnovel 改写。
- 只处理叙事正文，不处理 reasoning、工具参数、工具结果、讨论回复或 State 数据。
- 手动改写期间通过统一常驻通知显示“准备正文 / 第 N/M 段请求中 / 第 N/M 段完成 / 正在合并”等阶段；完成后替换为成功通知，失败时替换为红色错误通知。
- 任何自动改写失败都会保留原文并记录诊断；手动改写失败会保留原文，并通过 Loom Studio 统一的红色通知显示错误。

## 安装与启用

1. 将此目录安装为全局扩展。
2. 打开“模型提供商 → 扩展服务连接”，新建 Revnovel 连接，填写 API Key、Base URL 和可选模型。凭证由 Loom Studio SecretStore 托管，不会进入普通扩展配置，也不会回显到客户端。
3. 启用 Server 模块，并在目标 Timeline 的扩展采用设置中启用本扩展。
4. 默认 `自动改写` 关闭；打开后会改写后续叙事最终稿。

## Revnovel 请求

插件请求：

```text
POST {baseUrl}/chat/completions
Authorization: Bearer sk-rw-...
Content-Type: application/json
```

默认 `baseUrl` 为 `https://revnovel.org/core/v1`。请求只包含原文和流式协议所需字段，不拼 system prompt、INSTRUCTION、JEV 分数或写作提示：

```json
{
  "messages": [{ "role": "user", "content": "原文" }],
  "stream": true
}
```

“模型（可选）”留空时请求不发送 `model`。插件解析 OpenAI-compatible SSE 的文本增量；非流式 JSON 响应也会尝试读取常见正文字段。

## 长正文分段

Revnovel 单次最多接收 3000 个 UTF-16 字符。插件使用均衡分段，而不是固定每 3000 字切一刀：

- `3000` 字以内：1 段。
- `3001–6000` 字：2 段，基本对半。
- 更长正文：`ceil(总长度 / 3000)` 段，尽量均分，控制请求数量。
- 分段点优先选择空行、换行、句末标点或空格；找不到自然边界时才硬切。
- 每段独立请求，按原顺序合并；任一段失败或返回空正文时整次改写失败，不会提交半成品。
- 分段之间的原始空白由插件恢复，不额外添加指令或分隔标记。
- 每段请求开始/完成、阶段耗时和失败段号写入扩展日志；日志不记录正文内容。

## 配置

扩展服务连接：

| 连接字段 | 默认值 | 说明 |
| --- | --- | --- |
| API Key | 必须配置 | SecretStore 中的连接凭证 |
| 原文改写 Base URL | `https://revnovel.org/core/v1` | 插件自动追加 `/chat/completions` |
| 模型（可选） | 空 | 留空时不发送 `model` |

扩展行为设置：

| 设置 | 默认值 | 说明 |
| --- | --- | --- |
| 自动改写 | `false` | 是否拦截最终叙事稿自动替换 |
| 每段超时毫秒数 | `180000` | 每一段外部改写请求的最长等待时间 |
| 整篇最大正文长度 | `30000` | 整篇正文上限，超过后不再分段发送 |

## 开发验证

```bash
node --check server.js
node --test test/*.test.js
```
