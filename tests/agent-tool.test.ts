/**
 * 测试 agent-tool —— Pi AgentTool 契约适配层。
 *
 * 这里守的是升级 SDK 时最容易静默腐化的一环：`AgentTool` 的必填字段与结果形状。
 * 任何新增必填字段都应先在此处失败，而不是在运行时表现为 undefined。
 */

import { describe, expect, test } from 'bun:test'
import { textResult, toAgentTool } from '../src/llm/agent-tool'

describe('toAgentTool', () => {
    test('label 缺省时退化为 name', () => {
        const tool = toAgentTool({
            name: 'greet',
            description: 'greet someone',
            execute: () => textResult('ok'),
        })
        expect(tool.name).toBe('greet')
        expect(tool.label).toBe('greet')
    })

    test('label 显式给出时不被覆盖', () => {
        const tool = toAgentTool({
            name: 'greet',
            label: 'Greet Tool',
            description: 'greet someone',
            execute: () => textResult('ok'),
        })
        expect(tool.label).toBe('Greet Tool')
    })

    test('parameters 缺省时给出空的 object schema', () => {
        const tool = toAgentTool({
            name: 'noop',
            description: 'does nothing',
            execute: () => textResult('ok'),
        })
        expect(tool.parameters).toEqual({ type: 'object', properties: {} })
    })

    test('execute 透传 toolCallId 与 params', async () => {
        const calls: unknown[] = []
        const tool = toAgentTool({
            name: 'echo',
            description: 'echo',
            parameters: {
                type: 'object',
                properties: { text: { type: 'string' } },
            },
            execute: (toolCallId, params) => {
                calls.push([toolCallId, params])
                return textResult(params.text)
            },
        })

        const result = await tool.execute('call-1', { text: 'hi' })
        expect(calls).toEqual([['call-1', { text: 'hi' }]])
        expect(result.content).toEqual([{ type: 'text', text: 'hi' }])
    })

    test('execute 透传 signal 与 onUpdate（中断能力不能在上游被吞掉）', async () => {
        const seen: { signal?: AbortSignal; onUpdate?: unknown } = {}
        const tool = toAgentTool({
            name: 'echo',
            description: 'echo',
            execute: (_toolCallId, _params, signal, onUpdate) => {
                seen.signal = signal
                seen.onUpdate = onUpdate
                return textResult('ok')
            },
        })

        const controller = new AbortController()
        const onUpdate = () => {}
        await tool.execute('call-1', {}, controller.signal, onUpdate)

        expect(seen.signal).toBe(controller.signal)
        expect(seen.onUpdate).toBe(onUpdate)
    })
})

describe('textResult', () => {
    test('产出 Pi 可消费的 content 数组', () => {
        const result = textResult('hello')
        expect(result.content).toEqual([{ type: 'text', text: 'hello' }])
        expect(result.isError).toBeUndefined()
    })

    test('isError 与 details 透传', () => {
        const result = textResult('boom', {
            isError: true,
            details: { code: 2 },
        })
        expect(result.isError).toBe(true)
        expect(result.details).toEqual({ code: 2 })
    })
})
