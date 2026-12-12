/**
 * [INPUT]: 依赖 ./base 集中提供的 Pi Agent 运行时、StreamFn 类型与消息类型，依赖 ./pi-types 的 PiDisplayEvent
 * [OUTPUT]: AgentRunner 类（run 使用 Agent.prompt + waitForIdle，abort/onDisplay）；run 只返回本轮新增消息（切片基线取自 Agent 构造后的 state.messages.length），streamFn 由外部注入以便复用 Models 实例鉴权
 * [POS]: src/llm/ 的 agent 封装层，替代旧 ask-flow.ts + open-ai-helper.ts，被 chat-service 消费
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */

import type {
    AgentEvent,
    AgentMessage,
    AgentTool,
    AssistantMessage,
    AssistantMessageEvent,
    Message,
    Model,
    StreamFn,
    ThinkingLevel,
} from './base'
import { Agent } from './base'
import type { PiDisplayEvent } from './pi-types'

// ── 配置 ──

export interface AgentRunnerConfig {
    model: Model<any>
    tools: AgentTool<any>[]
    systemPrompt: string
    thinkingLevel: ThinkingLevel
    /** 流函数：由 ChatService 注入 models.streamSimple，走 Models 实例鉴权（兼容自定义 provider） */
    streamFn: StreamFn
    /** Context 变换（compaction 等），返回处理后的 AgentMessage 列表 */
    transformContext?: (
        messages: AgentMessage[],
        signal?: AbortSignal,
    ) => Promise<AgentMessage[]>
}

// ── AgentRunner ──

/** run() 的返回值：只含本轮新增消息，不含调用前已存在的上下文 */
export interface RunResult {
    messages: Message[]
}

export class AgentRunner {
    private config: AgentRunnerConfig
    private agent: Agent | null = null
    private displayCallback: ((event: PiDisplayEvent) => void) | null = null

    constructor(config: AgentRunnerConfig) {
        this.config = config
    }

    /** 设置显示回调 */
    onDisplay(callback: (event: PiDisplayEvent) => void): this {
        this.displayCallback = callback
        return this
    }

    /** 执行一轮对话，返回本轮新增的消息 */
    async run(
        userContent: string,
        contextMessages: Message[],
    ): Promise<RunResult> {
        const {
            model,
            tools,
            systemPrompt,
            thinkingLevel,
            transformContext,
            streamFn,
        } = this.config

        const agent = new Agent({
            initialState: {
                model,
                tools,
                systemPrompt,
                thinkingLevel,
                messages: contextMessages as AgentMessage[],
            },
            transformContext,
            streamFn,
        })

        // 基线必须在 Agent 构造之后取：构造时会把 systemPrompt 与工具声明作为 system 消息
        // 插到 messages 首位，用调用方传入的 contextMessages.length 作基线会整体错位，
        // 导致历史末尾被重复持久化（1.1.0 起的存量 bug，已污染旧会话）
        const baseline = agent.state.messages.length

        this.agent = agent

        // 订阅 Pi Agent 事件 → 转换为 PiDisplayEvent
        agent.subscribe(async (event, _signal) => {
            this.handleAgentEvent(event)
        })

        // 通过 prompt 启动对话（steer 仅入队，不会触发运行）
        const userMsg: AgentMessage = {
            role: 'user',
            content: userContent,
            timestamp: Date.now(),
        } as AgentMessage

        await agent.prompt(userMsg)
        await agent.waitForIdle()

        // 只返回本轮新增消息（user + assistant + tool result），避免把已持久化的上下文再存一遍
        return {
            messages: (agent.state.messages as unknown as Message[]).slice(
                baseline,
            ),
        }
    }

    /** 中止运行 */
    abort(): void {
        this.agent?.abort()
    }

    // ── 事件转换 ──

    private handleAgentEvent(event: AgentEvent): void {
        if (!this.displayCallback) return

        // Agent 层级事件
        switch (event.type) {
            case 'message_update': {
                // 提取内层 AssistantMessageEvent
                const inner = event.assistantMessageEvent
                this.handleAssistantMessageEvent(inner)
                break
            }
            case 'message_end':
                // 最终消息完成 — 检查 usage
                if (event.message.role === 'assistant') {
                    const am = event.message as AssistantMessage
                    if (am.errorMessage) {
                        this.displayCallback({
                            type: 'error',
                            error: am.errorMessage,
                        })
                        break
                    }
                    if (am.usage) {
                        this.displayCallback({
                            type: 'done',
                            usage: {
                                input: am.usage.input,
                                output: am.usage.output,
                                total: am.usage.totalTokens ?? 0,
                                cacheRead: am.usage.cacheRead,
                                cacheWrite: am.usage.cacheWrite,
                                cacheWrite1h: am.usage.cacheWrite1h,
                                reasoning: am.usage.reasoning,
                            },
                        })
                    }
                }
                break
            case 'agent_end':
                // 不额外处理，runner 自己处理
                break
            case 'turn_start':
            case 'turn_end':
            case 'message_start':
            case 'tool_execution_start':
            case 'tool_execution_update':
            case 'tool_execution_end':
            case 'agent_start':
                // 暂不处理这些事件，由 display handler 按需扩展
                break
        }
    }

    /** 处理 AssistantMessageEvent（SSE 级别事件） */
    private handleAssistantMessageEvent(event: AssistantMessageEvent): void {
        if (!this.displayCallback) return

        switch (event.type) {
            case 'text_delta':
                this.displayCallback({
                    type: 'text_delta',
                    content: event.delta,
                })
                break
            case 'text_end':
                this.displayCallback({
                    type: 'text_end',
                    content: event.content,
                })
                break
            case 'thinking_delta':
                this.displayCallback({
                    type: 'thinking_delta',
                    content: event.delta,
                })
                break
            case 'thinking_end':
                this.displayCallback({
                    type: 'thinking_end',
                    content: event.content,
                })
                break
            case 'toolcall_end':
                this.displayCallback({
                    type: 'toolcall',
                    toolName: (event as any).toolCall?.name ?? '',
                    toolArgs: JSON.stringify(
                        (event as any).toolCall?.arguments ?? {},
                    ),
                })
                break
            case 'done': {
                const msg = (event as any).message as
                    | AssistantMessage
                    | undefined
                if (msg?.usage) {
                    this.displayCallback({
                        type: 'done',
                        usage: {
                            input: msg.usage.input,
                            output: msg.usage.output,
                            total: msg.usage.totalTokens ?? 0,
                            cacheRead: msg.usage.cacheRead,
                            cacheWrite: msg.usage.cacheWrite,
                            cacheWrite1h: msg.usage.cacheWrite1h,
                            reasoning: msg.usage.reasoning,
                        },
                    })
                }
                break
            }
            case 'error': {
                const err = (event as any).error as AssistantMessage | undefined
                this.displayCallback({
                    type: 'error',
                    error: err?.errorMessage ?? 'Unknown error',
                })
                break
            }
            case 'start':
                break
        }
    }
}
