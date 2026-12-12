/**
 * [INPUT]: 依赖 ./base 集中提供的 Pi AgentTool 类型
 * [OUTPUT]: 导出 ToolSpec / ToolExecutionResult 类型、toAgentTool() 工厂与 textResult() 结果构造器；execute 签名透传 Pi 的 toolCallId/params/signal/onUpdate
 * [POS]: src/llm/ 的上游工具契约适配层。全项目唯一持有 `AgentTool` 断言与必填字段默认值（label/parameters）的地方，
 *         被 tool-registry 的 MCP/custom/skill/discovery 四类工具复用；上游给 AgentTool 增删必填字段时只需改此文件
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 *
 * 为什么需要这一层：Pi 的 `AgentTool` 是上游契约（1.8.0 起含必填 `label`，execute 带 signal/onUpdate），
 * 而 ifcli 的工具定义只关心名字、描述、JSON Schema 与执行体。把两者之间的转换收敛到一处，
 * 避免每个注册点各写一个 `as AgentTool<any>`——分散断言会让上游新增必填字段在编译期完全静默。
 * signal 必须原样透传：工具需要用它中断自己的工作（如 kill 子进程），吞掉它会让中断失效。
 */

import type { AgentTool, AgentToolResult } from './base'

// ── 类型 ──

/** 工具执行结果，对齐 Pi 的 AgentToolResult 最小面（details 供 UI/日志，isError 让模型看到错误但不抛异常） */
export interface ToolExecutionResult {
    content: { type: 'text'; text: string }[]
    details?: unknown
    isError?: boolean
}

/** ifcli 侧的工具描述：纯 JSON Schema 参数 + 简化执行签名 */
export interface ToolSpec {
    name: string
    description: string
    /** UI 展示名，缺省退化为 name */
    label?: string
    /** 纯 JSON Schema 对象，由上游 pi-schema 在调用前校验并做类型转换 */
    parameters?: Record<string, unknown>
    execute: (
        toolCallId: string,
        params: any,
        /** 上游中止信号：工具应据此中断自身工作（如终止子进程） */
        signal?: AbortSignal,
        /** 流式中途回报部分结果。用 Pi 的原始回调类型——onUpdate 处于逆变位置，
         *  自造窄类型会与上游不兼容 */
        onUpdate?: (partialResult: AgentToolResult<any>) => void,
    ) => ToolExecutionResult | Promise<ToolExecutionResult>
}

// ── 构造器 ──

/** 把文本包装成合法的工具结果。禁止让 execute 直接返回裸字符串——上游会读 result.content 而拿到 undefined */
export function textResult(
    text: string,
    options?: { isError?: boolean; details?: unknown },
): ToolExecutionResult {
    return {
        content: [{ type: 'text', text }],
        details: options?.details,
        isError: options?.isError,
    }
}

/** ToolSpec → Pi AgentTool。断言仅在此处发生；toolCallId/params/signal/onUpdate 原样透传 */
export function toAgentTool(spec: ToolSpec): AgentTool<any> {
    return {
        name: spec.name,
        label: spec.label ?? spec.name,
        description: spec.description,
        parameters: spec.parameters ?? { type: 'object', properties: {} },
        execute: async (toolCallId, params, signal, onUpdate) =>
            spec.execute(toolCallId, params, signal, onUpdate),
    } as AgentTool<any>
}
