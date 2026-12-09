import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { captureConsole } from '@todoist/cli-core/testing'
import { Command } from 'commander'
import { type MockInstance, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TWO_USER_CONFIG } from './_fixtures/auth.js'
import { captureProxyEnv, clearProxyEnv, restoreProxyEnv } from './_fixtures/proxy-env.js'
import { lines } from './_fixtures/testing.js'

// Runs the real entrypoint (`src/index.ts`: the `--user` selector, Commander,
// the top-level error handler) against local Outline stand-ins, so the whole
// path from argv to the HTTP request and back to the printed output is real.

const TMP = join(tmpdir(), `ol-index-test-${process.pid}`)
const TEST_CONFIG_DIR = join(TMP, 'xdg', 'outline-cli')

type Received = { path?: string; authorization?: string; body: string }
type Instance = { server: Server; url: string; received: Received[] }

const ENV_KEYS = [
    'OUTLINE_API_TOKEN',
    'OUTLINE_URL',
    'OUTLINE_OAUTH_CLIENT_ID',
    'XDG_CONFIG_HOME',
] as const

let instances: Instance[] = []
let savedEnv: Map<string, string | undefined>
let proxyEnv: ReturnType<typeof captureProxyEnv>
let savedArgv: string[]
let savedCwd: string
let log: MockInstance
let stderr: MockInstance

/** A local server standing in for an Outline instance; `respond` answers every request. */
async function startInstance(respond: (res: ServerResponse) => void): Promise<Instance> {
    const received: Received[] = []
    const server: Server = await new Promise((resolve) => {
        const s = createServer((req: IncomingMessage, res) => {
            const request: Received = {
                path: req.url,
                authorization: req.headers.authorization,
                body: '',
            }
            received.push(request)
            req.on('data', (chunk) => {
                request.body += String(chunk)
            })
            req.on('end', () => respond(res))
        })
        s.listen(0, '127.0.0.1', () => resolve(s))
    })
    const { port } = server.address() as AddressInfo
    const instance = { server, url: `http://127.0.0.1:${port}`, received }
    instances.push(instance)
    return instance
}

function json(status: number, body: unknown) {
    return (res: ServerResponse) => {
        res.writeHead(status, { 'content-type': 'application/json' })
        res.end(JSON.stringify(body))
    }
}

/**
 * Run `ol <args>` through `src/index.ts`. Resolves with the exit code the
 * error handler passed to `process.exit`, or `undefined` when it never ran.
 */
async function runCli(...args: string[]): Promise<number | undefined> {
    process.argv = ['node', 'ol', ...args]
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never)
    const parse = vi.spyOn(Command.prototype, 'parseAsync')
    vi.resetModules()

    await import('./index.js')

    // index.ts attaches its error handler to this promise first, so by the
    // time this await settles the handler has already run.
    const parsed = parse.mock.results[0]?.value as Promise<unknown> | undefined
    await parsed?.catch(() => undefined)
    return exit.mock.calls[0]?.[0] as number | undefined
}

beforeEach(() => {
    mkdirSync(TEST_CONFIG_DIR, { recursive: true })
    savedEnv = new Map(ENV_KEYS.map((key) => [key, process.env[key]]))
    for (const key of ENV_KEYS) delete process.env[key]
    process.env.XDG_CONFIG_HOME = join(TMP, 'xdg')
    proxyEnv = captureProxyEnv()
    clearProxyEnv()
    savedArgv = process.argv
    savedCwd = process.cwd()
    log = captureConsole()
    stderr = captureConsole('error')
})

afterEach(async () => {
    process.chdir(savedCwd)
    process.argv = savedArgv
    for (const [key, value] of savedEnv) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
    }
    restoreProxyEnv(proxyEnv)
    vi.restoreAllMocks()
    for (const { server } of instances) {
        server.closeAllConnections()
        await new Promise<void>((resolve) => server.close(() => resolve()))
    }
    instances = []
    rmSync(TMP, { recursive: true, force: true })
})

describe('ol --user with two accounts', () => {
    async function signInBoth(): Promise<{ ada: Instance; bob: Instance }> {
        const ada = await startInstance(json(200, { data: [{ id: 'from-ada' }] }))
        const bob = await startInstance(json(200, { data: [{ id: 'from-bob' }] }))
        const [adaUser, bobUser] = TWO_USER_CONFIG.users ?? []
        const config = {
            ...TWO_USER_CONFIG,
            users: [
                { ...adaUser, base_url: ada.url },
                { ...bobUser, base_url: bob.url },
            ],
        }
        writeFileSync(join(TEST_CONFIG_DIR, 'config.json'), JSON.stringify(config))
        return { ada, bob }
    }

    it('sends the request to the root --user account when a --file value looks like --user', async () => {
        const { ada, bob } = await signInBoth()
        // A request file literally named `--user=Ada`, read from the working directory.
        const cwd = join(TMP, 'cwd')
        mkdirSync(cwd)
        writeFileSync(join(cwd, '--user=Ada'), '{"limit": 1}')
        process.chdir(cwd)

        const code = await runCli('--user', 'Bob', 'api', 'users.list', '--file', '--user=Ada')

        expect(lines(stderr)).toEqual([])
        expect(code).toBeUndefined()
        expect(ada.received).toEqual([])
        expect(bob.received).toEqual([
            { path: '/api/users.list', authorization: 'Bearer tok-bob', body: '{"limit":1}' },
        ])
        expect(JSON.parse(lines(log).join('\n'))).toEqual([{ id: 'from-bob' }])
    })

    it('uses the default account when --user only appears after the command', async () => {
        const { ada, bob } = await signInBoth()
        const cwd = join(TMP, 'cwd')
        mkdirSync(cwd)
        writeFileSync(join(cwd, '--user=Bob'), '{}')
        process.chdir(cwd)

        const code = await runCli('api', 'users.list', '--file', '--user=Bob')

        expect(code).toBeUndefined()
        expect(bob.received).toEqual([])
        expect(ada.received).toEqual([
            { path: '/api/users.list', authorization: 'Bearer tok-ada', body: '{}' },
        ])
    })
})

describe('ol api through the entrypoint', () => {
    async function signInWithToken(respond: (res: ServerResponse) => void): Promise<Instance> {
        const instance = await startInstance(respond)
        process.env.OUTLINE_API_TOKEN = 'env-token'
        process.env.OUTLINE_URL = instance.url
        return instance
    }

    it('--json: a failed request exits 1 with a JSON error envelope on stderr', async () => {
        const instance = await signInWithToken(
            json(404, { ok: false, error: 'not_found', message: 'Resource not found' }),
        )

        const code = await runCli('api', 'users.info', '--data', '{"id": "nope"}', '--json')

        expect(code).toBe(1)
        expect(instance.received).toHaveLength(1)
        expect(log).not.toHaveBeenCalled()
        expect(lines(stderr)).toHaveLength(1)
        expect(JSON.parse(lines(stderr)[0])).toEqual({
            error: {
                code: 'API_REQUEST_FAILED',
                message: 'API error: Resource not found',
                hints: ['Outline API reference: https://www.getoutline.com/developers'],
            },
        })
    })

    it('prints null for a 204 No Content success', async () => {
        const instance = await signInWithToken((res) => {
            res.writeHead(204)
            res.end()
        })

        const code = await runCli('api', 'shares.info', '--data', '{"documentId": "doc-1"}')

        expect(code).toBeUndefined()
        expect(instance.received).toEqual([
            {
                path: '/api/shares.info',
                authorization: 'Bearer env-token',
                body: '{"documentId":"doc-1"}',
            },
        ])
        expect(lines(log)).toEqual(['null'])
        expect(stderr).not.toHaveBeenCalled()
    })

    it('--json: a response that is not JSON is reported without quoting it', async () => {
        await signInWithToken((res) => {
            res.writeHead(200, { 'content-type': 'text/plain' })
            res.end('top secret file contents')
        })

        const code = await runCli('api', 'attachments.redirect', '--data', '{"id": "a"}', '--json')

        expect(code).toBe(1)
        expect(log).not.toHaveBeenCalled()
        expect(lines(stderr).join('\n')).not.toContain('secret')
        expect(JSON.parse(lines(stderr)[0])).toMatchObject({
            error: {
                code: 'API_REQUEST_FAILED',
                message: 'attachments.redirect did not return JSON.',
            },
        })
    })

    it('documents.empty_trash without --confirm exits 1 before any request', async () => {
        const instance = await signInWithToken(json(200, { success: true }))

        const code = await runCli('api', 'documents.empty_trash', '--json')

        expect(code).toBe(1)
        expect(instance.received).toEqual([])
        expect(JSON.parse(lines(stderr)[0])).toMatchObject({
            error: { code: 'CONFIRMATION_REQUIRED' },
        })
    })
})
