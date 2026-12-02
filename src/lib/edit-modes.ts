import { randomUUID } from 'node:crypto'
import { apiRequest } from './api.js'
import { getRequestContext } from './auth.js'

/**
 * `documents.update` edit modes that Outline applies to the stored document
 * itself: `prepend` since 1.4.0 and `patch` (with `findText`) since 1.7.0.
 * Servers before that drop an `editMode` they don't know, so the text sent
 * would replace the whole body; check {@link supportsEditMode} first.
 */
export type ServerEditMode = 'prepend' | 'patch'

const checked = new Map<string, Promise<boolean>>()

function statusOf(err: unknown): number | undefined {
    return err instanceof Error && 'status' in err && typeof err.status === 'number'
        ? err.status
        : undefined
}

// Outline validates the body before it looks the document up, so an update
// naming a mode it knows, with no `text`, is refused (400) for the missing text
// whatever the id. Any other answer means the mode is not applied: 1.4.0 to
// 1.6.x refuse `patch` itself (also a 400), and a server that drops the mode
// fails on the id, which matches no document (403 or 404). Nothing is written.
async function probe(mode: ServerEditMode): Promise<boolean> {
    try {
        await apiRequest('documents.update', { id: randomUUID(), editMode: mode })
    } catch (err) {
        const status = statusOf(err)
        // Network, auth, rate limit and server failures say nothing about the mode
        if (status === undefined || status === 401 || status === 429 || status >= 500) {
            throw err
        }
        return status === 400 && err instanceof Error && /\btext\b/i.test(err.message)
    }
    // A server that accepted an update without text did not check the mode
    return false
}

/**
 * Whether the account's Outline instance applies `mode` itself. Asks the
 * server once per instance and process: Outline reports no version.
 */
export async function supportsEditMode(mode: ServerEditMode): Promise<boolean> {
    const { baseUrl } = await getRequestContext()
    const key = `${baseUrl} ${mode}`
    let result = checked.get(key)
    if (!result) {
        result = probe(mode)
        checked.set(key, result)
        // A failed check is not remembered, so a retry asks again
        result.catch(() => checked.delete(key))
    }
    return result
}
