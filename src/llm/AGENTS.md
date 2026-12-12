# src/llm/

> L2 | 父级: /AGENTS.md

LLM 层——Pi Agent 封装、工具注册、终端显示、MCP 客户端。所有 AI 通信和工具执行流经此模块。

## 成员清单

- **base.ts**: Pi SDK 唯一导入边界，集中重导出 ifcli 使用的 `pi-ai`/`pi-agent-core` 值与类型，含各协议实现工厂（openAICompletionsApi/anthropicMessagesApi 等）与 `createProvider`/`envApiKeyAuth`；业务模块禁止直连上游包。自 pi-ai 1.5.0 起上游不再从根入口再导出 TypeBox 的 `Type`/`Static`/`TSchema`，工具参数一律按纯 JSON Schema 对象表达，本文件也不再对外提供 schema 类型。
- **agent-tool.ts**: 上游工具契约适配层。`toAgentTool(ToolSpec)` 把 ifcli 侧的（name/description/JSON Schema/简化 execute）转成 Pi 的 `AgentTool`，是全项目**唯一**持有 `as AgentTool` 断言与必填字段默认值（`label` 缺省退化为 name、`parameters` 缺省为空 object schema）的地方；`textResult()` 构造合法工具结果，禁止 execute 返回裸字符串（上游读 `result.content` 会拿到 undefined）。上游增删 `AgentTool` 必填字段时只需改此文件。
- **pi-types.ts**: 领域类型定义，经 `base.ts` 获取 Pi 类型并定义 SessionEntry/SessionStorage/ChatConfig/CustomToolDef/PiDisplayEvent。整个项目的类型基石。
- **agent-runner.ts**: Pi Agent 运行器。封装 `Agent` 类，接收 Model/Tools/SystemPrompt/ThinkingLevel 配置与外部注入的 `streamFn`，将 Pi 的 AgentEvent 和 AssistantMessageEvent 两级事件转换为统一的 PiDisplayEvent 流。`run()` 返回 `RunResult`（`{ messages }`），语义明确为“本轮新增”。流函数由 ChatService 注入 `models.streamSimple`，使内置与自定义 provider 走同一套 Models 鉴权；替代旧 ask-flow.ts + open-ai-helper.ts。**切片基线必须在 Agent 构造之后取**（`agent.state.messages.length`）——构造时上游会把 systemPrompt 与工具声明作为 system 消息插到首位，沿用调用方传入的上下文长度会整体错位并重复持久化历史（1.1.0 起的存量 bug）。
- **custom-providers.ts**: 自定义 provider 注册器。把 `settings.providers`（api 协议名 + baseUrl + 模型声明）经 `createProvider`/`envApiKeyAuth` 映射注册进 Pi Models，在 getAvailable 之前调用；模型声明支持 `reasoning`/`thinkingLevelMap`/`compat` 透传（推理模型需配 `compat.thinkingFormat` 才能在 thinkingLevel=off 时下发关闭思考参数）；单个 provider 配置错误降级为跳过告警、同名 id 覆盖时输出告警，均不影响启动。协议名→工厂的映射表在此文件集中维护；导出的 `supportedProviderApis` **仅作测试比对基准**（`settings-schema.json` 的 api enum 与 `setting-validator` 仍是手写常量，不由代码生成），由 `tests/provider-api.test.ts` 守住三处（类型 / 本表 / schema enum）不漂移。
- **generate-session-name.ts**: 轻量模型调用，使用调用方传入的 Models 集合（内置 + 自定义 provider）把首轮用户意图压缩为会话短名称。
- **tool-registry.ts**: 工具注册表。将 MCP 客户端、自定义工具和 skills 目录下的 SKILL.md 统一注册为 Pi `AgentTool<any>`；四类工具全部经 `agent-tool.ts` 的 `toAgentTool()` 构造，本文件不出现 `as AgentTool` 断言。`parameters` 为纯 JSON Schema 对象，由上游 pi-schema 在调用前做校验与类型强制转换（字符串数字 → number 等）。skill 支持返回目录文件列表及通过 `command="<skill>:<relative-path>"` 读取 skill 内文件。提供分组发现机制（list_available_tool_groups / list_available_tools）和 skill 列表（availableSkills）。`group` 字段已改为 `tags`（数组，支持多标签）。替代旧 tool.ts。
- **pi-display-handler.ts**: Pi 事件 → 终端输出。围绕 Pi SSE 事件（text_delta/thinking_delta/toolcall_start/done/error）定义色板状态机，使用 chalk + ora 渲染。替代旧 simplified-display.ts + display-output-handler.ts。
- **mcp-client.ts**: MCP 协议客户端。支持 stdio/sse/http 三种传输，负责连接生命周期和工具调用。保留自旧架构，适配 AgentTool 输出格式。
[PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
