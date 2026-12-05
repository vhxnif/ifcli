/**
 * 测试 AgentRunner × ToolRegistry —— 用 Pi 的 faux provider 做端到端回归。
 *
 * 覆盖升级 SDK 时 `tsc` 看不见的部分：流式事件透传、工具参数经 schema 校验后到达 execute、
 * 工具结果回灌模型，以及工具必须返回合法的 AgentToolResult（裸字符串会让上游读到 undefined content）。
 *
 * 测试替身直连上游 faux provider，有意绕开 base.ts 的边界——它只在测试中加载，不进生产 bundle。
 */

import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
    fauxAssistantMessage,
    fauxProvider,
    fauxToolCall,
} from '@earendil-works/pi-ai/providers/faux'
import { AgentRunner } from '../src/llm/agent-runner'
import { builtinModels, type Message, type StreamFn } from '../src/llm/base'
import type { PiDisplayEvent } from '../src/llm/pi-types'
import { ToolRegistry } from '../src/llm/tool-registry'

// ── 装配 ──

/** 每个用例独立一套 Models：内置目录 + faux provider（loopback，无网络） */
const setupModels = () => {
    const models = builtinModels()
    const faux = fauxProvider({
        provider: 'faux',
        models: [{ id: 'faux-1', contextWindow: 32_000, maxTokens: 1_000 }],
    })
    models.setProvider(faux.provider)
    const streamFn: StreamFn = (model, context, options) =>
        models.streamSimple(model, context, options)
    return { faux, model: faux.getModel(), streamFn }
}

const setupRunner = (
    model: ReturnType<typeof setupModels>['model'],
    streamFn: StreamFn,
    tools: Awaited<ReturnType<ToolRegistry['buildActiveTools']>> = [],
) => {
    const events: PiDisplayEvent[] = []
    const runner = new AgentRunner({
        model,
        tools,
        systemPrompt: 'test',
        thinkingLevel: 'off',
        streamFn,
    }).onDisplay((e) => events.push(e))
    return { events, runner }
}

const tempDirs: string[] = []

/** 取工具结果里的纯文本：Pi 的 content 是 TextContent | ImageContent 联合，文本断言一律走这里 */
const textOf = (result: { content: readonly unknown[] }) =>
    (result.content as { type: string; text?: string }[])
        .map((c) => c.text ?? '')
        .join('')

const makeSkillsDir = (skills: Record<string, string>) => {
    const dir = mkdtempSync(path.join(tmpdir(), 'ifcli-skill-'))
    tempDirs.push(dir)
    for (const [name, markdown] of Object.entries(skills)) {
        mkdirSync(path.join(dir, name))
        writeFileSync(path.join(dir, name, 'SKILL.md'), markdown)
    }
    return dir
}

afterEach(() => {
    while (tempDirs.length > 0) {
        const dir = tempDirs.pop()
        if (dir) rmSync(dir, { recursive: true, force: true })
    }
})

// ── 用例 ──

describe('AgentRunner（faux provider）', () => {
    test('纯文本轮次：text_delta/text_end 与 done 事件透传', async () => {
        const { faux, model, streamFn } = setupModels()
        faux.setResponses([fauxAssistantMessage('hello world')])
        const { events, runner } = setupRunner(model, streamFn)

        const { messages: out } = await runner.run('hi', [])

        expect(events.filter((e) => e.type === 'text_delta')).not.toHaveLength(
            0,
        )
        expect(events.map((e) => e.type)).toContain('text_end')
        expect(events.map((e) => e.type)).toContain('done')
        expect(out.map((m) => m.role)).toEqual(['user', 'assistant'])
    })

    test('工具轮次：schema 校验后的参数到达 execute，结果回灌模型', async () => {
        const { faux, model, streamFn } = setupModels()
        const registry = new ToolRegistry({
            mcps: [],
            customTools: [
                {
                    def: {
                        type: 'function',
                        function: {
                            name: 'greet',
                            description: 'greet someone',
                            parameters: {
                                type: 'object',
                                properties: { who: { type: 'string' } },
                                required: ['who'],
                            },
                        },
                    },
                    tags: ['demo'],
                    // biome-ignore lint/suspicious/noTemplateCurlyInString: 自定义工具命令的占位符字面量，故意不插值
                    command: ['echo', '${who}'],
                },
            ],
        })
        registry.setActiveCustomTools(['demo'])
        const tools = await registry.buildActiveTools()
        expect(tools.map((t) => t.name)).toContain('greet')

        faux.setResponses([
            fauxAssistantMessage([fauxToolCall('greet', { who: 'linus' })]),
            fauxAssistantMessage('done'),
        ])
        const { events, runner } = setupRunner(model, streamFn, tools)

        const { messages: out } = await runner.run('greet linus', [])

        expect(events.map((e) => e.type)).toContain('toolcall')
        expect(out.map((m) => m.role)).toEqual([
            'user',
            'assistant',
            'toolResult',
            'assistant',
        ])
        const toolResult = out.find((m) => m.role === 'toolResult') as {
            content: { type: string; text: string }[]
        }
        expect(toolResult.content[0].text.trim()).toBe('linus')
    })

    test('多轮：只返回本轮新增，不重复已持久化的历史', async () => {
        const { faux, model, streamFn } = setupModels()
        faux.setResponses([fauxAssistantMessage('reply-2')])
        const { runner } = setupRunner(model, streamFn)

        const history = [
            { role: 'user', content: 'msg-1', timestamp: 1 },
            {
                role: 'assistant',
                content: [{ type: 'text', text: 'reply-1' }],
                timestamp: 2,
            },
        ] as Message[]

        const { messages: out } = await runner.run('msg-2', history)

        // 基线错位会让历史末尾被重新返回并重复入库，这条守住切片语义
        expect(out.map((m) => m.role)).toEqual(['user', 'assistant'])
        expect(out[0].content).toBe('msg-2')
    })
})

describe('ToolRegistry × AgentTool 契约', () => {
    test('Skill 未命中时返回合法结果而非裸字符串', async () => {
        const registry = new ToolRegistry({
            mcps: [],
            customTools: [],
            skillsDir: makeSkillsDir({
                demo: '---\nname: demo\ndescription: demo skill\n---\nbody',
            }),
        })
        registry.setActiveSkills(['demo'])
        const skill = (await registry.buildActiveTools()).find(
            (t) => t.name === 'Skill',
        )
        expect(skill).toBeDefined()

        const byName = await skill!.execute('call-1', {
            command: 'missing',
        })
        expect(byName.isError).toBe(true)
        expect(textOf(byName)).toContain('Skill not found: missing')

        const byFile = await skill!.execute('call-2', {
            command: 'missing:file.md',
        })
        expect(byFile.isError).toBe(true)
        expect(textOf(byFile)).toContain('Skill not found: missing')
    })

    test('Skill 命中时返回 SKILL.md 正文与文件列表', async () => {
        const registry = new ToolRegistry({
            mcps: [],
            customTools: [],
            skillsDir: makeSkillsDir({
                demo: '---\nname: demo\ndescription: demo skill\n---\nbody text',
            }),
        })
        registry.setActiveSkills(['demo'])
        const skill = (await registry.buildActiveTools()).find(
            (t) => t.name === 'Skill',
        )

        const result = await skill!.execute('call-1', { command: 'demo' })
        expect(result.isError).toBeUndefined()
        expect(textOf(result)).toContain('body text')
        expect(textOf(result)).toContain('demo')
    })

    test('自定义 shell 工具响应 abort 并终止子进程', async () => {
        const registry = new ToolRegistry({
            mcps: [],
            customTools: [
                {
                    def: {
                        type: 'function',
                        function: {
                            name: 'slow',
                            description: 'runs for a long time',
                            parameters: { type: 'object', properties: {} },
                        },
                    },
                    tags: ['demo'],
                    command: ['sleep', '30'],
                },
            ],
        })
        registry.setActiveCustomTools(['demo'])
        const tool = (await registry.buildActiveTools()).find(
            (t) => t.name === 'slow',
        )
        expect(tool).toBeDefined()

        const controller = new AbortController()
        const startedAt = Date.now()
        const pending = tool!.execute('call-1', {}, controller.signal)
        setTimeout(() => controller.abort(), 50)
        const result = await pending

        // signal 若被适配层吞掉，这里会等满 30 秒
        expect(Date.now() - startedAt).toBeLessThan(5_000)
        expect(result.isError).toBe(true)
    })

    test('超过阈值时降级为分组发现工具', async () => {
        const defs = Array.from({ length: 10 }, (_, i) => ({
            def: {
                type: 'function' as const,
                function: {
                    name: `tool_${i}`,
                    description: `tool ${i}`,
                    parameters: { type: 'object', properties: {} },
                },
            },
            tags: ['demo'],
            command: ['echo', 'ok'],
        }))
        const registry = new ToolRegistry({ mcps: [], customTools: defs })
        registry.setActiveCustomTools(['demo'])

        const tools = await registry.buildActiveTools()
        expect(tools.map((t) => t.name)).toEqual([
            'list_available_tool_groups',
            'list_available_tools',
        ])
    })
})
