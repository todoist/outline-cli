import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import { captureConsole, createTestProgram, mockStdin } from '@todoist/cli-core/testing'
import { NetworkError } from '@todoist/sdk-core'
import {
    type MockInstance,
    afterAll,
    afterEach,
    beforeAll,
    beforeEach,
    describe,
    expect,
    it,
    vi,
} from 'vitest'
import { lines, mockOutlineAuthModule } from '../_fixtures/testing.js'
import { BaseCliError, CliError } from '../lib/errors.js'
import { formatErrorJson } from '../lib/output.js'

vi.mock('../lib/auth.js', () => mockOutlineAuthModule())

vi.mock('../lib/api.js', () => ({
    apiRequest: vi.fn(),
}))

// Every call lets the method answer 204 No Content (e.g. `shares.info`).
const NO_CONTENT = { allowNoContent: true }

const TMP = join(tmpdir(), `ol-api-test-${process.pid}`)

const users = [
    { id: 'user-1', name: 'Ada', email: 'ada@example.com' },
    { id: 'user-2', name: 'Bob', email: 'bob@example.com' },
]

async function mockApi() {
    const { apiRequest } = await import('../lib/api.js')
    return apiRequest as ReturnType<typeof vi.fn>
}

function output(spy: MockInstance): string[] {
    return lines(spy).map((line) => stripVTControlCharacters(line))
}

async function run(...args: string[]) {
    const { registerApiCommand } = await import('./api.js')
    const program = createTestProgram(registerApiCommand)
    await program.parseAsync(['node', 'ol', 'api', ...args])
}

describe('api command', () => {
    let log: MockInstance

    beforeAll(() => {
        mkdirSync(TMP, { recursive: true })
    })

    afterAll(() => {
        rmSync(TMP, { recursive: true, force: true })
    })

    beforeEach(() => {
        log = captureConsole()
    })

    afterEach(() => {
        vi.clearAllMocks()
        vi.restoreAllMocks()
    })

    describe('request', () => {
        it('sends the --data object as the body and prints the result data as JSON', async () => {
            const apiRequest = await mockApi()
            apiRequest.mockResolvedValue({ data: users })

            await run('users.list', '--data', '{"limit": 10, "filter": "active"}')

            expect(apiRequest).toHaveBeenCalledWith(
                'users.list',
                {
                    limit: 10,
                    filter: 'active',
                },
                NO_CONTENT,
            )
            expect(JSON.parse(lines(log).join('\n'))).toEqual(users)
        })

        it('sends an empty object when no body is given', async () => {
            const apiRequest = await mockApi()
            apiRequest.mockResolvedValue({ data: { user: { id: 'user-1' } } })

            await run('auth.info')

            expect(apiRequest).toHaveBeenCalledWith('auth.info', {}, NO_CONTENT)
            expect(JSON.parse(lines(log).join('\n'))).toEqual({ user: { id: 'user-1' } })
        })

        it('reads the body from --file', async () => {
            const apiRequest = await mockApi()
            apiRequest.mockResolvedValue({ data: { id: 'share-1', published: true } })
            const file = join(TMP, 'share.json')
            writeFileSync(file, '{"documentId": "doc-1", "published": true}\n')

            await run('shares.create', '--file', file)

            expect(apiRequest).toHaveBeenCalledWith(
                'shares.create',
                {
                    documentId: 'doc-1',
                    published: true,
                },
                NO_CONTENT,
            )
            expect(JSON.parse(lines(log).join('\n'))).toEqual({ id: 'share-1', published: true })
        })

        it('reads the body from --stdin', async () => {
            const apiRequest = await mockApi()
            apiRequest.mockResolvedValue({ data: [] })
            mockStdin(['{"documentId": ', '"doc-1"}\n'])

            await run('revisions.list', '--stdin')

            expect(apiRequest).toHaveBeenCalledWith(
                'revisions.list',
                { documentId: 'doc-1' },
                NO_CONTENT,
            )
        })

        it.each([['/api/users.list'], ['api/users.list'], ['/users.list']])(
            'accepts the method written as %s',
            async (method) => {
                const apiRequest = await mockApi()
                apiRequest.mockResolvedValue({ data: [] })

                await run(method)

                expect(apiRequest).toHaveBeenCalledWith('users.list', {}, NO_CONTENT)
            },
        )

        it('accepts camelCase resources and snake_case actions', async () => {
            const apiRequest = await mockApi()
            apiRequest.mockResolvedValue({ data: {} })

            await run('collections.add_user', '--data', '{"id": "col-1", "userId": "user-1"}')

            expect(apiRequest).toHaveBeenCalledWith(
                'collections.add_user',
                {
                    id: 'col-1',
                    userId: 'user-1',
                },
                NO_CONTENT,
            )
        })
    })

    describe('input errors (before any API call)', () => {
        it.each([
            [['--data', '{}', '--stdin']],
            [['--file', './body.json', '--stdin']],
            [['--data', '{}', '--file', './body.json']],
        ])('%j fails with CONFLICTING_OPTIONS', async (flags) => {
            const apiRequest = await mockApi()
            mockStdin('{}')

            await expect(run('users.list', ...flags)).rejects.toMatchObject({
                code: 'CONFLICTING_OPTIONS',
                message: '--data, --file and --stdin are mutually exclusive.',
            })
            expect(apiRequest).not.toHaveBeenCalled()
        })

        it.each([
            ['../auth.info'],
            ['users'],
            ['https://evil.example.com/api/users.list'],
            ['users.list?token=x'],
            ['users..list'],
            ['users.list/../../admin'],
        ])('rejects the method %s with INVALID_API_METHOD', async (method) => {
            const apiRequest = await mockApi()

            await expect(run(method)).rejects.toMatchObject({
                code: 'INVALID_API_METHOD',
                message: `Invalid API method: ${method}`,
            })
            expect(apiRequest).not.toHaveBeenCalled()
        })

        it('rejects --data that is not JSON with INVALID_JSON', async () => {
            const apiRequest = await mockApi()

            await expect(run('users.list', '--data', '{limit: 10}')).rejects.toMatchObject({
                code: 'INVALID_JSON',
                message: expect.stringMatching(/^--data is not valid JSON/),
            })
            expect(apiRequest).not.toHaveBeenCalled()
        })

        it('gives the line and column where the JSON broke', async () => {
            await expect(run('users.list', '--data', '{\n  "limit": 10,\n}')).rejects.toThrow(
                '--data is not valid JSON (line 3, column 1).',
            )
        })

        describe('keeps a malformed body out of the error', () => {
            // V8's JSON.parse error quotes a short body (about 20 characters) in full but
            // only 10 characters either side of the error in a longer one, so the body
            // stays short enough for the whole canary to appear in it.
            const SECRET = 'canary99'
            const body = `{"token": ${SECRET}}`

            async function failWith(source: string): Promise<BaseCliError> {
                const apiRequest = await mockApi()
                const file = join(TMP, 'secret.json')
                writeFileSync(file, body)
                mockStdin(body)
                const flags: Record<string, string[]> = {
                    '--data': ['--data', body],
                    '--file': ['--file', file],
                    '--stdin': ['--stdin'],
                }

                const err = await run('users.list', ...flags[source]).catch((e: unknown) => e)

                expect(apiRequest).not.toHaveBeenCalled()
                expect(err).toBeInstanceOf(BaseCliError)
                return err as BaseCliError
            }

            it('the parser itself would have quoted the body', () => {
                expect(() => JSON.parse(body)).toThrow(SECRET)
            })

            it.each([['--data'], ['--file'], ['--stdin']])('from %s', async (source) => {
                const err = await failWith(source)

                expect(err.code).toBe('INVALID_JSON')
                expect(err.message).toMatch(new RegExp(`^${source} is not valid JSON`))
                expect(err.message).not.toContain(SECRET)
                expect(formatErrorJson(err)).not.toContain(SECRET)
            })
        })

        describe('rejects a blank body instead of sending {}', () => {
            it.each([[''], ['   '], ['\n\t']])('from --data %j', async (data) => {
                const apiRequest = await mockApi()

                await expect(run('auth.info', '--data', data)).rejects.toMatchObject({
                    code: 'INVALID_JSON',
                    message: '--data is empty: expected a JSON object.',
                })
                expect(apiRequest).not.toHaveBeenCalled()
            })

            it('from an empty --file', async () => {
                const apiRequest = await mockApi()
                const file = join(TMP, 'empty.json')
                writeFileSync(file, '')

                await expect(run('auth.info', '--file', file)).rejects.toMatchObject({
                    code: 'INVALID_JSON',
                    message: '--file is empty: expected a JSON object.',
                })
                expect(apiRequest).not.toHaveBeenCalled()
            })

            it('from an empty --stdin', async () => {
                const apiRequest = await mockApi()
                mockStdin('')

                await expect(run('auth.info', '--stdin')).rejects.toMatchObject({
                    code: 'INVALID_JSON',
                    message: '--stdin is empty: expected a JSON object.',
                })
                expect(apiRequest).not.toHaveBeenCalled()
            })
        })

        it.each([
            ['[1, 2]', 'an array'],
            ['"text"', 'a string'],
            ['42', 'a number'],
            ['null', 'null'],
        ])('rejects the JSON body %s with INVALID_JSON', async (data, got) => {
            const apiRequest = await mockApi()

            await expect(run('users.list', '--data', data)).rejects.toMatchObject({
                code: 'INVALID_JSON',
                message: `--data must be a JSON object, got ${got}.`,
            })
            expect(apiRequest).not.toHaveBeenCalled()
        })

        it('names --file in the error for a file that is not JSON', async () => {
            const apiRequest = await mockApi()
            const file = join(TMP, 'notes.md')
            writeFileSync(file, '# Not JSON\n')

            await expect(run('users.list', '--file', file)).rejects.toThrow(
                /^--file is not valid JSON/,
            )
            expect(apiRequest).not.toHaveBeenCalled()
        })

        it('fails with FILE_READ_FAILED for a --file that cannot be read', async () => {
            const apiRequest = await mockApi()
            const notADir = join(TMP, 'plain.json')
            writeFileSync(notADir, '{}')
            const file = join(notADir, 'body.json')

            const err = await run('users.list', '--file', file).catch((e: unknown) => e)

            expect(apiRequest).not.toHaveBeenCalled()
            expect(err).toBeInstanceOf(BaseCliError)
            expect(JSON.parse(formatErrorJson(err as BaseCliError))).toEqual({
                error: {
                    code: 'FILE_READ_FAILED',
                    message: `Could not read file: ${file} (ENOTDIR)`,
                    hints: ['Pass the path of a readable JSON file'],
                },
            })
        })

        it('fails with FILE_NOT_FOUND for a missing --file', async () => {
            const apiRequest = await mockApi()
            const file = join(TMP, 'missing.json')

            await expect(run('users.list', '--file', file)).rejects.toMatchObject({
                code: 'FILE_NOT_FOUND',
                message: `File not found: ${file}`,
            })
            expect(apiRequest).not.toHaveBeenCalled()
        })

        it('fails with FILE_READ_FAILED, not FILE_NOT_FOUND, for a --file that is a directory', async () => {
            const apiRequest = await mockApi()

            await expect(run('users.list', '--file', TMP)).rejects.toMatchObject({
                code: 'FILE_READ_FAILED',
                message: `Could not read file: ${TMP} (EISDIR)`,
            })
            expect(apiRequest).not.toHaveBeenCalled()
        })

        it('fails with STDIN_IS_TTY when --stdin has nothing piped in', async () => {
            const apiRequest = await mockApi()
            mockStdin('', { isTTY: true })

            await expect(run('users.list', '--stdin')).rejects.toMatchObject({
                code: 'STDIN_IS_TTY',
            })
            expect(apiRequest).not.toHaveBeenCalled()
        })

        it.each([['--json'], ['--ndjson']])(
            '--raw with %s fails with CONFLICTING_OPTIONS',
            async (flag) => {
                const apiRequest = await mockApi()

                await expect(run('documents.export', '--raw', flag)).rejects.toMatchObject({
                    code: 'CONFLICTING_OPTIONS',
                    message: `--raw and ${flag} cannot be used together.`,
                })
                expect(apiRequest).not.toHaveBeenCalled()
            },
        )
    })

    describe('methods that delete data or remove access', () => {
        const DESTRUCTIVE = [
            ['documents.delete'],
            ['groups.delete'],
            ['documents.permanent_delete'],
            ['shares.revoke'],
            ['documents.empty_trash'],
            ['documents.EMPTY_TRASH'],
            ['users.suspend'],
            ['collections.remove_user'],
            ['groups.remove_user'],
            ['collections.remove_group'],
        ]

        it.each(DESTRUCTIVE)('%s without --yes previews and calls nothing', async (method) => {
            const apiRequest = await mockApi()

            await run(method, '--data', '{"id": "id-1"}')

            expect(apiRequest).not.toHaveBeenCalled()
            expect(output(log)).toEqual([`Would call ${method}`, 'Use --yes to confirm.'])
        })

        it.each([['--json'], ['--ndjson'], ['--raw']])(
            'with %s and no --yes fails with CONFIRMATION_REQUIRED',
            async (flag) => {
                const apiRequest = await mockApi()

                await expect(
                    run('shares.revoke', '--data', '{"id": "id-1"}', flag),
                ).rejects.toMatchObject({
                    code: 'CONFIRMATION_REQUIRED',
                    message:
                        'Pass --yes to execute ol api shares.revoke, or --dry-run to preview it.',
                })
                expect(apiRequest).not.toHaveBeenCalled()
                expect(log).not.toHaveBeenCalled()
            },
        )

        it('checks confirmation before reading the body', async () => {
            const apiRequest = await mockApi()

            await expect(
                run('documents.delete', '--json', '--file', join(TMP, 'missing.json')),
            ).rejects.toMatchObject({ code: 'CONFIRMATION_REQUIRED' })

            mockStdin('', { isTTY: true })
            await expect(run('documents.delete', '--json', '--stdin')).rejects.toMatchObject({
                code: 'CONFIRMATION_REQUIRED',
            })
            expect(apiRequest).not.toHaveBeenCalled()
        })

        it.each([['--yes'], ['--confirm']])('%s calls the API', async (flag) => {
            const apiRequest = await mockApi()
            apiRequest.mockResolvedValue({ data: undefined })

            await run('shares.revoke', '--data', '{"id": "id-1"}', '--json', flag)

            expect(apiRequest).toHaveBeenCalledWith('shares.revoke', { id: 'id-1' }, NO_CONTENT)
            expect(lines(log)).toEqual(['null'])
        })

        it('documents.empty_trash with --yes and no body sends {}', async () => {
            const apiRequest = await mockApi()
            apiRequest.mockResolvedValue({ data: undefined })

            await run('documents.empty_trash', '--yes')

            expect(apiRequest).toHaveBeenCalledWith('documents.empty_trash', {}, NO_CONTENT)
        })

        it.each([['documents.deleted'], ['users.list'], ['groups.memberships']])(
            '%s runs without --yes',
            async (method) => {
                const apiRequest = await mockApi()
                apiRequest.mockResolvedValue({ data: [] })

                await run(method, '--json')

                expect(apiRequest).toHaveBeenCalledWith(method, {}, NO_CONTENT)
            },
        )
    })

    describe('--dry-run', () => {
        it.each([['shares.revoke'], ['users.list']])(
            'previews %s with its body and calls nothing',
            async (method) => {
                const apiRequest = await mockApi()

                await run(method, '--data', '{"id": "id-1"}', '--dry-run')

                expect(apiRequest).not.toHaveBeenCalled()
                expect(output(log)).toEqual([
                    `[dry-run] Would call ${method}:`,
                    `  Method: ${method}`,
                    '  Body: {"id":"id-1"}',
                    'Run without --dry-run to execute.',
                ])
            },
        )

        it('under --json prints a preview object, even with --yes', async () => {
            const apiRequest = await mockApi()

            await run('shares.revoke', '--data', '{"id": "id-1"}', '--json', '--yes', '--dry-run')

            expect(apiRequest).not.toHaveBeenCalled()
            expect(JSON.parse(lines(log).join('\n'))).toEqual({
                status: 'preview',
                command: 'ol api shares.revoke',
                messages: ['Would call shares.revoke'],
            })
        })
    })

    describe('output', () => {
        it('prints null when the response has no data', async () => {
            const apiRequest = await mockApi()
            apiRequest.mockResolvedValue({ data: undefined })

            await run('shares.revoke', '--data', '{"id": "share-1"}', '--confirm')

            expect(lines(log)).toEqual(['null'])
        })

        it('--json prints the result data as JSON', async () => {
            const apiRequest = await mockApi()
            apiRequest.mockResolvedValue({ data: users[0] })

            await run('users.info', '--data', '{"id": "user-1"}', '--json')

            expect(JSON.parse(lines(log).join('\n'))).toEqual(users[0])
        })

        it('--ndjson prints one line per item of a list', async () => {
            const apiRequest = await mockApi()
            apiRequest.mockResolvedValue({ data: users })

            await run('users.list', '--ndjson')

            expect(lines(log).map((line) => JSON.parse(line))).toEqual(users)
            expect(lines(log)).toHaveLength(2)
        })

        it('--ndjson prints a single object on one line', async () => {
            const apiRequest = await mockApi()
            apiRequest.mockResolvedValue({ data: users[0] })

            await run('users.info', '--data', '{"id": "user-1"}', '--ndjson')

            expect(lines(log)).toEqual([JSON.stringify(users[0])])
        })

        it('--ndjson prints nothing for an empty list', async () => {
            const apiRequest = await mockApi()
            apiRequest.mockResolvedValue({ data: [] })

            await run('users.list', '--ndjson')

            expect(log).not.toHaveBeenCalled()
        })

        it('accepts --full: the data is always printed in full', async () => {
            const apiRequest = await mockApi()
            apiRequest.mockResolvedValue({ data: users })

            await run('users.list', '--json', '--full')

            expect(JSON.parse(lines(log).join('\n'))).toEqual(users)
        })

        it('--raw prints a string result as plain text', async () => {
            const apiRequest = await mockApi()
            apiRequest.mockResolvedValue({ data: '# Spec\n\nBody "quoted".' })

            await run('documents.export', '--data', '{"id": "doc-1"}', '--raw')

            expect(lines(log)).toEqual(['# Spec\n\nBody "quoted".'])
        })

        it('--raw prints a non-string result as JSON', async () => {
            const apiRequest = await mockApi()
            apiRequest.mockResolvedValue({ data: users[0] })

            await run('users.info', '--data', '{"id": "user-1"}', '--raw')

            expect(JSON.parse(lines(log).join('\n'))).toEqual(users[0])
        })

        it('hints the next offset on stderr when the total shows more results', async () => {
            const apiRequest = await mockApi()
            apiRequest.mockResolvedValue({
                data: users,
                pagination: {
                    offset: 0,
                    limit: 2,
                    total: 5,
                    nextPath: '/api/users.list?offset=2',
                },
            })
            const stderr = captureConsole('error')

            await run('users.list', '--data', '{"limit": 2}')

            expect(JSON.parse(lines(log).join('\n'))).toEqual(users)
            expect(lines(stderr).join('\n')).toContain(
                'more results available — add "offset": 2 to the request body',
            )
        })

        it.each([
            ['the last page, with a nextPath', { offset: 3, limit: 2, total: 5, nextPath: '/n' }],
            ['an exactly full last page', { offset: 0, limit: 2, total: 2, nextPath: '/n' }],
            ['a nextPath with no total', { offset: 0, limit: 2, nextPath: '/n' }],
            ['no nextPath and no total', { offset: 0, limit: 25 }],
        ])('prints no hint for %s', async (_case, pagination) => {
            const apiRequest = await mockApi()
            apiRequest.mockResolvedValue({ data: users, pagination })
            const stderr = captureConsole('error')

            await run('users.list')

            expect(JSON.parse(lines(log).join('\n'))).toEqual(users)
            expect(stderr).not.toHaveBeenCalled()
        })

        it('prints no hint under --ndjson', async () => {
            const apiRequest = await mockApi()
            apiRequest.mockResolvedValue({
                data: users,
                pagination: {
                    offset: 0,
                    limit: 2,
                    total: 5,
                    nextPath: '/api/users.list?offset=2',
                },
            })
            const stderr = captureConsole('error')

            await run('users.list', '--ndjson')

            expect(stderr).not.toHaveBeenCalled()
        })
    })

    describe('API errors', () => {
        it('turns an API failure into API_REQUEST_FAILED with a JSON envelope', async () => {
            const apiRequest = await mockApi()
            apiRequest.mockRejectedValue(new Error('API error: Resource not found'))

            const err = await run('users.info', '--data', '{"id": "nope"}').catch((e: unknown) => e)

            expect(err).toBeInstanceOf(BaseCliError)
            expect(JSON.parse(formatErrorJson(err as BaseCliError))).toEqual({
                error: {
                    code: 'API_REQUEST_FAILED',
                    message: 'API error: Resource not found',
                    hints: ['Outline API reference: https://www.getoutline.com/developers'],
                },
            })
        })

        it('reports a response that is not JSON without quoting it', async () => {
            const apiRequest = await mockApi()
            apiRequest.mockRejectedValue(
                new SyntaxError('Unexpected token \'o\', "top secret "... is not valid JSON'),
            )

            const err = await run('attachments.redirect', '--data', '{"id": "a"}').catch(
                (e: unknown) => e,
            )

            expect(err).toBeInstanceOf(BaseCliError)
            expect(JSON.parse(formatErrorJson(err as BaseCliError))).toEqual({
                error: {
                    code: 'API_REQUEST_FAILED',
                    message: 'attachments.redirect did not return JSON.',
                    hints: [
                        'ol api prints JSON responses only; this method may answer with a file or a redirect',
                        'Outline API reference: https://www.getoutline.com/developers',
                    ],
                },
            })
        })

        it('points a failure to connect at the instance URL, not the API reference', async () => {
            const apiRequest = await mockApi()
            apiRequest.mockRejectedValue(
                new NetworkError('fetch failed (ECONNREFUSED: connect ECONNREFUSED 127.0.0.1:443)'),
            )

            await expect(run('users.list')).rejects.toMatchObject({
                code: 'API_REQUEST_FAILED',
                message: 'fetch failed (ECONNREFUSED: connect ECONNREFUSED 127.0.0.1:443)',
                hints: ['Check the Outline URL (ol auth status) and your network connection'],
            })
        })

        it('passes a CLI error from the request through unchanged', async () => {
            const apiRequest = await mockApi()
            const noToken = new CliError('NO_TOKEN', 'Not signed in.')
            apiRequest.mockRejectedValue(noToken)

            await expect(run('users.list')).rejects.toBe(noToken)
        })
    })
})
