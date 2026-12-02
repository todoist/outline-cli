// `ol document update` edit modes over real HTTP: the real apiRequest and
// transport talk to a local server that answers like each Outline release range
import { type IncomingMessage, type Server, createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { captureConsole, createTestProgram } from '@todoist/cli-core/testing'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { type OutlineVersion, createOutlineServer } from '../_fixtures/outline-server.js'
import { captureProxyEnv, clearProxyEnv, restoreProxyEnv } from '../_fixtures/proxy-env.js'
import { mockOutlineAuthModule } from '../_fixtures/testing.js'

const instance = vi.hoisted(() => ({ baseUrl: '' }))

vi.mock('../lib/auth.js', () =>
    mockOutlineAuthModule({
        getBaseUrl: async () => instance.baseUrl,
        getRequestContext: async () => ({ baseUrl: instance.baseUrl }),
        proactiveRefresh: async () => undefined,
        reactiveRefresh: async () => false,
    }),
)

const originalProxyEnv = captureProxyEnv()

const changelog = {
    id: 'doc-id',
    title: 'Changelog',
    url: '/doc/changelog-abc123',
    urlId: 'abc123',
    text: '- Second entry\n- First entry\n',
    collectionId: 'col-id',
    updatedAt: '2026-01-01T00:00:00.000Z',
    revision: 3,
    comments: ['Second entry'],
}

let http: Server | undefined
const authorization: (string | undefined)[] = []

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
    let raw = ''
    for await (const chunk of req) raw += chunk
    return raw ? JSON.parse(raw) : {}
}

async function serve(version: OutlineVersion, doc: Partial<typeof changelog> = {}) {
    const outline = createOutlineServer(version, { ...changelog, ...doc })
    http = createServer(async (req, res) => {
        authorization.push(req.headers.authorization)
        const path = (req.url ?? '').replace(/^\/api\//, '')
        const reply = outline.handle(path, await readJson(req))
        res.writeHead(reply.status, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(reply.json))
    })
    const server = http
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    instance.baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    return outline
}

async function run(...args: string[]) {
    const { registerDocumentCommand } = await import('./document.js')
    const program = createTestProgram(registerDocumentCommand)
    await program.parseAsync(['node', 'ol', 'document', 'update', 'abc123', ...args])
}

describe('document update edit modes against a local Outline stub', () => {
    beforeEach(() => {
        clearProxyEnv()
        // The stored (mocked) account's token, not one from the shell
        vi.stubEnv('OUTLINE_API_TOKEN', '')
        captureConsole()
        authorization.length = 0
    })

    afterEach(async () => {
        const { resetDefaultDispatcherForTests } = await import('../transport/http-dispatcher.js')
        await resetDefaultDispatcherForTests()
        const server = http
        http = undefined
        if (server) await new Promise((resolve) => server.close(resolve))
        restoreProxyEnv(originalProxyEnv)
        vi.unstubAllEnvs()
        vi.restoreAllMocks()
        vi.resetModules()
    })

    it('Outline 1.0.0: --prepend and --edit-mode patch are refused before any write', async () => {
        const outline = await serve('1.0.0')

        await expect(run('--text', '- Entry', '--prepend')).rejects.toMatchObject({
            code: 'UNSUPPORTED_EDIT_MODE',
            message: '--prepend needs Outline 1.4.0 or later, which this server is not.',
        })
        await expect(
            run('--edit-mode', 'patch', '--find-text', 'First', '--text', 'Third'),
        ).rejects.toMatchObject({
            code: 'UNSUPPORTED_EDIT_MODE',
            message: '--edit-mode patch needs Outline 1.7.0 or later, which this server is not.',
        })

        expect(outline.writes()).toEqual([])
        expect(outline.stored.text).toBe('- Second entry\n- First entry\n')
        expect(outline.stored.comments).toEqual(['Second entry'])
    })

    it('Outline 1.0.0: --append adds the text right after a body without a trailing newline', async () => {
        const outline = await serve('1.0.0', { text: '- Earlier entry' })

        await run('--text', '\n- Entry', '--append')

        expect(outline.stored.text).toBe('- Earlier entry\n- Entry')
        expect(outline.writes()).toEqual([
            { id: 'doc-id', text: '\n- Entry', editMode: 'append', append: true },
        ])
    })

    it('Outline 1.4.0: --prepend is applied by the server, keeping comments', async () => {
        const outline = await serve('1.4.0')

        await run('--text', '- Third entry', '--prepend')

        expect(outline.writes()).toEqual([
            { id: 'doc-id', text: '- Third entry', editMode: 'prepend' },
        ])
        expect(outline.stored.text).toBe('- Third entry\n\n- Second entry\n- First entry\n')
        expect(outline.stored.comments).toEqual(['Second entry'])
    })

    it('Outline 1.4.0: --edit-mode patch is refused before any write', async () => {
        const outline = await serve('1.4.0')

        await expect(
            run('--edit-mode', 'patch', '--find-text', 'First', '--text', 'Third'),
        ).rejects.toMatchObject({ code: 'UNSUPPORTED_EDIT_MODE' })

        expect(outline.writes()).toEqual([])
    })

    it('Outline 1.7.0: --edit-mode patch changes only the passage, keeping a save made after the read', async () => {
        const outline = await serve('1.7.0')
        outline.saveBefore('documents.update', (doc) => {
            doc.text += '- Concurrent entry\n'
        })

        await run('--edit-mode', 'patch', '--find-text', 'First entry', '--text', 'Edited entry')

        expect(outline.stored.text).toBe('- Second entry\n- Edited entry\n- Concurrent entry\n')
        expect(outline.stored.comments).toEqual(['Second entry'])
    })

    it('Outline 1.10.0: --edit-mode patch fails without writing when a save lands after the read', async () => {
        const outline = await serve('1.10.0')
        outline.saveBefore('documents.update', (doc) => {
            doc.text += '- Concurrent entry\n'
        })

        await expect(
            run('--edit-mode', 'patch', '--find-text', 'First entry', '--text', 'Edited entry'),
        ).rejects.toThrow('API error: Document has been modified since the provided revision')

        expect(outline.stored.text).toBe('- Second entry\n- First entry\n- Concurrent entry\n')
        expect(outline.stored.comments).toEqual(['Second entry'])
    })

    it('Outline 1.10.0: --prepend is applied by the server, and every request carries the token', async () => {
        const outline = await serve('1.10.0')

        await run('--text', '- Third entry', '--prepend')

        expect(outline.stored.text).toBe('- Third entry\n\n- Second entry\n- First entry\n')
        expect(outline.requests.map((r) => r.path)).toEqual([
            'documents.info',
            'documents.update',
            'documents.update',
        ])
        expect(authorization).toEqual([
            'Bearer test-token',
            'Bearer test-token',
            'Bearer test-token',
        ])
    })
})
