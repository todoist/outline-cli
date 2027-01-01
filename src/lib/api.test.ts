import { createMultipartBody, toFilePart } from '@todoist/sdk-core'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { errResponse, okResponse } from '../_fixtures/auth.js'

const authMocks = vi.hoisted(() => ({
    getApiToken: vi.fn(async () => 'test-token'),
    getRequestContext: vi.fn(async () => ({ baseUrl: 'https://test.outline.com' })),
    proactiveRefresh: vi.fn(async () => undefined),
    reactiveRefresh: vi.fn(async () => false),
}))

vi.mock('./auth.js', () => authMocks)

vi.mock('../transport/outline-fetch.js', () => ({
    outlineFetch: vi.fn(),
}))

beforeEach(() => {
    delete process.env.OUTLINE_API_TOKEN
    authMocks.getApiToken.mockReset().mockResolvedValue('test-token')
    authMocks.getRequestContext
        .mockReset()
        .mockResolvedValue({ baseUrl: 'https://test.outline.com' })
    authMocks.proactiveRefresh.mockReset().mockResolvedValue(undefined)
    authMocks.reactiveRefresh.mockReset().mockResolvedValue(false)
})

afterEach(() => {
    vi.clearAllMocks()
    vi.unstubAllEnvs()
})

describe('apiRequest', () => {
    it('sends API requests through outlineFetch', async () => {
        const { outlineFetch } = await import('../transport/outline-fetch.js')
        ;(outlineFetch as ReturnType<typeof vi.fn>).mockResolvedValue(
            okResponse({ data: { id: '123' } }),
        )

        const { apiRequest } = await import('./api.js')
        await apiRequest('documents.info', { id: 'abc' })

        expect(outlineFetch).toHaveBeenCalledTimes(1)
        const [url, init] = vi.mocked(outlineFetch).mock.calls[0]
        expect(url).toBe('https://test.outline.com/api/documents.info')
        expect(init?.method).toBe('POST')
        expect(init?.body).toBe(JSON.stringify({ id: 'abc' }))
        const headers = new Headers(init?.headers)
        expect(headers.get('Content-Type')).toBe('application/json')
        expect(headers.get('Authorization')).toBe('Bearer test-token')
    })

    it('gives up on an API call that has not answered after 30 seconds', async () => {
        const { outlineFetch } = await import('../transport/outline-fetch.js')
        vi.mocked(outlineFetch).mockReturnValue(new Promise(() => {}))
        const { apiRequest } = await import('./api.js')

        vi.useFakeTimers()
        try {
            const request = expect(apiRequest('documents.list')).rejects.toThrow(
                'Request timed out after 30000ms',
            )
            await vi.advanceTimersByTimeAsync(30_000)
            await request
        } finally {
            vi.useRealTimers()
        }
    })

    it('sends a write once when the instance cannot be reached, naming the cause', async () => {
        const { outlineFetch } = await import('../transport/outline-fetch.js')
        vi.mocked(outlineFetch).mockRejectedValue(
            new TypeError('fetch failed', {
                cause: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:443'), {
                    code: 'ECONNREFUSED',
                }),
            }),
        )

        const { apiRequest } = await import('./api.js')
        await expect(apiRequest('documents.create', { title: 'x' })).rejects.toThrow(
            /fetch failed \(ECONNREFUSED/,
        )
        expect(outlineFetch).toHaveBeenCalledTimes(1)
    })

    it('returns data and pagination', async () => {
        const { outlineFetch } = await import('../transport/outline-fetch.js')
        ;(outlineFetch as ReturnType<typeof vi.fn>).mockResolvedValue(
            okResponse({ data: [{ id: '1' }], pagination: { offset: 0, limit: 25 } }),
        )

        const { apiRequest } = await import('./api.js')
        const result = await apiRequest('documents.list')

        expect(result.data).toEqual([{ id: '1' }])
        expect(result.pagination).toEqual({ offset: 0, limit: 25 })
    })

    it('returns no data for a 204 No Content success', async () => {
        const { outlineFetch } = await import('../transport/outline-fetch.js')
        ;(outlineFetch as ReturnType<typeof vi.fn>).mockResolvedValue(
            new Response(null, { status: 204 }),
        )

        const { apiRequest } = await import('./api.js')
        const result = await apiRequest(
            'shares.info',
            { documentId: 'abc' },
            { allowNoContent: true },
        )

        expect(result).toEqual({ data: undefined })
    })

    it('fails on a response that is not JSON, without quoting it', async () => {
        const { outlineFetch } = await import('../transport/outline-fetch.js')
        vi.mocked(outlineFetch).mockResolvedValue(new Response('top secret file contents'))

        const { apiRequest } = await import('./api.js')
        const request = apiRequest('attachments.redirect', { id: 'a' })

        await expect(request).rejects.toThrow(SyntaxError)
        await expect(request).rejects.toThrow('attachments.redirect did not return JSON')
    })

    it('fails on a 204 unless the caller allows no content', async () => {
        const { outlineFetch } = await import('../transport/outline-fetch.js')
        ;(outlineFetch as ReturnType<typeof vi.fn>).mockResolvedValue(
            new Response(null, { status: 204 }),
        )

        const { apiRequest } = await import('./api.js')

        await expect(apiRequest('documents.info', { id: 'abc' })).rejects.toThrow(
            'API error: 204 No Content',
        )
    })

    it('throws on non-ok response with API message', async () => {
        const { outlineFetch } = await import('../transport/outline-fetch.js')
        ;(outlineFetch as ReturnType<typeof vi.fn>).mockResolvedValue(
            errResponse(500, 'Internal Server Error', {
                error: 'server_error',
                message: 'Server exploded',
            }),
        )

        const { apiRequest } = await import('./api.js')
        await expect(apiRequest('documents.list')).rejects.toThrow('Server exploded')
    })

    it('throws generic message when no API error body', async () => {
        const mockResponse = {
            ok: false,
            status: 500,
            statusText: 'Internal Server Error',
            json: async () => {
                throw new Error('not json')
            },
        }
        const { outlineFetch } = await import('../transport/outline-fetch.js')
        ;(outlineFetch as ReturnType<typeof vi.fn>).mockResolvedValue(mockResponse)

        const { apiRequest } = await import('./api.js')
        await expect(apiRequest('documents.list')).rejects.toThrow(
            'API error: 500 Internal Server Error',
        )
    })

    it('force-refreshes and retries once when a managed token gets a 401', async () => {
        const { outlineFetch } = await import('../transport/outline-fetch.js')
        const f = outlineFetch as ReturnType<typeof vi.fn>
        f.mockResolvedValueOnce(errResponse(401, 'Unauthorized'))
        f.mockResolvedValueOnce(okResponse({ data: { id: 'ok' } }))
        authMocks.reactiveRefresh.mockResolvedValueOnce(true)
        authMocks.getApiToken
            .mockResolvedValueOnce('stale-token')
            .mockResolvedValueOnce('rotated-token')

        const { apiRequest } = await import('./api.js')
        const result = await apiRequest('documents.info', { id: 'abc' })

        expect(result.data).toEqual({ id: 'ok' })
        expect(authMocks.reactiveRefresh).toHaveBeenCalledTimes(1)
        expect(f).toHaveBeenCalledTimes(2)
        const retryHeaders = f.mock.calls[1][1].headers as Record<string, string>
        expect(retryHeaders.Authorization).toBe('Bearer rotated-token')
    })

    it('surfaces the re-login hint when a 401 finds no refresh token', async () => {
        const { outlineFetch } = await import('../transport/outline-fetch.js')
        vi.mocked(outlineFetch).mockResolvedValue(errResponse(401, 'Unauthorized'))
        const { NoTokenError } = await vi.importActual<typeof import('./auth.js')>('./auth.js')
        authMocks.reactiveRefresh.mockRejectedValueOnce(new NoTokenError())

        const { apiRequest } = await import('./api.js')
        await expect(apiRequest('documents.list')).rejects.toMatchObject({ code: 'NO_TOKEN' })
        expect(outlineFetch).toHaveBeenCalledTimes(1)
    })

    it('does not refresh a token from OUTLINE_API_TOKEN that gets a 401', async () => {
        vi.stubEnv('OUTLINE_API_TOKEN', 'env-token')
        authMocks.getApiToken.mockResolvedValue('env-token')
        const { outlineFetch } = await import('../transport/outline-fetch.js')
        vi.mocked(outlineFetch).mockResolvedValue(
            errResponse(401, 'Unauthorized', { message: 'Authorization error' }),
        )

        const { apiRequest } = await import('./api.js')
        await expect(apiRequest('documents.list')).rejects.toThrow('API error: Authorization error')
        expect(outlineFetch).toHaveBeenCalledTimes(1)
        expect(authMocks.reactiveRefresh).not.toHaveBeenCalled()
    })

    it('keeps a sub-path in the base URL', async () => {
        authMocks.getRequestContext.mockResolvedValue({ baseUrl: 'https://example.com/wiki' })
        const { outlineFetch } = await import('../transport/outline-fetch.js')
        vi.mocked(outlineFetch).mockResolvedValue(okResponse({ data: {} }))

        const { apiRequest } = await import('./api.js')
        await apiRequest('documents.info', { id: 'abc' })

        expect(vi.mocked(outlineFetch).mock.calls[0][0]).toBe(
            'https://example.com/wiki/api/documents.info',
        )
    })

    it('proactively refreshes a managed token and uses the rotated token (no extra store read)', async () => {
        const { outlineFetch } = await import('../transport/outline-fetch.js')
        const f = outlineFetch as ReturnType<typeof vi.fn>
        f.mockResolvedValue(okResponse({ data: {} }))
        authMocks.proactiveRefresh.mockResolvedValueOnce('rotated-proactive')

        const { apiRequest } = await import('./api.js')
        await apiRequest('documents.list')

        expect(authMocks.proactiveRefresh).toHaveBeenCalledTimes(1)
        // The proactive token is reused — no fallback read of getApiToken.
        expect(authMocks.getApiToken).not.toHaveBeenCalled()
        const headers = f.mock.calls[0][1].headers as Record<string, string>
        expect(headers.Authorization).toBe('Bearer rotated-proactive')
    })

    it('does not refresh when OUTLINE_API_TOKEN is set (unmanaged token)', async () => {
        vi.stubEnv('OUTLINE_API_TOKEN', 'env-tok')
        const { outlineFetch } = await import('../transport/outline-fetch.js')
        ;(outlineFetch as ReturnType<typeof vi.fn>).mockResolvedValue(okResponse({ data: {} }))

        const { apiRequest } = await import('./api.js')
        await apiRequest('documents.list')

        expect(authMocks.proactiveRefresh).not.toHaveBeenCalled()
        expect(authMocks.reactiveRefresh).not.toHaveBeenCalled()
    })
})

describe('authorizedDownload', () => {
    const ATTACHMENT = '/api/attachments.redirect?id=1'

    function redirect(location: string): Response {
        return new Response(null, { status: 302, headers: { location } })
    }

    /** A response as undici returns it, carrying the URL it was fetched from. */
    function served(body: string, url: string): Response {
        const response = new Response(body)
        Object.defineProperty(response, 'url', { value: url })
        return response
    }

    async function sent() {
        const { outlineFetch } = await import('../transport/outline-fetch.js')
        return vi.mocked(outlineFetch).mock.calls.map(([url, init]) => ({
            url,
            authorization: new Headers(init?.headers).get('Authorization'),
        }))
    }

    it('sends the token to the instance and drops it at a redirect to storage', async () => {
        const { outlineFetch } = await import('../transport/outline-fetch.js')
        vi.mocked(outlineFetch)
            .mockResolvedValueOnce(redirect('https://bucket.s3.amazonaws.com/a/plan.pdf?s=1'))
            .mockResolvedValueOnce(served('pdf', 'https://bucket.s3.amazonaws.com/a/plan.pdf?s=1'))

        const { authorizedDownload } = await import('./api.js')
        const result = await authorizedDownload(ATTACHMENT)

        expect(await sent()).toEqual([
            {
                url: 'https://test.outline.com/api/attachments.redirect?id=1',
                authorization: 'Bearer test-token',
            },
            { url: 'https://bucket.s3.amazonaws.com/a/plan.pdf?s=1', authorization: null },
        ])
        expect(result.url).toBe('https://bucket.s3.amazonaws.com/a/plan.pdf?s=1')
        expect(await result.response.text()).toBe('pdf')
    })

    it.each([
        [
            'a sub-path install',
            'https://example.com/wiki',
            ['/wiki/api/files.get?sig=s'],
            'https://example.com/wiki/api/files.get?sig=s',
        ],
        [
            'a storage redirect',
            'https://test.outline.com',
            ['https://bucket.s3.amazonaws.com/a?s=1', '/signed/file?s=2'],
            'https://bucket.s3.amazonaws.com/signed/file?s=2',
        ],
    ])(
        'resolves a root-relative redirect against the URL just requested (%s)',
        async (_case, baseUrl, locations, expected) => {
            authMocks.getRequestContext.mockResolvedValue({ baseUrl })
            const { outlineFetch } = await import('../transport/outline-fetch.js')
            for (const location of locations) {
                vi.mocked(outlineFetch).mockResolvedValueOnce(redirect(location))
            }
            vi.mocked(outlineFetch).mockResolvedValueOnce(new Response('x'))

            const { authorizedDownload } = await import('./api.js')
            await authorizedDownload(ATTACHMENT)

            expect((await sent()).at(-1)?.url).toBe(expected)
        },
    )

    it('gives a download no timeout, as a large file can take a while', async () => {
        const { outlineFetch } = await import('../transport/outline-fetch.js')
        vi.mocked(outlineFetch).mockResolvedValueOnce(new Response('x'))

        const { authorizedDownload } = await import('./api.js')
        await authorizedDownload(ATTACHMENT)

        expect(vi.mocked(outlineFetch).mock.calls[0]?.[1]?.timeout).toBe(0)
    })

    it('refreshes a stored token and tries once more on a 401 from the instance', async () => {
        const { outlineFetch } = await import('../transport/outline-fetch.js')
        vi.mocked(outlineFetch)
            .mockResolvedValueOnce(errResponse(401, 'Unauthorized'))
            .mockResolvedValueOnce(new Response('x'))
        authMocks.reactiveRefresh.mockResolvedValueOnce(true)
        authMocks.getApiToken.mockResolvedValueOnce('stale').mockResolvedValueOnce('rotated')

        const { authorizedDownload } = await import('./api.js')
        await authorizedDownload(ATTACHMENT)

        expect((await sent()).map((call) => call.authorization)).toEqual([
            'Bearer stale',
            'Bearer rotated',
        ])
    })

    it('does not refresh the token on a 401 from storage', async () => {
        const { outlineFetch } = await import('../transport/outline-fetch.js')
        vi.mocked(outlineFetch)
            .mockResolvedValueOnce(redirect('https://bucket.s3.amazonaws.com/a/plan.pdf?s=1'))
            .mockResolvedValueOnce(errResponse(401, 'Unauthorized'))

        const { authorizedDownload } = await import('./api.js')
        await expect(authorizedDownload(ATTACHMENT)).rejects.toThrow('401')
        expect(authMocks.reactiveRefresh).not.toHaveBeenCalled()
        expect(outlineFetch).toHaveBeenCalledTimes(2)
    })

    it('tries again when a request gets no response', async () => {
        const { outlineFetch } = await import('../transport/outline-fetch.js')
        vi.mocked(outlineFetch)
            .mockRejectedValueOnce(new TypeError('fetch failed'))
            .mockResolvedValueOnce(new Response('x'))

        const { authorizedDownload } = await import('./api.js')
        const { response } = await authorizedDownload(ATTACHMENT)

        expect(await response.text()).toBe('x')
        expect(outlineFetch).toHaveBeenCalledTimes(2)
    })

    it("leaves the URL empty when the response doesn't carry one", async () => {
        const { outlineFetch } = await import('../transport/outline-fetch.js')
        const response = new Response('x')
        Object.defineProperty(response, 'url', { value: undefined })
        vi.mocked(outlineFetch).mockResolvedValueOnce(response)

        const { authorizedDownload } = await import('./api.js')

        expect((await authorizedDownload(ATTACHMENT)).url).toBe('')
    })

    it("reports an error status with Outline's message", async () => {
        const { outlineFetch } = await import('../transport/outline-fetch.js')
        vi.mocked(outlineFetch).mockResolvedValueOnce(
            errResponse(404, 'Not Found', { error: 'not_found', message: 'Resource not found' }),
        )

        const { authorizedDownload } = await import('./api.js')
        await expect(authorizedDownload(ATTACHMENT)).rejects.toThrow(
            'API error: Resource not found',
        )
    })

    it('stops after too many redirects', async () => {
        const { outlineFetch } = await import('../transport/outline-fetch.js')
        vi.mocked(outlineFetch).mockImplementation(async () => redirect('/loop'))

        const { authorizedDownload } = await import('./api.js')
        await expect(authorizedDownload(ATTACHMENT)).rejects.toThrow('Too many redirects')
    })
})

describe('uploads', () => {
    function form() {
        return createMultipartBody({
            file: toFilePart(new Blob(['hello']), {
                fileName: 'note.txt',
                contentType: 'text/plain',
            }),
            fields: { key: 'uploads/x' },
        })
    }

    async function sent() {
        const { outlineFetch } = await import('../transport/outline-fetch.js')
        return Promise.all(
            vi.mocked(outlineFetch).mock.calls.map(async ([url, init]) => ({
                url,
                method: init?.method,
                authorization: new Headers(init?.headers).get('Authorization'),
                contentType: new Headers(init?.headers).get('Content-Type'),
                body: init?.body instanceof Blob ? await init.body.text() : init?.body,
                timeout: init?.timeout,
            })),
        )
    }

    const STORAGE_ERROR =
        '<?xml version="1.0"?><Error><Code>AccessDenied</Code><Message>Access Denied</Message></Error>'

    it('postUpload sends the token to a path on the instance, keeping a sub-path', async () => {
        authMocks.getRequestContext.mockResolvedValue({ baseUrl: 'https://example.com/wiki' })
        const { outlineFetch } = await import('../transport/outline-fetch.js')
        vi.mocked(outlineFetch).mockResolvedValueOnce(Response.json({ success: true }))
        const body = form()

        const { postUpload } = await import('./api.js')
        await postUpload('/api/files.create', body)

        const [request] = await sent()
        expect(request).toMatchObject({
            url: 'https://example.com/wiki/api/files.create',
            method: 'POST',
            authorization: 'Bearer test-token',
            contentType: body.contentType,
            timeout: 0,
        })
        expect(request?.body).toContain('filename="note.txt"')
    })

    it('postUpload never sends the token to storage, and a 401 there is not a token problem', async () => {
        const { outlineFetch } = await import('../transport/outline-fetch.js')
        vi.mocked(outlineFetch).mockResolvedValueOnce(
            new Response(STORAGE_ERROR, { status: 401, statusText: 'Unauthorized' }),
        )

        const { postUpload } = await import('./api.js')
        await expect(postUpload('https://bucket.s3.amazonaws.com', form())).rejects.toThrow(
            'Storage error: 401 Unauthorized (Access Denied)',
        )

        expect(await sent()).toMatchObject([
            { url: 'https://bucket.s3.amazonaws.com', authorization: null },
        ])
        expect(authMocks.reactiveRefresh).not.toHaveBeenCalled()
    })

    it('postUpload reports S3 failures as storage errors with the XML message', async () => {
        const { outlineFetch } = await import('../transport/outline-fetch.js')
        vi.mocked(outlineFetch).mockResolvedValueOnce(
            new Response(STORAGE_ERROR, { status: 403, statusText: 'Forbidden' }),
        )

        const { postUpload } = await import('./api.js')
        await expect(postUpload('https://bucket.s3.amazonaws.com', form())).rejects.toThrow(
            'Storage error: 403 Forbidden (Access Denied)',
        )
    })

    it('postUpload refreshes a stored token and sends the file once more on a 401 from the instance', async () => {
        const { outlineFetch } = await import('../transport/outline-fetch.js')
        vi.mocked(outlineFetch)
            .mockResolvedValueOnce(errResponse(401, 'Unauthorized'))
            .mockResolvedValueOnce(Response.json({ success: true }))
        authMocks.reactiveRefresh.mockResolvedValueOnce(true)
        authMocks.getApiToken.mockResolvedValueOnce('stale').mockResolvedValueOnce('rotated')

        const { postUpload } = await import('./api.js')
        await postUpload('/api/files.create', form())

        const requests = await sent()
        expect(requests.map((request) => request.authorization)).toEqual([
            'Bearer stale',
            'Bearer rotated',
        ])
        expect(requests[1]?.body).toBe(requests[0]?.body)
    })

    it("postUpload reports an error from the instance with Outline's message", async () => {
        const { outlineFetch } = await import('../transport/outline-fetch.js')
        vi.mocked(outlineFetch).mockResolvedValueOnce(
            errResponse(400, 'Bad Request', {
                error: 'validation_error',
                message: 'File too large',
            }),
        )

        const { postUpload } = await import('./api.js')
        await expect(postUpload('/api/files.create', form())).rejects.toThrow(
            'API error: File too large',
        )
    })

    it('putUpload sends the file with the presigned headers and no token', async () => {
        const { outlineFetch } = await import('../transport/outline-fetch.js')
        vi.mocked(outlineFetch).mockResolvedValueOnce(new Response(null, { status: 200 }))

        const { putUpload } = await import('./api.js')
        await putUpload('https://bucket.s3.amazonaws.com/x?X-Amz-Signature=s', {
            headers: { 'Content-Type': 'text/plain', 'x-amz-acl': 'private' },
            body: new Blob(['hello']),
        })

        expect(await sent()).toMatchObject([
            {
                url: 'https://bucket.s3.amazonaws.com/x?X-Amz-Signature=s',
                method: 'PUT',
                authorization: null,
                contentType: 'text/plain',
                body: 'hello',
            },
        ])
        expect(authMocks.getRequestContext).not.toHaveBeenCalled()
    })

    it('putUpload reports a failure as a storage error', async () => {
        const { outlineFetch } = await import('../transport/outline-fetch.js')
        vi.mocked(outlineFetch).mockResolvedValueOnce(
            new Response(STORAGE_ERROR, { status: 403, statusText: 'Forbidden' }),
        )

        const { putUpload } = await import('./api.js')
        await expect(
            putUpload('https://bucket.s3.amazonaws.com/x', { headers: {}, body: new Blob(['x']) }),
        ).rejects.toThrow('Storage error: 403 Forbidden (Access Denied)')
    })

    it('putUpload sends once when storage cannot be reached, naming the cause', async () => {
        const { outlineFetch } = await import('../transport/outline-fetch.js')
        vi.mocked(outlineFetch).mockRejectedValue(
            new TypeError('fetch failed', {
                cause: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:443'), {
                    code: 'ECONNREFUSED',
                }),
            }),
        )

        const { putUpload } = await import('./api.js')
        await expect(
            putUpload('https://bucket.s3.amazonaws.com/x', { headers: {}, body: new Blob(['x']) }),
        ).rejects.toThrow(/fetch failed \(ECONNREFUSED/)
        expect(outlineFetch).toHaveBeenCalledTimes(1)
    })
})
