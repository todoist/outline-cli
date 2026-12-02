import { readFile } from 'node:fs/promises'
import { formatJson, formatNdjson, readStdin } from '@todoist/cli-core'
import chalk from 'chalk'
import type { Command } from 'commander'
import { apiRequest } from '../lib/api.js'
import { BaseCliError, CliError, getErrorMessage } from '../lib/errors.js'

const API_REFERENCE = 'https://www.getoutline.com/developers'

// `resource.method`, as Outline names its RPC endpoints (`users.list`,
// `fileOperations.info`, `collections.add_user`). Anything else is refused, so
// the method can't walk the request off `/api/` on the instance.
const METHOD_PATTERN = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$/

type ApiOptions = {
    data?: string
    file?: string
    stdin?: boolean
    raw?: boolean
    json?: boolean
    ndjson?: boolean
    confirm?: boolean
}

/** Accept the method as written in Outline's docs (`/api/users.list`) too. */
function parseMethod(input: string): string {
    const method = input.replace(/^\/?(api\/)?/, '')
    if (!METHOD_PATTERN.test(method)) {
        throw new CliError('INVALID_API_METHOD', `Invalid API method: ${input}`, [
            'Name an Outline RPC method as <resource>.<method>, e.g. ol api users.list',
            `Outline API reference: ${API_REFERENCE}`,
        ])
    }
    return method
}

function checkOptions(method: string, opts: ApiOptions): void {
    for (const flag of ['json', 'ndjson'] as const) {
        if (opts.raw && opts[flag]) {
            throw new CliError(
                'CONFLICTING_OPTIONS',
                `--raw and --${flag} cannot be used together.`,
                ['Use --raw for plain text, or --json / --ndjson for JSON'],
            )
        }
    }

    const given = [opts.data !== undefined, opts.file !== undefined, opts.stdin === true]
    if (given.filter(Boolean).length > 1) {
        throw new CliError(
            'CONFLICTING_OPTIONS',
            '--data, --file and --stdin are mutually exclusive.',
            ['Pass the request body with only one of them'],
        )
    }

    // `documents.delete`, `documents.permanent_delete`, `shares.revoke`, ...,
    // and `documents.empty_trash`, which deletes everything in the trash for
    // good. Case-insensitive, as Outline's router matches method names.
    const action = method.slice(method.lastIndexOf('.') + 1)
    if (/delete|revoke|empty_trash/i.test(action) && !opts.confirm) {
        throw new CliError(
            'CONFIRMATION_REQUIRED',
            `${method} deletes or revokes data and requires confirmation.`,
            ['Use --confirm flag to proceed'],
        )
    }
}

async function readBodyFile(path: string): Promise<string> {
    try {
        return await readFile(path, 'utf-8')
    } catch (error) {
        const code = error instanceof Error && 'code' in error ? String(error.code) : undefined
        if (code === 'ENOENT' || code === 'EISDIR') {
            throw new CliError('FILE_NOT_FOUND', `File not found: ${path}`, [
                'Pass the path of an existing JSON file',
            ])
        }
        // The code (EACCES, ENOTDIR, ...) only: nothing of the file's contents.
        throw new CliError(
            'FILE_READ_FAILED',
            `Could not read file: ${path}${code ? ` (${code})` : ''}`,
            ['Pass the path of a readable JSON file'],
        )
    }
}

// Where the JSON broke, from the parser's `at position N`. Never the parser's
// message itself: it can quote the body, which may hold a secret.
function jsonErrorLocation(error: unknown, text: string): string {
    const match = /at position (\d+)/.exec(getErrorMessage(error))
    if (!match) return ''
    const before = text.slice(0, Number(match[1]))
    const line = before.split('\n').length
    const column = before.length - before.lastIndexOf('\n')
    return ` (line ${line}, column ${column})`
}

function describeJson(value: unknown): string {
    if (value === null) return 'null'
    if (Array.isArray(value)) return 'an array'
    return `a ${typeof value}`
}

function parseBody(text: string, source: string): object {
    const hints = [`Example: ol api users.list --data '{"limit": 10}'`]
    // An empty file or an empty pipe is a mistake, not a request for `{}`:
    // only leaving out every body flag sends an empty body.
    if (text.trim() === '') {
        throw new CliError('INVALID_JSON', `${source} is empty: expected a JSON object.`, [
            ...hints,
            'Leave out --data, --file and --stdin to send {}',
        ])
    }
    let body: unknown
    try {
        body = JSON.parse(text)
    } catch (error) {
        throw new CliError(
            'INVALID_JSON',
            `${source} is not valid JSON${jsonErrorLocation(error, text)}.`,
            hints,
        )
    }
    if (typeof body !== 'object' || body === null || Array.isArray(body)) {
        throw new CliError(
            'INVALID_JSON',
            `${source} must be a JSON object, got ${describeJson(body)}.`,
            hints,
        )
    }
    return body
}

// Read before the API call, so a bad --file path or a --stdin with nothing
// piped in fails without a network round-trip.
async function readBody(opts: ApiOptions): Promise<object> {
    if (opts.stdin) return parseBody(await readStdin(), '--stdin')
    if (opts.file !== undefined) return parseBody(await readBodyFile(opts.file), '--file')
    if (opts.data !== undefined) return parseBody(opts.data, '--data')
    return {}
}

// The result has no known shape, so there are no essential keys to pick and no
// human formatter: `outputItem` / `outputList` don't apply, and it prints as
// JSON (one line per item under --ndjson, like `outputList`).
function printResult(data: unknown, opts: ApiOptions): void {
    if (opts.raw && typeof data === 'string') {
        console.log(data)
        return
    }
    // Endpoints such as `shares.revoke` answer `{ success: true }` with no data.
    const value = data ?? null
    if (opts.ndjson) {
        for (const item of Array.isArray(value) ? value : [value]) {
            console.log(formatNdjson([item]))
        }
        return
    }
    console.log(formatJson(value))
}

export function registerApiCommand(program: Command): void {
    program
        .command('api <method>')
        .description('Call any Outline API method, such as users.list, and print its data as JSON')
        .option('--data <json>', 'Request body as a JSON object (default: {})')
        .option('--file <path>', 'Read the JSON request body from a file')
        .option('--stdin', 'Read the JSON request body from stdin')
        .option('--raw', 'Print a text result as plain text (e.g. documents.export)')
        .option('--json', 'Output JSON (the default), with errors as JSON too')
        .option('--ndjson', 'Output NDJSON: one line per item of a list')
        .option(
            '--confirm',
            'Confirm a method that deletes or revokes data (incl. documents.empty_trash)',
        )
        .addHelpText(
            'after',
            `
Examples:
  ol api users.list --data '{"limit": 10}'
  ol api shares.create --data '{"documentId": "<id>", "published": true}'
  ol api documents.export --data '{"id": "<id>"}' --raw > doc.md

Methods and their parameters: ${API_REFERENCE}`,
        )
        .action(async (input: string, opts: ApiOptions) => {
            const method = parseMethod(input)
            checkOptions(method, opts)
            const body = await readBody(opts)

            let result: Awaited<ReturnType<typeof apiRequest<unknown>>>
            try {
                // Not in `API_SPINNER_CONFIG`: any method can come through
                // here, so it gets the generic spinner.
                result = await apiRequest<unknown>(method, body)
            } catch (error) {
                if (error instanceof BaseCliError || !(error instanceof Error)) throw error
                throw new CliError('API_REQUEST_FAILED', error.message, [
                    `Outline API reference: ${API_REFERENCE}`,
                ])
            }

            printResult(result.data, opts)

            // Only `total` proves another page exists: Outline sends `nextPath`
            // on the last page too.
            const { pagination } = result
            const next = pagination ? pagination.offset + pagination.limit : 0
            if (typeof pagination?.total === 'number' && next < pagination.total && !opts.ndjson) {
                // stderr, so stdout stays parseable JSON.
                console.error(
                    chalk.dim(
                        `(more results available — add "offset": ${next} to the request body)`,
                    ),
                )
            }
        })
}
