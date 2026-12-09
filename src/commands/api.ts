import { readFile } from 'node:fs/promises'
import {
    formatJson,
    formatNdjson,
    previewUnlessConfirmed,
    readStdin,
    requireConfirmation,
} from '@todoist/cli-core'
import chalk from 'chalk'
import { type Command, Option } from 'commander'
import { type PaginatedResult, apiRequest } from '../lib/api.js'
import { toConfirmationOptions } from '../lib/delete-options.js'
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
    yes?: boolean
    confirm?: boolean
    dryRun?: boolean
    full?: boolean
}

// Words in a method's action (`remove_user` -> remove, user) that delete data
// or take access away: `documents.delete`, `documents.permanent_delete`,
// `shares.revoke`, `collections.remove_user`, `users.suspend`, and
// `documents.empty_trash`, which deletes everything in the trash for good.
// Whole words only, so `documents.deleted` (a list of the trash) is a read.
// Case-insensitive, as Outline's router matches method names.
const DESTRUCTIVE_WORDS = new Set(['delete', 'revoke', 'remove', 'suspend'])

function isDestructive(method: string): boolean {
    const lower = method.slice(method.lastIndexOf('.') + 1).toLowerCase()
    if (lower === 'empty_trash') return true
    return lower.split('_').some((word) => DESTRUCTIVE_WORDS.has(word))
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

function checkOptions(opts: ApiOptions): void {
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
}

async function readBodyFile(path: string): Promise<string> {
    try {
        return await readFile(path, 'utf-8')
    } catch (error) {
        const code = error instanceof Error && 'code' in error ? String(error.code) : undefined
        if (code === 'ENOENT') {
            throw new CliError('FILE_NOT_FOUND', `File not found: ${path}`, [
                'Pass the path of an existing JSON file',
            ])
        }
        // The code (EACCES, EISDIR, ...) only: nothing of the file's contents.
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

function toRequestError(method: string, error: unknown): unknown {
    if (error instanceof BaseCliError || !(error instanceof Error)) return error
    // From parsing the response: the parser's message quotes the start of the
    // body, which may be a file's contents.
    if (error instanceof SyntaxError) {
        return new CliError('API_REQUEST_FAILED', `${method} did not return JSON.`, [
            'ol api prints JSON responses only; this method may answer with a file or a redirect',
            `Outline API reference: ${API_REFERENCE}`,
        ])
    }
    // `fetch` rejects with a TypeError when it can't reach the instance.
    if (error instanceof TypeError) {
        return new CliError('API_REQUEST_FAILED', error.message, [
            'Check the Outline URL (ol auth status) and your network connection',
        ])
    }
    return new CliError('API_REQUEST_FAILED', error.message, [
        `Outline API reference: ${API_REFERENCE}`,
    ])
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
        .option('--full', 'Accepted for consistency: the data is always printed in full')
        .option(
            '--yes',
            'Run a method that deletes data or removes access (delete, revoke, remove, suspend, empty_trash); without it, those preview',
        )
        .option('--dry-run', 'Preview the call without making it')
        .addOption(new Option('--confirm', 'Same as --yes').hideHelp())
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
            checkOptions(opts)

            const command = `ol api ${method}`
            const guarded = isDestructive(method) || opts.dryRun === true
            // JSON and --raw output is read by scripts: a preview printed in
            // its place would pass for the result, so those need --yes.
            const confirmation = {
                ...toConfirmationOptions(opts),
                json: Boolean(opts.json || opts.ndjson),
                quiet: opts.raw,
            }
            // Before reading the body, so a refused run reads nothing.
            if (guarded) requireConfirmation(confirmation, { command })

            const body = await readBody(opts)
            if (
                guarded &&
                previewUnlessConfirmed(confirmation, {
                    command,
                    action: `call ${method}`,
                    summary: `Would call ${method}`,
                    details: { Method: method, Body: JSON.stringify(body) },
                })
            ) {
                return
            }

            let result: PaginatedResult<unknown>
            try {
                // Not in `API_SPINNER_CONFIG`: any method can come through
                // here, so it gets the generic spinner.
                result = await apiRequest<unknown>(method, body, { allowNoContent: true })
            } catch (error) {
                throw toRequestError(method, error)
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
