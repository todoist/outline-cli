import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { gzipSync } from 'node:zlib'
import { getDefaultFetch } from '@todoist/sdk-core'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { outlineFetch } from './outline-fetch.js'

vi.mock('@todoist/sdk-core', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@todoist/sdk-core')>()
    return { ...actual, getDefaultFetch: vi.fn(actual.getDefaultFetch) }
})

let server: Server | undefined

afterEach(async () => {
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()))
    server = undefined
})

async function serve(handler: Parameters<typeof createServer>[1]): Promise<string> {
    const listening = createServer(handler)
    server = listening
    await new Promise<void>((resolve) => listening.listen(0, '127.0.0.1', resolve))
    return `http://127.0.0.1:${(listening.address() as AddressInfo).port}`
}

describe('outlineFetch', () => {
    // Outline compresses its JSON. A transport that strips `content-encoding`
    // without decoding the body hands back gzip bytes and `json()` fails.
    it('decodes a gzipped JSON body', async () => {
        const url = await serve((req, res) => {
            res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'gzip' })
            res.end(gzipSync(JSON.stringify({ data: { method: req.method } })))
        })

        const response = await outlineFetch(`${url}/api/auth.info`, { method: 'POST' })

        expect(response.status).toBe(200)
        expect(await response.json()).toEqual({ data: { method: 'POST' } })
    })

    it('closes idle connections after 1ms, so the CLI exits once its last request is done', async () => {
        const url = await serve((_req, res) => res.end('ok'))

        await (await outlineFetch(url)).text()

        expect(getDefaultFetch).toHaveBeenCalledWith({ keepAliveTimeout: 1 })
    })
})
