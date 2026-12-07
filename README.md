# dsh-chat-turn-limit

DeepSeek Harness 版的「N 轮自动压缩」插件，对标 [magpie-chat-turn-limit](https://github.com/xiangyu5230/magpie-chat-turn-limit)，但按 dsh 自己的压缩 seam 重写：

- 会话里累计 **N 次模型请求**（= 当前会话表面上的 `assistant/message` 数量）后，在**下一次模型采样之前**压缩较早的历史，保留最近一段原文，然后继续原会话。
- 计数直接从会话表面推导，插件后装、会话恢复、进程重启都自动重建；压缩后表面变小，计数自然归零。
- 压缩走官方 `ctx.compaction.compactRegion()`（`@deepseek-ai/dsh-compaction` 抽象服务），不伪造 `usage.total_tokens`、不写自定义日志格式、不碰 UI 字段。

> 与 magpie 版的区别：Codex 有「读 `usage.total_tokens` 自动压缩」的客户端协议，dsh 没有；dsh 的压缩是真实的一次 LLM 摘要调用，由 `ctx.compaction` 完成。所以本插件触发 dsh 原生压缩，而不是注入信号。

## 行为

```
pre-step（每次模型采样前）
  ├─ 统计当前会话表面的 assistant/message 数 = 模型请求次数
  ├─ 未到 turnLimit → 正常继续
  └─ 达到 turnLimit → 选一个工具配对平衡的切点
       ├─ 压缩较早历史（保留最近 retainTokens / retainNodes 的原文）
       ├─ 计数随表面缩小归零
       └─ 压缩失败只记日志、继续回合（冷却期内不重试）
```

- **计数语义**：一次模型请求 = 表面上的 1 条 `assistant/message`（工具跟进步骤也算，和 magpie 版「工具密集时提前压缩」一致）。
- **范围选择**：从第一个非 `system/message` 节点开始，切点向前回退到没有未配对工具调用的位置，至少压缩 2 个节点；保留最近 `retainTokens`（有 tokenMeter 时）或 `retainNodes`（兜底）的原文。
- **绝不拆开工具调用**：切点必须满足「没有 assistant 工具调用跨过它」，`compactRegion` 本身也会再校验一次。
- **与内置压缩共存**：`dsh-compaction-basic` 仍按 token 压力正常触发；本插件只在轮数达到时补刀。两者共用 `compaction/start` 锁，同一会话同时触发时后到者收到 `busy`，只会记一条警告，不影响回合。
- **重试冷却**：压缩失败（busy / summary / 摘要失败）后默认 60 秒内不再尝试，避免每步都打锁。

## 配置

全部可选。在 profile 的 `cordis.patch.yml` 里按 id 覆盖（patch 是整段替换）：

```yaml
- id: chat-turn-limit
  name: 'dsh-chat-turn-limit'
  config:
    turnLimit: 100          # 触发压缩的模型请求数
    retainTokens: 32000     # 保留最近原文的 token 预算（有 tokenMeter 时生效）
    retainNodes: 8          # 无 tokenMeter 或测量不可用时的兜底保留节点数
    providers: []           # 只对这些 provider id 生效，空 = 全部
    retryCooldownMs: 60000  # 压缩失败后的重试冷却
    off: false              # 临时关闭
```

**对按「请求次数」限额的 provider（ChatflowsAI / OmniAi / APIKEY / 星驰 等）**：压缩摘要本身也是一次模型请求，请把 `turnLimit` 设得比 provider 上限低 2～5 轮（例如上限 100 → `turnLimit: 95`），给摘要调用留出余量。

## 安装

1. 把整个目录放到任意位置（例如 `D:\DSH NEXT\Harness\workspace\default-workspace\dsh-chat-turn-limit`）。
2. 让它进入 profile 的依赖与 bundles：

   **GUI**：插件管理 → 添加插件 → 选择本地路径。

   **CLI**：
   ```powershell
   dsh plugin --profile desktop add "D:\path\to\dsh-chat-turn-limit"
   ```
   然后把 `dsh-chat-turn-limit` 加进 `dsh-home\profiles\desktop\package.json` 的 `dsh.profile.bundles` 数组。
3. 重启 dsh / 等 profile 重载后生效。插件声明了 `inject: ['compaction']`，没有压缩服务的组合里不会激活。

## 验证

```powershell
node --test test/index.test.js
```

覆盖：阈值边界、表面计数、保留尾部、system 头排除、工具配对回退、providers 过滤、失败冷却、tokenMeter 切点、压缩后计数归零。

## 已知限制

- 压缩是 **LLM 摘要**：一次额外模型调用，有 token/费用成本，摘要可能丢失细节；被替换的历史仍保留在会话日志里（可重放、可回滚）。
- 计数从表面推导，**按成功回复统计**：失败/取消的请求不会进入表面，不会被计数。对按请求次数限额的 provider 属于保守缺口，需要的场合把 `turnLimit` 再压低几轮。
- 无法压缩 system prompt、工具定义等不可分割单元；整段历史就是一个大单元时 `selectRange` 返回 null，只记日志。
- 只对声明了 `assistant/message` 的常规会话有效；子代理若需要同样的保护，需要单独为它的会话配置。

## 许可证

MIT。
