import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { gzipSync } from 'node:zlib'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { outlineFetch } from './outline-fetch.js'

let server: Server | undefined

// These tests talk to a server on 127.0.0.1. `outlineFetch` honours the proxy
// variables, so a proxy set in the environment would take the requests.
beforeEach(() => {
    for (const name of ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy']) {
        vi.stubEnv(name, '')
    }
})

afterEach(async () => {
    vi.unstubAllEnvs()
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

    // undici keeps an idle connection open for 4s by default, which would hold
    // the process open that long after its last request.
    it('closes the connection once the response is read, so the CLI can exit', async () => {
        let closed = false
        const url = await serve((req, res) => {
            req.socket.once('close', () => {
                closed = true
            })
            res.end('ok')
        })

        await (await outlineFetch(url)).text()

        await vi.waitFor(() => expect(closed).toBe(true), { timeout: 1000, interval: 10 })
    })
})
