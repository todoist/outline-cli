import { afterEach, describe, expect, it, vi } from 'vitest'

const context = vi.hoisted(() => ({ baseUrl: 'https://test.outline.com' }))

vi.mock('./auth.js', () => ({
    getRequestContext: async () => ({ baseUrl: context.baseUrl }),
}))

vi.mock('./api.js', () => ({
    apiRequest: vi.fn(),
}))

function apiError(status: number, message: string) {
    return Object.assign(new Error(`API error: ${message}`), { status })
}

async function setup() {
    const { apiRequest } = await import('./api.js')
    const mock = apiRequest as ReturnType<typeof vi.fn>
    const { supportsEditMode } = await import('./edit-modes.js')
    return { apiRequest: mock, supportsEditMode }
}

describe('supportsEditMode', () => {
    afterEach(() => {
        context.baseUrl = 'https://test.outline.com'
        vi.clearAllMocks()
        vi.resetModules()
    })

    it('sends an update with a random id and the mode, but no text', async () => {
        const { apiRequest, supportsEditMode } = await setup()
        apiRequest.mockRejectedValue(apiError(400, 'text is required when using patch editMode'))

        await supportsEditMode('patch')

        expect(apiRequest).toHaveBeenCalledWith('documents.update', {
            id: expect.stringMatching(
                /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
            ),
            editMode: 'patch',
        })
    })

    it.each([
        [
            'a 400 asking for the text',
            apiError(400, 'text is required when using append, prepend, or editMode'),
            true,
        ],
        [
            'a 400 refusing the mode itself',
            apiError(400, 'editMode: Invalid option: expected one of "replace"|"append"|"prepend"'),
            false,
        ],
        ['a 404 for the id', apiError(404, 'Resource not found'), false],
        ['a 403 for the id', apiError(403, 'Authorization error'), false],
    ])('answers %s with %s', async (_label, reply, expected) => {
        const { apiRequest, supportsEditMode } = await setup()
        apiRequest.mockRejectedValue(reply)

        await expect(supportsEditMode('prepend')).resolves.toBe(expected)
    })

    it('answers false when the server accepts the update', async () => {
        const { apiRequest, supportsEditMode } = await setup()
        apiRequest.mockResolvedValue({ data: {} })

        await expect(supportsEditMode('prepend')).resolves.toBe(false)
    })

    it.each([
        ['a server error', apiError(500, 'Server exploded'), 'API error: Server exploded'],
        ['a rate limit', apiError(429, 'Rate limit exceeded'), 'API error: Rate limit exceeded'],
        [
            'an auth failure',
            apiError(401, 'Authentication required'),
            'API error: Authentication required',
        ],
        ['a network failure', new TypeError('fetch failed'), 'fetch failed'],
    ])('passes on %s instead of answering', async (_label, reply, message) => {
        const { apiRequest, supportsEditMode } = await setup()
        apiRequest.mockRejectedValue(reply)

        await expect(supportsEditMode('prepend')).rejects.toThrow(message)
    })

    it('asks once per instance and mode', async () => {
        const { apiRequest, supportsEditMode } = await setup()
        apiRequest.mockRejectedValue(apiError(400, 'text is required when using patch editMode'))

        await supportsEditMode('patch')
        await supportsEditMode('patch')
        await supportsEditMode('prepend')
        context.baseUrl = 'https://other.example.com'
        await supportsEditMode('patch')

        expect(apiRequest).toHaveBeenCalledTimes(3)
    })

    it('asks again after a check that failed', async () => {
        const { apiRequest, supportsEditMode } = await setup()
        apiRequest.mockRejectedValueOnce(apiError(500, 'Server exploded'))
        apiRequest.mockRejectedValueOnce(
            apiError(400, 'text is required when using patch editMode'),
        )

        await expect(supportsEditMode('patch')).rejects.toThrow('Server exploded')
        await expect(supportsEditMode('patch')).resolves.toBe(true)
        expect(apiRequest).toHaveBeenCalledTimes(2)
    })
})
