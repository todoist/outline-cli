import { captureConsole, createTestProgram, mockStdin } from '@todoist/cli-core/testing'
import { type MockInstance, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { type OutlineVersion, createOutlineServer } from '../_fixtures/outline-server.js'
import { lines, mockOutlineAuthModule } from '../_fixtures/testing.js'

vi.mock('../lib/auth.js', () => mockOutlineAuthModule())

vi.mock('../lib/api.js', () => ({
    apiRequest: vi.fn(),
}))

const changelog = {
    id: 'doc-id',
    title: 'Changelog',
    url: '/doc/changelog-abc123',
    urlId: 'abc123',
    text: '- Second entry\n- First entry\n',
    collectionId: 'col-id',
    updatedAt: '2026-01-01T00:00:00.000Z',
    revision: 3,
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

async function mockApi() {
    const { apiRequest } = await import('../lib/api.js')
    const mock = apiRequest as ReturnType<typeof vi.fn>
    mock.mockImplementation((endpoint: string) => {
        if (endpoint === 'documents.info' || endpoint === 'documents.update') {
            return Promise.resolve({ data: changelog })
        }
        return Promise.reject(new Error(`Unexpected endpoint: ${endpoint}`))
    })
    return mock
}

function apiError(status: number, message: string) {
    return Object.assign(new Error(`API error: ${message}`), { status })
}

// Answers apiRequest as an Outline server of `version` would, throwing an
// error that carries the HTTP status for a failed reply, as apiRequest does
async function mockOutline(
    version: OutlineVersion,
    doc: Partial<typeof changelog> & { comments?: string[] } = {},
    options: { missingStatus?: 403 | 404 } = {},
) {
    const server = createOutlineServer(version, { ...changelog, ...doc }, options)
    const { apiRequest } = await import('../lib/api.js')
    const mock = apiRequest as ReturnType<typeof vi.fn>
    mock.mockImplementation(async (path: string, body: Record<string, unknown> = {}) => {
        const reply = server.handle(path, { ...body })
        if (reply.status >= 400) throw apiError(reply.status, String(reply.json.message))
        return { data: reply.json.data }
    })
    return server
}

async function runOn(ref: string, ...args: string[]) {
    const { registerDocumentCommand } = await import('./document.js')
    const program = createTestProgram(registerDocumentCommand)
    await program.parseAsync(['node', 'ol', 'document', 'update', ref, ...args])
}

async function run(...args: string[]) {
    await runOn('abc123', ...args)
}

describe('document update edit modes', () => {
    let log: MockInstance

    beforeEach(() => {
        log = captureConsole()
    })

    afterEach(() => {
        vi.clearAllMocks()
        vi.restoreAllMocks()
        // Server support is remembered per process; each test is a new process
        vi.resetModules()
    })

    it('--prepend has Outline insert the text above the body', async () => {
        const server = await mockOutline('1.10.0')

        await run('--text', '# 2026-11-28\n\n- New entry\n', '--prepend')

        expect(server.writes()).toEqual([
            { id: 'doc-id', text: '# 2026-11-28\n\n- New entry\n', editMode: 'prepend' },
        ])
        expect(server.stored.text).toBe(
            '# 2026-11-28\n\n- New entry\n\n- Second entry\n- First entry\n',
        )
        expect(lines(log)[0]).toContain('Updated: Changelog')
    })

    it('--prepend first asks the server about prepend with an update that names no document', async () => {
        const server = await mockOutline('1.10.0')

        await run('--text', '- Entry', '--prepend')

        const probes = server.requests.filter(
            (r) => r.path === 'documents.update' && r.body.id !== 'doc-id',
        )
        expect(probes).toEqual([
            {
                path: 'documents.update',
                body: { id: expect.stringMatching(UUID), editMode: 'prepend' },
            },
        ])
    })

    it.each<OutlineVersion>(['1.4.0', '1.7.0', '1.10.0'])(
        '--prepend on Outline %s keeps the body and its comments',
        async (version) => {
            const server = await mockOutline(version, { comments: ['First entry'] })

            await run('--text', '- Third entry\n', '--prepend')

            expect(server.stored.text).toBe('- Third entry\n\n- Second entry\n- First entry\n')
            expect(server.stored.comments).toEqual(['First entry'])
        },
    )

    it.each<OutlineVersion>(['1.7.0', '1.10.0'])(
        '--edit-mode patch on Outline %s keeps the comments on untouched passages',
        async (version) => {
            const server = await mockOutline(version, { comments: ['Second entry'] })

            await run('--edit-mode', 'patch', '--find-text', 'First', '--text', 'Third')

            expect(server.stored.text).toBe('- Second entry\n- Third entry\n')
            expect(server.stored.comments).toEqual(['Second entry'])
        },
    )

    const prependHints = [
        'Add the text at the end with --append instead, which every version supports',
        'Make the change in the Outline editor: ol doc open abc123',
    ]
    const patchHints = ['Make the change in the Outline editor: ol doc open abc123']

    it.each<[string[], OutlineVersion, string, string[]]>([
        [['--prepend'], '1.0.0', '--prepend needs Outline 1.4.0 or later', prependHints],
        [
            ['--edit-mode', 'prepend'],
            '1.0.0',
            '--edit-mode prepend needs Outline 1.4.0 or later',
            prependHints,
        ],
        [
            ['--edit-mode', 'patch', '--find-text', 'First'],
            '1.0.0',
            '--edit-mode patch needs Outline 1.7.0 or later',
            patchHints,
        ],
        [
            ['--edit-mode', 'patch', '--find-text', 'First'],
            '1.4.0',
            '--edit-mode patch needs Outline 1.7.0 or later',
            patchHints,
        ],
    ])(
        '%j on Outline %s is refused with UNSUPPORTED_EDIT_MODE without writing',
        async (flags, version, message, hints) => {
            const server = await mockOutline(version, { comments: ['First entry'] })

            await expect(run('--text', 'Third', ...flags)).rejects.toMatchObject({
                code: 'UNSUPPORTED_EDIT_MODE',
                message: `${message}, which this server is not.`,
                hints,
            })
            expect(server.writes()).toEqual([])
            expect(server.stored.text).toBe('- Second entry\n- First entry\n')
            expect(server.stored.comments).toEqual(['First entry'])
        },
    )

    it('--prepend refuses a server that answers the check with 403', async () => {
        const server = await mockOutline('1.0.0', {}, { missingStatus: 403 })

        await expect(run('--text', '- Entry', '--prepend')).rejects.toMatchObject({
            code: 'UNSUPPORTED_EDIT_MODE',
        })
        expect(server.writes()).toEqual([])
    })

    it('--prepend refuses a server that accepts the check, as it cannot have read editMode', async () => {
        const apiRequest = await mockApi()

        await expect(run('--text', '- Entry', '--prepend')).rejects.toMatchObject({
            code: 'UNSUPPORTED_EDIT_MODE',
        })
        expect(apiRequest).toHaveBeenCalledTimes(2)
        expect(apiRequest).toHaveBeenLastCalledWith('documents.update', {
            id: expect.stringMatching(UUID),
            editMode: 'prepend',
        })
    })

    it('--prepend stops on a server error during the check, without writing', async () => {
        const apiRequest = await mockApi()
        apiRequest.mockImplementation(async (path: string, body: { id?: string }) => {
            if (path === 'documents.info') return { data: changelog }
            if (body.id !== 'doc-id') throw apiError(500, 'Server exploded')
            throw new Error('wrote the document')
        })

        await expect(run('--text', '- Entry', '--prepend')).rejects.toThrow(
            'API error: Server exploded',
        )
    })

    it('--prepend on Outline 1.4.0 keeps a save that lands before the write', async () => {
        const server = await mockOutline('1.4.0')
        server.saveBefore('documents.update', (doc) => {
            doc.text = `- Concurrent entry\n${doc.text}`
        })

        await run('--text', '- Entry', '--prepend')

        expect(server.stored.text).toBe(
            '- Entry\n\n- Concurrent entry\n- Second entry\n- First entry\n',
        )
    })

    it('--prepend --if-updated-at sends the revision checked', async () => {
        const server = await mockOutline('1.10.0')

        await run('--text', '- Entry', '--prepend', '--if-updated-at', '2026-01-01T00:00:00.000Z')

        expect(server.writes()).toEqual([
            { id: 'doc-id', text: '- Entry', editMode: 'prepend', lastRevision: 3 },
        ])
    })

    it('--prepend --stdin inserts the piped markdown as given', async () => {
        const server = await mockOutline('1.10.0')
        mockStdin('# Standup\n\n- Shipped edit modes\n')

        await run('--stdin', '--prepend')

        expect(server.writes()).toEqual([
            {
                id: 'doc-id',
                text: '# Standup\n\n- Shipped edit modes\n',
                editMode: 'prepend',
            },
        ])
    })

    it('--edit-mode patch has Outline replace the passage, pinned to the revision read', async () => {
        const server = await mockOutline('1.10.0')

        await run('--edit-mode', 'patch', '--find-text', 'First entry', '--text', 'Edited entry')

        expect(server.writes()).toEqual([
            {
                id: 'doc-id',
                text: 'Edited entry',
                editMode: 'patch',
                findText: 'First entry',
                lastRevision: 3,
            },
        ])
        expect(server.stored.text).toBe('- Second entry\n- Edited entry\n')
    })

    it('--edit-mode patch first asks the server about patch with an update that names no document', async () => {
        const server = await mockOutline('1.10.0')

        await run('--edit-mode', 'patch', '--find-text', 'First', '--text', 'Third')

        expect(server.requests[1]).toEqual({
            path: 'documents.update',
            body: { id: expect.stringMatching(UUID), editMode: 'patch' },
        })
    })

    it('--edit-mode patch on Outline 1.10.0 fails without writing when a save lands after the read', async () => {
        const server = await mockOutline('1.10.0')
        server.saveBefore('documents.update', (doc) => {
            doc.text = `- First entry draft\n${doc.text}`
        })

        await expect(
            run('--edit-mode', 'patch', '--find-text', 'First entry', '--text', 'Edited entry'),
        ).rejects.toThrow('API error: Document has been modified since the provided revision')

        expect(server.stored.text).toBe('- First entry draft\n- Second entry\n- First entry\n')
    })

    it('--edit-mode patch on Outline 1.7.0 changes only the passage, keeping a save made after the read', async () => {
        const server = await mockOutline('1.7.0')
        server.saveBefore('documents.update', (doc) => {
            doc.text += '- Concurrent entry\n'
        })

        await run('--edit-mode', 'patch', '--find-text', 'First entry', '--text', 'Edited entry')

        expect(server.stored.text).toBe('- Second entry\n- Edited entry\n- Concurrent entry\n')
    })

    it('--edit-mode patch reads the body when the document was found by name without it', async () => {
        const server = await mockOutline('1.10.0', { title: 'Team changelog' })

        await runOn(
            'Team changelog',
            '--edit-mode',
            'patch',
            '--find-text',
            'First',
            '--text',
            'Third',
        )

        expect(server.requests.map((r) => r.path)).toEqual([
            'documents.list',
            'documents.update',
            'documents.info',
            'documents.update',
        ])
        expect(server.writes()).toEqual([
            { id: 'doc-id', text: 'Third', editMode: 'patch', findText: 'First', lastRevision: 3 },
        ])
    })

    it('--edit-mode patch --if-updated-at pins the revision checked, not a later read', async () => {
        const server = await mockOutline('1.10.0', { title: 'Team changelog' })
        server.saveBefore('documents.info', (doc) => {
            doc.text += '- Concurrent entry\n'
        })

        await expect(
            runOn(
                'Team changelog',
                '--edit-mode',
                'patch',
                '--find-text',
                'First',
                '--text',
                'Third',
                '--if-updated-at',
                '2026-01-01T00:00:00.000Z',
            ),
        ).rejects.toThrow('API error: Document has been modified since the provided revision')

        expect(server.writes()).toEqual([
            { id: 'doc-id', text: 'Third', editMode: 'patch', findText: 'First', lastRevision: 3 },
        ])
        expect(server.stored.text).toBe('- Second entry\n- First entry\n- Concurrent entry\n')
    })

    it('--edit-mode patch with an empty --text deletes the found text', async () => {
        const server = await mockOutline('1.10.0')

        await run('--edit-mode', 'patch', '--find-text', '- First entry\n', '--text', '')

        expect(server.writes()).toEqual([
            {
                id: 'doc-id',
                text: '',
                editMode: 'patch',
                findText: '- First entry\n',
                lastRevision: 3,
            },
        ])
        expect(server.stored.text).toBe('- Second entry\n')
    })

    it.each([
        [
            'Missing entry',
            'TEXT_NOT_FOUND',
            'The document does not contain the --find-text.',
            'Match the text field of ol doc get abc123 --json --full, which leaves out the title',
        ],
        [
            ' entry',
            'TEXT_NOT_UNIQUE',
            'The --find-text appears more than once.',
            'Include surrounding text in --find-text so it matches one passage',
        ],
    ])(
        '--edit-mode patch --find-text %j is refused with %s before writing',
        async (findText, code, message, hint) => {
            const server = await mockOutline('1.10.0')

            await expect(
                run('--edit-mode', 'patch', '--find-text', findText, '--text', 'new'),
            ).rejects.toMatchObject({ code, message, hints: [hint] })
            expect(server.writes()).toEqual([])
        },
    )

    it('--edit-mode patch does not match the title line that doc get --raw prints', async () => {
        const server = await mockOutline('1.10.0')

        await expect(
            run('--edit-mode', 'patch', '--find-text', '# Changelog', '--text', '# Log'),
        ).rejects.toMatchObject({
            code: 'TEXT_NOT_FOUND',
            hints: [
                'Match the text field of ol doc get abc123 --json --full, which leaves out the title',
            ],
        })
        expect(server.writes()).toEqual([])
    })

    it('--append adds the text at the end with the version-safe append flag', async () => {
        const apiRequest = await mockApi()

        await run('--text', '# Footer\n\nLast line', '--append')

        expect(apiRequest).toHaveBeenLastCalledWith('documents.update', {
            id: 'doc-id',
            text: '# Footer\n\nLast line',
            editMode: 'append',
            append: true,
        })
    })

    it.each<OutlineVersion>(['1.0.0', '1.4.0', '1.10.0'])(
        '--append on Outline %s keeps the body and its comments, without asking the server first',
        async (version) => {
            const server = await mockOutline(version, { comments: ['First entry'] })

            await run('--text', '- Third entry\n', '--append')

            expect(server.stored.text).toBe('- Second entry\n- First entry\n- Third entry\n')
            expect(server.stored.comments).toEqual(['First entry'])
            expect(server.requests.map((r) => r.path)).toEqual([
                'documents.info',
                'documents.update',
            ])
        },
    )

    it.each([
        ['- Entry', '- Earlier entry- Entry'],
        ['\n- Entry', '- Earlier entry\n- Entry'],
        ['\n\nNew paragraph', '- Earlier entry\n\nNew paragraph'],
    ])(
        '--append %j to a body without a trailing newline goes right after it',
        async (text, expected) => {
            const server = await mockOutline('1.0.0', { text: '- Earlier entry' })

            await run('--text', text, '--append')

            expect(server.stored.text).toBe(expected)
        },
    )

    it('--append --stdin keeps the leading blank line that separates the entry', async () => {
        const server = await mockOutline('1.0.0', { text: '- Earlier entry' })
        mockStdin('\n\n- Entry\n')

        await run('--stdin', '--append')

        expect(server.stored.text).toBe('- Earlier entry\n\n- Entry\n')
    })

    it.each([
        ['prepend', { text: 'entry', editMode: 'prepend' }],
        ['append', { text: 'entry', editMode: 'append', append: true }],
    ])('--edit-mode %s sends the same request as the shorthand flag', async (mode, expected) => {
        const server = await mockOutline('1.10.0')

        await run('--text', 'entry', '--edit-mode', mode)

        expect(server.writes()).toEqual([{ id: 'doc-id', ...expected }])
    })

    it('--edit-mode replace with an empty --text clears the body', async () => {
        const apiRequest = await mockApi()

        await run('--edit-mode', 'replace', '--text', '')

        expect(apiRequest).toHaveBeenLastCalledWith('documents.update', {
            id: 'doc-id',
            text: '',
            editMode: 'replace',
        })
    })

    it('--edit-mode replace with an empty --text and --title clears the body and renames', async () => {
        const apiRequest = await mockApi()

        await run('--edit-mode', 'replace', '--text', '', '--title', 'Empty')

        expect(apiRequest).toHaveBeenLastCalledWith('documents.update', {
            id: 'doc-id',
            title: 'Empty',
            text: '',
            editMode: 'replace',
        })
    })

    it('--edit-mode replace still takes the title from a leading heading', async () => {
        const apiRequest = await mockApi()

        await run('--edit-mode', 'replace', '--text', '# Release notes\n\nAll new body')

        expect(apiRequest).toHaveBeenLastCalledWith('documents.update', {
            id: 'doc-id',
            title: 'Release notes',
            text: 'All new body',
            editMode: 'replace',
        })
    })

    it('--append with --title renames the document and appends the text', async () => {
        const apiRequest = await mockApi()

        await run('--title', 'Changelog 2026', '--text', '- Entry', '--append')

        expect(apiRequest).toHaveBeenLastCalledWith('documents.update', {
            id: 'doc-id',
            title: 'Changelog 2026',
            text: '- Entry',
            editMode: 'append',
            append: true,
        })
    })

    it('--append --if-updated-at sends lastRevision with the append', async () => {
        const apiRequest = await mockApi()

        await run('--text', '- Entry', '--append', '--if-updated-at', '2026-01-01T00:00:00.000Z')

        expect(apiRequest).toHaveBeenLastCalledWith('documents.update', {
            id: 'doc-id',
            text: '- Entry',
            editMode: 'append',
            append: true,
            lastRevision: 3,
        })
    })

    it('--append --json prints the updated document', async () => {
        await mockApi()

        await run('--text', '- Entry', '--append', '--json')

        expect(JSON.parse(lines(log)[0])).toEqual({
            id: 'doc-id',
            title: 'Changelog',
            urlId: 'abc123',
            collectionId: 'col-id',
            updatedAt: '2026-01-01T00:00:00.000Z',
        })
    })

    it.each([
        [['--prepend', '--append']],
        [['--prepend', '--edit-mode', 'append']],
        [['--append', '--edit-mode', 'replace']],
    ])('%j is refused with CONFLICTING_OPTIONS before any API call', async (flags) => {
        const apiRequest = await mockApi()

        await expect(run('--text', 'entry', ...flags)).rejects.toMatchObject({
            code: 'CONFLICTING_OPTIONS',
            message: '--prepend, --append and --edit-mode are mutually exclusive.',
        })
        expect(apiRequest).not.toHaveBeenCalled()
    })

    it('an unknown --edit-mode is refused with INVALID_EDIT_MODE before any API call', async () => {
        const apiRequest = await mockApi()

        await expect(run('--text', 'entry', '--edit-mode', 'insert')).rejects.toMatchObject({
            code: 'INVALID_EDIT_MODE',
            message: '--edit-mode must be prepend, append, patch or replace, got "insert".',
        })
        expect(apiRequest).not.toHaveBeenCalled()
    })

    it('--edit-mode patch without --find-text is refused before any API call', async () => {
        const apiRequest = await mockApi()

        await expect(run('--text', 'entry', '--edit-mode', 'patch')).rejects.toMatchObject({
            code: 'MISSING_OPTION',
            message: '--edit-mode patch requires --find-text.',
        })
        expect(apiRequest).not.toHaveBeenCalled()
    })

    it('--edit-mode patch with an empty --find-text is refused before any API call', async () => {
        const apiRequest = await mockApi()

        await expect(
            run('--text', 'entry', '--edit-mode', 'patch', '--find-text', ''),
        ).rejects.toMatchObject({
            code: 'MISSING_OPTION',
            message: '--edit-mode patch requires --find-text.',
        })
        expect(apiRequest).not.toHaveBeenCalled()
    })

    it.each([[['--append']], [[]]])(
        '--find-text with %j is refused before any API call',
        async (flags) => {
            const apiRequest = await mockApi()

            await expect(
                run('--text', 'entry', '--find-text', 'old', ...flags),
            ).rejects.toMatchObject({
                code: 'MISSING_OPTION',
                message: '--find-text requires --edit-mode patch.',
            })
            expect(apiRequest).not.toHaveBeenCalled()
        },
    )

    it.each([
        [['--prepend'], '--prepend'],
        [['--append'], '--append'],
        [['--edit-mode', 'replace'], '--edit-mode replace'],
        [['--edit-mode', 'patch', '--find-text', 'old'], '--edit-mode patch'],
    ])('%j without text is refused before any API call', async (flags, flag) => {
        const apiRequest = await mockApi()

        await expect(run(...flags)).rejects.toMatchObject({
            code: 'MISSING_OPTION',
            message: `${flag} needs text from --text, --file or --stdin.`,
        })
        expect(apiRequest).not.toHaveBeenCalled()
    })

    it.each([
        [['--prepend'], '--prepend'],
        [['--append'], '--append'],
    ])('%j with an empty --text is refused before any API call', async (flags, flag) => {
        const apiRequest = await mockApi()

        await expect(run('--text', '', ...flags)).rejects.toMatchObject({
            code: 'MISSING_OPTION',
            message: `${flag} needs text from --text, --file or --stdin.`,
        })
        expect(apiRequest).not.toHaveBeenCalled()
    })
})
