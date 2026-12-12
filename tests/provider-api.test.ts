/**
 * 测试自定义 provider 的协议表与 compat 按协议透传。
 *
 * 协议名存在三处：`CustomProviderApi` 类型、`apiFactories` 映射表、`settings-schema.json` 的 api enum。
 * 类型 ↔ 映射表由 TS 的 `Record<CustomProviderApi, ...>` 保证；这里守住运行时那半边：
 * 上游 pi-ai 新增协议时，schema 若忘记同步就会拒绝合法配置，映射表若漏项则注册时静默 skip。
 *
 * compat 用例必须使用各协议**真实**字段（openai 系 thinkingFormat、anthropic 系
 * supportsCacheControlOnTools、google 系 supportsStrictMode）。用错协议的字段会因为上游 schema 是
 * additionalProperties:true 而被静默忽略，那样测试就只能证明“注册器不裁字段”，守不住按 api 分派。
 */

import { describe, expect, test } from 'bun:test'
import type { CustomProviderCompat } from '../src/config/app-setting'
import schemaContent from '../src/config/settings-schema.json'
import { builtinModels, type Model } from '../src/llm/base'
import {
    registerCustomProviders,
    supportedProviderApis,
} from '../src/llm/custom-providers'

const ENV_KEY = 'IFCLI_TEST_GATEWAY_KEY'

/** 注册一个单模型网关并取回注册后的模型，用于检查 compat 是否原样抵达 */
const registerOne = (
    api: (typeof supportedProviderApis)[number],
    compat?: CustomProviderCompat,
) => {
    process.env[ENV_KEY] = 'sk-test'
    const models = builtinModels()
    registerCustomProviders(models, [
        {
            id: 'gw',
            baseUrl: 'https://gw.example/v1',
            api,
            apiKeyEnv: [ENV_KEY],
            models: [{ id: 'm1', compat }],
        },
    ])
    return models.getModel('gw', 'm1') as Model<string> | undefined
}

describe('自定义 provider 协议表', () => {
    test('settings-schema 的 api enum 与协议工厂表完全一致', () => {
        const enumApis = (
            schemaContent.properties.providers as {
                items: { properties: { api: { enum: string[] } } }
            }
        ).items.properties.api.enum

        expect([...enumApis].sort()).toEqual([...supportedProviderApis].sort())
    })

    test('每个受支持的协议都有实现工厂', () => {
        expect(supportedProviderApis.length).toBeGreaterThan(0)
        expect(new Set(supportedProviderApis).size).toBe(
            supportedProviderApis.length,
        )
    })
})

describe('compat 按协议透传', () => {
    // 旧版把 compat 固定为 OpenAICompletionsCompat，会拒掉或改写其他协议的合法字段
    test('anthropic-messages 的 supportsCacheControlOnTools 原样保留', () => {
        const model = registerOne('anthropic-messages', {
            supportsCacheControlOnTools: false,
        })
        expect(model?.compat).toMatchObject({
            supportsCacheControlOnTools: false,
        })
    })

    test('google-generative-ai 的 supportsStrictMode 原样保留', () => {
        const model = registerOne('google-generative-ai', {
            supportsStrictMode: true,
        })
        expect(model?.compat).toMatchObject({ supportsStrictMode: true })
    })

    test('openai-completions 的 thinkingFormat 原样保留', () => {
        const model = registerOne('openai-completions', {
            thinkingFormat: 'deepseek',
        })
        expect(model?.compat).toMatchObject({ thinkingFormat: 'deepseek' })
    })
})
