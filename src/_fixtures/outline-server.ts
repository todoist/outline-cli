/**
 * An in-memory stand-in for Outline's `documents.info`, `documents.list` and
 * `documents.update`, holding one document and following what each release
 * range of outline/outline accepts:
 *
 * - `1.0.0`: only `append: true`; `editMode`, `findText` and `lastRevision`
 *   are not in the schema, which drops unknown fields without an error.
 * - `1.4.0`: `editMode` replace, append or prepend; `patch` fails validation.
 * - `1.7.0`: also `editMode: 'patch'` with `findText`.
 * - `1.10.0`: also enforces `lastRevision` (409 when the document moved on).
 *
 * The body is validated before the document is looked up, as Outline does.
 * Comments are kept as the passages they are anchored to: a plain replace
 * re-parses the whole body and drops every one, while the edit modes keep
 * those whose passage is still there. `handle` returns the status and JSON
 * body Outline would send.
 */
export type OutlineVersion = '1.0.0' | '1.4.0' | '1.7.0' | '1.10.0'

export type StoredDocument = {
    id: string
    title: string
    url: string
    urlId: string
    text: string
    collectionId: string
    updatedAt: string
    revision: number
    comments: string[]
}

export type OutlineReply = { status: number; json: Record<string, unknown> }

type UpdateBody = {
    id?: unknown
    title?: unknown
    text?: unknown
    append?: unknown
    editMode?: unknown
    findText?: unknown
    lastRevision?: unknown
}

const EDIT_MODES: Record<OutlineVersion, string[]> = {
    '1.0.0': [],
    '1.4.0': ['replace', 'append', 'prepend'],
    '1.7.0': ['replace', 'append', 'prepend', 'patch'],
    '1.10.0': ['replace', 'append', 'prepend', 'patch'],
}

function failure(status: number, error: string, message: string): OutlineReply {
    return { status, json: { ok: false, status, error, message } }
}

export function createOutlineServer(
    version: OutlineVersion,
    doc: Omit<StoredDocument, 'comments'> & { comments?: string[] },
    options: { missingStatus?: 403 | 404 } = {},
) {
    const stored: StoredDocument = { comments: [], ...doc }
    const requests: { path: string; body: Record<string, unknown> }[] = []
    const pendingSaves = new Map<string, (doc: StoredDocument) => void>()
    const modes = EDIT_MODES[version]
    const checksRevision = version === '1.10.0'

    function view() {
        const { comments: _comments, ...data } = stored
        return { ...data }
    }

    function runSaveBefore(path: string) {
        const save = pendingSaves.get(path)
        if (!save) return
        pendingSaves.delete(path)
        save(stored)
        stored.revision += 1
        stored.updatedAt = new Date(Date.parse(stored.updatedAt) + 1000).toISOString()
    }

    function update(body: UpdateBody): OutlineReply {
        const editMode = modes.length > 0 ? body.editMode : undefined
        const findText = modes.includes('patch') ? body.findText : undefined
        const lastRevision = checksRevision ? body.lastRevision : undefined
        const text = typeof body.text === 'string' ? body.text : undefined

        if (editMode !== undefined && !modes.includes(String(editMode))) {
            return failure(
                400,
                'validation_error',
                `editMode: Invalid option: expected one of ${modes.map((m) => `"${m}"`).join('|')}`,
            )
        }
        if (
            lastRevision !== undefined &&
            (!Number.isInteger(lastRevision) || Number(lastRevision) < 0)
        ) {
            return failure(
                400,
                'validation_error',
                'lastRevision: Too small: expected number to be >=0',
            )
        }
        if (editMode === 'patch') {
            if (text === undefined) {
                return failure(
                    400,
                    'validation_error',
                    'text is required when using patch editMode',
                )
            }
            if (typeof findText !== 'string' || findText === '') {
                return failure(400, 'validation_error', 'findText is required for patch editMode')
            }
        } else if ((body.append === true || editMode !== undefined) && text === undefined) {
            if (modes.length > 0) {
                return failure(
                    400,
                    'validation_error',
                    'text is required when using append, prepend, or editMode',
                )
            }
        }

        if (body.id !== stored.id && body.id !== stored.urlId) {
            return failure(options.missingStatus ?? 404, 'not_found', 'Resource not found')
        }

        runSaveBefore('documents.update')

        if (lastRevision !== undefined && lastRevision !== stored.revision) {
            return failure(
                409,
                'conflict',
                'Document has been modified since the provided revision',
            )
        }

        const mode = editMode ?? (body.append === true ? 'append' : 'replace')
        if (text !== undefined) {
            if (mode === 'replace') {
                stored.text = text
                stored.comments = []
            } else {
                if (mode === 'append') stored.text += text
                if (mode === 'prepend')
                    stored.text = `${text.replace(/\n+$/, '')}\n\n${stored.text}`
                if (mode === 'patch') {
                    const find = String(findText)
                    const at = stored.text.indexOf(find)
                    if (at === -1) return failure(400, 'validation_error', 'findText not found')
                    stored.text =
                        stored.text.slice(0, at) + text + stored.text.slice(at + find.length)
                }
                stored.comments = stored.comments.filter((passage) => stored.text.includes(passage))
            }
        }
        if (typeof body.title === 'string') stored.title = body.title
        stored.revision += 1
        stored.updatedAt = new Date(Date.parse(stored.updatedAt) + 60_000).toISOString()
        return { status: 200, json: { ok: true, data: view() } }
    }

    function handle(path: string, body: Record<string, unknown>): OutlineReply {
        requests.push({ path, body })
        if (path === 'documents.info') {
            if (body.id !== stored.id && body.id !== stored.urlId) {
                return failure(404, 'not_found', 'Resource not found')
            }
            runSaveBefore(path)
            return { status: 200, json: { ok: true, data: view() } }
        }
        if (path === 'documents.list') {
            // Listed documents come without their body
            const { text: _text, ...listed } = view()
            return { status: 200, json: { ok: true, data: [listed] } }
        }
        if (path === 'documents.update') return update(body)
        return failure(404, 'not_found', `Unknown endpoint ${path}`)
    }

    /**
     * Another save, landing just before the next `documents.info` or
     * `documents.update` of the stored document is handled.
     */
    function saveBefore(
        path: 'documents.info' | 'documents.update',
        save: (doc: StoredDocument) => void,
    ) {
        pendingSaves.set(path, save)
    }

    /** The `documents.update` requests that named the stored document. */
    function writes() {
        return requests
            .filter((r) => r.path === 'documents.update')
            .filter((r) => r.body.id === stored.id || r.body.id === stored.urlId)
            .map((r) => r.body)
    }

    return { stored, requests, handle, saveBefore, writes }
}

export type OutlineServer = ReturnType<typeof createOutlineServer>
