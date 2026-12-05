---
name: pi-update
description: Update @earendil-works/pi-ai and pi-agent-core dependencies — evaluate breaking changes from release notes, keep Pi imports centralized in src/llm/base.ts, and verify with typecheck/build/lint/tests
---

# Pi SDK 升级

升级 `@earendil-works/pi-ai` 与 `@earendil-works/pi-agent-core` 到最新版，处理破坏性变更，并保持所有 Pi 导入集中在 `src/llm/base.ts`。

## 为什么 base.ts 是核心

`src/llm/base.ts` 是全项目 **唯一** 的 Pi SDK 导入边界。其余文件只从 `base.ts` 取 Pi 值与类型，不直接 `import '@earendil-works/*'`。上游破坏性变更因此只需改一个文件。

**永远**保持这个形状。新增 Pi 用法时从 `base.ts` 导入，而不是从 `@earendil-works/*`。

## 当前导入面

| 入口 | 用途 |
|---|---|
| `pi-ai`（根） | `createProvider`、`envApiKeyAuth`、`uuidv7` + 类型（`Api`/`Message`/`Model`/`Models`/`MutableModels`/`Tool`/`ProviderStreams`/`OpenAICompletionsCompat`/`ThinkingLevelMap` 等） |
| `pi-ai/providers/all` | `builtinModels`（内置模型目录，返回 `MutableModels`） |
| `pi-ai/bedrock-provider` | `bedrockProviderModule` + `setBedrockProviderModule`（standalone bundle 必须显式注册） |
| `pi-ai/api/*.lazy` | 各协议实现工厂，供 `settings.providers` 自定义网关复用 |
| `pi-agent-core`（根） | `Agent`、`AgentEvent`、`AgentMessage`、`AgentTool`、`StreamFn`、`ThinkingLevel` |

注意：`pi-ai` 自 **1.5.0** 起不再从根入口再导出 TypeBox 的 `Type`/`Static`/`TSchema`；工具参数统一按纯 JSON Schema 对象（`Tool<TParameters extends object>`）表达，由上游 `@earendil-works/pi-schema` 做校验与类型强制转换。**不要**为此去依赖 `typebox` 或 `@earendil-works/pi-schema`。

## 流程

### 1. 读发布说明

`https://pi.dev/news`（curl 后 pandoc 转 markdown 最省事）：

```bash
curl -sSL https://pi.dev/news -o /tmp/pi-news.html
pandoc -f html -t markdown /tmp/pi-news.html -o /tmp/pi-news.md
grep -n "^## \|^### " /tmp/pi-news.md | head -50
```

逐个版本读 **Breaking Changes / Removed**，再扫 **Changed** 中与 SDK 相关（而非 Pi CLI 应用层）的条目。绝大多数条目属于 pi 应用层（`/settings`、扩展系统、`SessionManager`、MCP CLI），本项目用不到——按导入面对照过滤。

### 2. 升级

```bash
# package.json: 两个版本一起抬
bun install
bun run check    # tsc --noEmit，暴露入口/类型漂移
```

### 3. 修 base.ts / 消费方

- 导入路径迁移（`/compat`、`/providers/all`、根）只改 `base.ts`
- 上游 API 改名时在 `base.ts` 做本地别名，保持下游零改动
- 类型被移除时（如 1.5.0 的 `Static`/`TSchema`），优先**删掉依赖该类型的地方**，而不是引入替代包

### 4. 验证

```bash
bun run check    # 类型
bun run build    # 打包
bun run lint     # biome，兼查 deprecated
bun test         # 单测
```

`bun run check` 全绿不等于运行时安全——`AgentTool<any>` 上的 `as` 断言会掩盖必填字段缺失（1.8.0 给 `AgentTool` 新增了必填 `label`，tsc 完全看不出来）。必须补第 5 步冒烟。

### 5. 冒烟（faux provider，无需网络）

用上游 faux provider 端到端验证 Agent + 工具链路，覆盖文本流、工具调用、工具结果回灌。

脚本必须放在**仓库根目录**执行（相对 import 与裸包名都据此解析），用完删除：

```bash
# 将下面的代码存为仓库根的 smoke.tmp.ts，然后
bun smoke.tmp.ts && rm -f smoke.tmp.ts
```

```ts
const { builtinModels, bedrockProviderModule, setBedrockProviderModule } = await import('./src/llm/base')
const { fauxProvider, fauxAssistantMessage, fauxToolCall } =
  await import('@earendil-works/pi-ai/providers/faux')
const { AgentRunner } = await import('./src/llm/agent-runner')
const { ToolRegistry } = await import('./src/llm/tool-registry')

setBedrockProviderModule(bedrockProviderModule)
const models = builtinModels()
const faux = fauxProvider({ provider: 'faux', models: [{ id: 'faux-1', contextWindow: 10000, maxTokens: 1000 }] })
models.setProvider(faux.provider)

const reg = new ToolRegistry({
  mcps: [],
  customTools: [{ def: { type: 'function', function: { name: 'greet', description: 'greet', parameters: { type: 'object', properties: { who: { type: 'string' } }, required: ['who'] } } }, tags: ['t'], command: ['echo', '${who}'] }],
})
reg.setActiveCustomTools(['t'])
const tools = await reg.buildActiveTools()

faux.setResponses([fauxAssistantMessage([fauxToolCall('greet', { who: 'linus' })]), fauxAssistantMessage('done')])
const runner = new AgentRunner({
  model: faux.getModel(), tools, systemPrompt: 'call the tool', thinkingLevel: 'off',
  streamFn: (m: any, c: any, o: any) => models.streamSimple(m, c, o),
})
const out = await runner.run('greet linus', [])
// 期望：out 含 user/assistant/toolResult/assistant，toolResult.text === 'linus'
```

真机链路（可选，不写用户数据库）：`builtinModels().getAvailable()` 里挑一个有 key 的模型，直接 `models.streamSimple()` 消费流式事件。

### 6. 文档回环

改完后同步：`src/llm/base.ts` 与 `src/llm/tool-registry.ts` 的 L3 头部、`src/llm/AGENTS.md` 成员清单、`/AGENTS.md` 技术栈版本号，以及本文件 History。

## 反模式

- **禁止**在 `base.ts` 之外 `import '@earendil-works/*'`
- **禁止**跳过 `bun run lint`
- **禁止**使用 `@earendil-works/pi-ai/base` 或 `pi-agent-core/base`（0.80.0 已移除）
- **禁止**为补回 TypeBox 类型而新增 `typebox` / `@earendil-works/pi-schema` 直接依赖
- **禁止**只用 `bun run check` 通过就宣布完成

## History

- **1.1.0 → 1.8.0**（2026-11）：`pi-ai` 1.5.0 移除根入口的 TypeBox `Type`/`Static`/`TSchema` 再导出 → `base.ts` 去掉这两个类型，`tool-registry.ts` 改用 `Tool` 默认泛型与 `Record<string, unknown>` 参数；`pi-agent-core` 1.8.0 给 `AgentTool` 追加必填 `label: string` → 三种工具补齐 `label`（与 name 同值，运行时并不读取，仅契约要求）。工具参数校验改走 pi-schema（纯 JSON Schema 也会强制转换，如字符串数字）；OpenAI 兼容协议不再发送空 `tools: []`；`getAvailable()` 为 async（项目早已 `await`）。其余条目属 pi 应用层（telemetry、settings notices、SessionManager 目录语义、`openrouter-images` 改名），与本项目无关。
- **0.80.7 → 0.80.10**：无影响（`ModelRuntime` 迁移未涉及）。
