import { readFileSync } from 'node:fs'
import { readStdin } from '@todoist/cli-core'
import chalk from 'chalk'
import type { Command } from 'commander'
import open from 'open'
import { apiRequest } from '../lib/api.js'
import { getBaseUrl } from '../lib/auth.js'
import { type ServerEditMode, supportsEditMode } from '../lib/edit-modes.js'
import { CliError } from '../lib/errors.js'
import { renderMarkdown } from '../lib/markdown.js'
import { formatError, getOutputOptions, outputItem, outputList } from '../lib/output.js'
import { resolveCollectionId, resolveDocumentId, resolveDocumentRef } from '../lib/refs.js'

interface Document {
    id: string
    title: string
    url: string
    urlId: string
    text: string
    collectionId: string
    createdAt: string
    updatedAt: string
    publishedAt: string | null
    archivedAt: string | null
    parentDocumentId: string | null
    revision: number
}

const essentialKeys: (keyof Document)[] = ['id', 'title', 'urlId', 'collectionId', 'updatedAt']

function formatDoc(doc: Document): string {
    const title = chalk.bold(doc.title)
    const id = chalk.dim(doc.urlId)
    const date = chalk.dim(new Date(doc.updatedAt).toLocaleDateString())
    return `${title} ${id} ${date}`
}

function formatDocFull(doc: Document): string {
    return `# ${doc.title}\n\n${doc.text}`
}

type TextInputOptions = { text?: string; file?: string; stdin?: boolean }

function exitOnConflictingTextInputs(opts: TextInputOptions): void {
    const given = [opts.text !== undefined, opts.file !== undefined, opts.stdin === true]
    if (given.filter(Boolean).length > 1) {
        console.error(
            formatError(
                'CONFLICTING_OPTIONS',
                '--text, --file and --stdin are mutually exclusive.',
                ['Pass the document body with only one of them'],
            ),
        )
        process.exit(1)
    }
}

// Read before any API call, so a bad --file path or a --stdin with nothing
// piped in fails without a network round-trip.
async function readTextInput(opts: TextInputOptions): Promise<string | undefined> {
    exitOnConflictingTextInputs(opts)
    if (opts.stdin) return readStdin()
    if (opts.file) return readFileSync(opts.file, 'utf-8')
    return opts.text
}

const EDIT_MODES = ['prepend', 'append', 'patch', 'replace'] as const
type EditMode = (typeof EDIT_MODES)[number]

type EditModeOptions = {
    prepend?: boolean
    append?: boolean
    editMode?: string
    findText?: string
}

// Checked before any API call. Returns the flag that chose the mode, for
// messages, alongside the mode itself.
function resolveEditMode(opts: EditModeOptions): { mode: EditMode; flag: string } | undefined {
    const given = [opts.prepend === true, opts.append === true, opts.editMode !== undefined]
    if (given.filter(Boolean).length > 1) {
        throw new CliError(
            'CONFLICTING_OPTIONS',
            '--prepend, --append and --edit-mode are mutually exclusive.',
            ['Choose the edit mode with only one of them'],
        )
    }

    let resolved: { mode: EditMode; flag: string } | undefined
    if (opts.prepend) resolved = { mode: 'prepend', flag: '--prepend' }
    if (opts.append) resolved = { mode: 'append', flag: '--append' }
    if (opts.editMode !== undefined) {
        const mode = EDIT_MODES.find((m) => m === opts.editMode)
        if (!mode) {
            throw new CliError(
                'INVALID_EDIT_MODE',
                `--edit-mode must be prepend, append, patch or replace, got "${opts.editMode}".`,
            )
        }
        resolved = { mode, flag: `--edit-mode ${mode}` }
    }

    // An empty --find-text would match everywhere, so it counts as missing
    if (resolved?.mode === 'patch' && !opts.findText) {
        throw new CliError('MISSING_OPTION', '--edit-mode patch requires --find-text.', [
            'Pass the text to change with --find-text, and its replacement with --text, --file or --stdin',
        ])
    }
    if (opts.findText !== undefined && resolved?.mode !== 'patch') {
        throw new CliError('MISSING_OPTION', '--find-text requires --edit-mode patch.')
    }
    return resolved
}

const SERVER_EDIT_MODE_SINCE: Record<ServerEditMode, string> = { prepend: '1.4.0', patch: '1.7.0' }

// Prepend and patch are only sent to a server that applies them to the stored
// document. One that doesn't would replace the whole body with the text, and
// rebuilding the body here instead would drop comments and race other saves
// (those servers ignore lastRevision), so there is no fallback
async function requireServerEditMode(mode: ServerEditMode, flag: string, ref: string) {
    if (await supportsEditMode(mode)) return
    const inEditor = `Make the change in the Outline editor: ol doc open ${ref}`
    throw new CliError(
        'UNSUPPORTED_EDIT_MODE',
        `${flag} needs Outline ${SERVER_EDIT_MODE_SINCE[mode]} or later, which this server is not.`,
        mode === 'prepend'
            ? [
                  'Add the text at the end with --append instead, which every version supports',
                  inEditor,
              ]
            : [inEditor],
    )
}

// Outline patches the first match, so the CLI checks the match is the only one
// against the text it read
function checkFindText(text: string, find: string, ref: string): void {
    const at = text.indexOf(find)
    if (at === -1) {
        throw new CliError('TEXT_NOT_FOUND', 'The document does not contain the --find-text.', [
            `Match the text field of ol doc get ${ref} --json --full, which leaves out the title`,
        ])
    }
    if (text.indexOf(find, at + 1) !== -1) {
        throw new CliError('TEXT_NOT_UNIQUE', 'The --find-text appears more than once.', [
            'Include surrounding text in --find-text so it matches one passage',
        ])
    }
}

function extractTitleFromText(text: string): { title?: string; body: string } {
    const lines = text.split('\n')
    const firstLine = lines[0]?.trim()
    if (firstLine?.startsWith('# ')) {
        return {
            title: firstLine.slice(2).trim(),
            body: lines.slice(1).join('\n').replace(/^\n+/, ''),
        }
    }
    return { body: text }
}

export function registerDocumentCommand(program: Command): void {
    const doc = program.command('document').alias('doc').description('Manage documents')

    doc.command('list')
        .description('List documents')
        .option('--collection <ref>', 'Filter by collection ID or name')
        .option('--limit <n>', 'Max results', '25')
        .option('--offset <n>', 'Pagination offset', '0')
        .option('--sort <field>', 'Sort by field (title|updatedAt|createdAt)', 'updatedAt')
        .option('--direction <dir>', 'Sort direction (ASC|DESC)', 'DESC')
        .option('--json', 'Output JSON')
        .option('--ndjson', 'Output NDJSON')
        .option('--full', 'Include all fields in JSON output')
        .action(async (opts) => {
            const body: Record<string, unknown> = {
                limit: Number(opts.limit),
                offset: Number(opts.offset),
                sort: opts.sort,
                direction: opts.direction,
            }
            if (opts.collection) {
                body.collectionId = await resolveCollectionId(opts.collection)
            }

            const { data, pagination } = await apiRequest<Document[]>('documents.list', body)

            outputList(
                data,
                formatDoc,
                essentialKeys,
                getOutputOptions(opts),
                pagination,
                'No documents found.',
            )
        })

    doc.command('get <id>')
        .description('Get a document by ID, URL, or name')
        .option('--raw', 'Output raw markdown without terminal formatting')
        .option('--json', 'Output JSON')
        .option('--full', 'Include all fields in JSON output')
        .action(async (id: string, opts) => {
            const resolved = await resolveDocumentRef(id)
            // If resolved from name search (documents.list), text may be missing
            let data: Document
            if (resolved.text !== undefined) {
                data = resolved as Document
            } else {
                const response = await apiRequest<Document>('documents.info', {
                    id: resolved.id,
                })
                data = response.data
            }

            const outputOpts = getOutputOptions(opts)
            if (outputOpts.json) {
                outputItem(data, formatDocFull, essentialKeys, outputOpts)
            } else {
                const content = formatDocFull(data)
                console.log(opts.raw ? content : await renderMarkdown(content))
            }
        })

    doc.command('open <id>')
        .description('Open a document in the browser')
        .action(async (id: string) => {
            const resolved = await resolveDocumentRef(id)
            const fullUrl = `${await getBaseUrl()}${resolved.url}`
            await open(fullUrl)
            console.log(chalk.dim(`Opened: ${fullUrl}`))
        })

    doc.command('create')
        .description('Create a document')
        .requiredOption('--title <title>', 'Document title')
        .option('--collection <ref>', 'Collection ID or name')
        .option('--parent <ref>', 'Parent document ID, URL, or name')
        .option('--text <text>', 'Document body (markdown)')
        .option('--file <path>', 'Read markdown from file')
        .option('--stdin', 'Read markdown from stdin')
        .option('--publish', 'Publish immediately')
        .option('--json', 'Output JSON')
        .action(async (opts) => {
            if (!opts.collection && !opts.parent) {
                console.error(
                    formatError(
                        'MISSING_OPTION',
                        'Either --collection or --parent must be provided.',
                        [
                            'Use --collection to create at a collection root',
                            'Use --parent to nest under a parent document (collection is inferred)',
                        ],
                    ),
                )
                process.exit(1)
            }
            if (opts.collection && opts.parent) {
                console.error(
                    formatError(
                        'CONFLICTING_OPTIONS',
                        '--collection and --parent are mutually exclusive.',
                        [
                            'Use --collection to create at a collection root',
                            'Use --parent to nest under a parent document (collection is inferred)',
                        ],
                    ),
                )
                process.exit(1)
            }

            const inputText = await readTextInput(opts)
            const body: Record<string, unknown> = {
                title: opts.title,
            }

            if (opts.collection) {
                body.collectionId = await resolveCollectionId(opts.collection)
            }

            if (opts.parent) {
                const parent = await resolveDocumentRef(opts.parent)
                body.parentDocumentId = parent.id
                body.collectionId = (parent as Document).collectionId
            }

            if (inputText) body.text = inputText
            if (opts.publish) body.publish = true

            const { data } = await apiRequest<Document>('documents.create', body)

            if (opts.json) {
                outputItem(data, formatDoc, essentialKeys, { json: true })
            } else {
                console.log(chalk.green(`Created: ${data.title}`), chalk.dim(data.urlId))
            }
        })

    doc.command('update <id>')
        .description('Update a document')
        .option('--title <title>', 'New title')
        .option('--text <text>', 'New body (markdown)')
        .option('--file <path>', 'Read markdown from file')
        .option('--stdin', 'Read markdown from stdin')
        .option('--prepend', 'Insert the text at the top instead of replacing the body')
        .option('--append', 'Add the text right after the body (start it with a newline)')
        .option('--edit-mode <mode>', 'How the text is applied (prepend|append|patch|replace)')
        .option('--find-text <text>', 'Text in the body to replace with --edit-mode patch (once)')
        .option('--publish', 'Publish a draft')
        .option('--collection <ref>', 'Collection to publish into (drafts without one only)')
        .option('--if-updated-at <timestamp>', 'Fail if updatedAt differs (from doc get --json)')
        .option('--json', 'Output JSON')
        .action(async (id: string, opts) => {
            if (opts.collection && !opts.publish) {
                console.error(
                    formatError('MISSING_OPTION', '--collection requires --publish.', [
                        'Use doc move to move a document to another collection',
                    ]),
                )
                process.exit(1)
            }
            if (opts.ifUpdatedAt !== undefined && Number.isNaN(Date.parse(opts.ifUpdatedAt))) {
                console.error(
                    formatError(
                        'INVALID_TIMESTAMP',
                        `--if-updated-at needs a timestamp, got "${opts.ifUpdatedAt}".`,
                        ['Pass the updatedAt value printed by ol doc get --json'],
                    ),
                )
                process.exit(1)
            }
            const edit = resolveEditMode(opts)
            const rawText = await readTextInput(opts)
            // Empty text to prepend or append is refused, as Outline refuses an
            // empty append; an empty patch deletes the found text, and an empty
            // replace clears the body
            const emptyTextAllowed = edit?.mode === 'patch' || edit?.mode === 'replace'
            if (edit && (emptyTextAllowed ? rawText === undefined : !rawText)) {
                throw new CliError(
                    'MISSING_OPTION',
                    `${edit.flag} needs text from --text, --file or --stdin.`,
                )
            }
            const current = (await resolveDocumentRef(id)) as Document
            if (
                opts.ifUpdatedAt !== undefined &&
                Date.parse(current.updatedAt) !== Date.parse(opts.ifUpdatedAt)
            ) {
                console.error(
                    formatError(
                        'DOCUMENT_CHANGED',
                        `Document was updated at ${current.updatedAt}, not ${opts.ifUpdatedAt}.`,
                        ['Run ol doc get again, reapply your changes, then retry'],
                    ),
                )
                process.exit(1)
            }
            const body: Record<string, unknown> = { id: current.id }
            // From 1.10.0, Outline rejects the write if the document was saved after
            // this revision, which covers edits landing between the check above and
            // this update; earlier versions ignore it
            if (opts.ifUpdatedAt !== undefined) body.lastRevision = current.revision

            const mode = edit?.mode
            // Inserted or patched text goes in as given: a leading heading
            // belongs to it, not to the document's title
            if (edit?.mode === 'prepend' && rawText !== undefined) {
                await requireServerEditMode('prepend', edit.flag, current.urlId)
                body.text = rawText
                body.editMode = 'prepend'
                if (opts.title) body.title = opts.title
            } else if (edit?.mode === 'patch' && rawText !== undefined) {
                await requireServerEditMode('patch', edit.flag, current.urlId)
                // A name resolved through documents.list may lack the body
                const source =
                    typeof current.text === 'string'
                        ? current
                        : (await apiRequest<Document>('documents.info', { id: current.id })).data
                checkFindText(source.text, opts.findText, current.urlId)
                body.text = rawText
                body.editMode = 'patch'
                body.findText = opts.findText
                // From Outline 1.10.0, a save landing after the read (which could
                // change what --find-text matches) fails the patch; earlier
                // versions ignore lastRevision. --if-updated-at keeps the revision
                // it checked, which is older if the body was read later
                body.lastRevision ??= source.revision
                if (opts.title) body.title = opts.title
            } else if (mode === 'append') {
                // Sent as given: Outline adds it right after the last character,
                // so a new paragraph or list item needs its own leading newlines
                body.text = rawText
                if (opts.title) body.title = opts.title
                // Also send `append`, which every Outline version with text edits
                // understands; older servers ignore an unknown `editMode` and would
                // replace the whole document
                body.editMode = 'append'
                body.append = true
            } else if (rawText && !opts.title) {
                const { title, body: textBody } = extractTitleFromText(rawText)
                if (title) body.title = title
                body.text = textBody
            } else {
                // An explicit --edit-mode replace with empty text clears the body
                if (rawText || (edit && rawText !== undefined)) body.text = rawText
                if (opts.title) body.title = opts.title
            }
            if (mode === 'replace') body.editMode = 'replace'
            if (opts.publish) body.publish = true
            if (opts.collection) {
                body.collectionId = await resolveCollectionId(opts.collection)
            }

            const { data } = await apiRequest<Document>('documents.update', body)

            if (opts.json) {
                outputItem(data, formatDoc, essentialKeys, { json: true })
            } else {
                const verb = opts.publish ? 'Published' : 'Updated'
                console.log(chalk.green(`${verb}: ${data.title}`), chalk.dim(data.urlId))
            }
        })

    doc.command('delete <id>')
        .description('Delete a document')
        .option('--confirm', 'Skip confirmation')
        .action(async (id: string, opts) => {
            if (!opts.confirm) {
                console.error(
                    formatError(
                        'CONFIRMATION_REQUIRED',
                        'Delete operation requires confirmation.',
                        ['Use --confirm flag to proceed with deletion'],
                    ),
                )
                process.exit(1)
            }
            const resolvedId = await resolveDocumentId(id)
            await apiRequest('documents.delete', { id: resolvedId })
            console.log('Deleted.')
        })

    doc.command('move <id>')
        .description('Move a document to another collection or under a parent')
        .option('--collection <ref>', 'Target collection ID or name')
        .option('--parent <ref>', 'Parent document ID, URL, or name')
        .action(async (id: string, opts) => {
            if (!opts.collection && !opts.parent) {
                console.error(
                    formatError(
                        'MISSING_OPTION',
                        'Either --collection or --parent must be provided.',
                        [
                            'Use --collection to move to a collection root',
                            'Use --parent to nest under a parent document (collection is inferred)',
                        ],
                    ),
                )
                process.exit(1)
            }
            if (opts.collection && opts.parent) {
                console.error(
                    formatError(
                        'CONFLICTING_OPTIONS',
                        '--collection and --parent are mutually exclusive.',
                        [
                            'Use --collection to move to a collection root',
                            'Use --parent to nest under a parent document (collection is inferred)',
                        ],
                    ),
                )
                process.exit(1)
            }

            const resolvedId = await resolveDocumentId(id)
            const body: Record<string, unknown> = { id: resolvedId }

            if (opts.collection) {
                body.collectionId = await resolveCollectionId(opts.collection)
            }
            if (opts.parent) {
                const parent = await resolveDocumentRef(opts.parent)
                if (parent.id === resolvedId) {
                    console.error(
                        formatError('INVALID_PARENT', 'A document cannot be its own parent.', []),
                    )
                    process.exit(1)
                }
                body.parentDocumentId = parent.id
                body.collectionId = (parent as Document).collectionId
            }

            await apiRequest('documents.move', body)
            console.log('Moved.')
        })

    doc.command('archive <id>')
        .description('Archive a document')
        .action(async (id: string) => {
            const resolvedId = await resolveDocumentId(id)
            await apiRequest('documents.archive', { id: resolvedId })
            console.log('Archived.')
        })

    doc.command('unarchive <id>')
        .description('Unarchive a document')
        .action(async (id: string) => {
            const resolvedId = await resolveDocumentId(id)
            await apiRequest('documents.unarchive', { id: resolvedId })
            console.log('Unarchived.')
        })

    doc.command('restore <id>')
        .description('Restore a deleted document from the trash')
        .option(
            '--collection <ref>',
            'Collection ID or name to restore into instead of the original (required if it is gone)',
        )
        .action(async (id: string, opts) => {
            const resolvedId = await resolveDocumentId(id)
            const body: Record<string, unknown> = { id: resolvedId }
            if (opts.collection) {
                body.collectionId = await resolveCollectionId(opts.collection)
            }
            await apiRequest('documents.restore', body)
            console.log('Restored.')
        })
}
