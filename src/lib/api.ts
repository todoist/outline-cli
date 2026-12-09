import { STATUS_CODES } from 'node:http'
import {
    type ApiRequestError,
    createApiClient,
    type FetchResponse,
    type MultipartBody,
    withRetry,
} from '@todoist/sdk-core'
import { outlineFetch } from '../transport/outline-fetch.js'
import { TOKEN_ENV_VAR } from './auth-constants.js'
import { getApiToken, getRequestContext, proactiveRefresh, reactiveRefresh } from './auth.js'
import { type SpinnerOptions, withSpinner } from './spinner.js'

type RefreshHandshake = { baseUrl: string; clientId: string }

/** How long one API call may take, from sending it to reading its response. */
const API_TIMEOUT_MS = 30_000

/**
 * Spinner configuration mapping API paths to spinner options.
 * Blue for read operations, green for creates, yellow for updates/deletes.
 */
const API_SPINNER_CONFIG: Record<string, SpinnerOptions> = {
    'auth.info': { text: 'Checking authentication...', color: 'blue' },
    'documents.search': { text: 'Searching documents...', color: 'blue' },
    'documents.list': { text: 'Loading documents...', color: 'blue' },
    'documents.info': { text: 'Loading document...', color: 'blue' },
    'documents.create': { text: 'Creating document...', color: 'green' },
    'documents.update': { text: 'Updating document...', color: 'yellow' },
    'documents.delete': { text: 'Deleting document...', color: 'yellow' },
    'documents.move': { text: 'Moving document...', color: 'yellow' },
    'documents.archive': { text: 'Archiving document...', color: 'yellow' },
    'documents.unarchive': { text: 'Unarchiving document...', color: 'yellow' },
    'collections.list': { text: 'Loading collections...', color: 'blue' },
    'collections.info': { text: 'Loading collection...', color: 'blue' },
    'collections.create': { text: 'Creating collection...', color: 'green' },
    'collections.update': { text: 'Updating collection...', color: 'yellow' },
    'collections.delete': { text: 'Deleting collection...', color: 'yellow' },
    'attachments.create': { text: 'Creating attachment...', color: 'green' },
    'attachments.delete': { text: 'Deleting attachment...', color: 'yellow' },
}

export interface Pagination {
    offset: number
    limit: number
    /** Outline sends `nextPath` on every page, the last one included. */
    nextPath?: string
    /** The number of results across all pages, on endpoints that count them. */
    total?: number
}

interface ApiResponse<T> {
    data: T
    pagination?: Pagination
    status?: number
    ok?: boolean
}

interface ApiError {
    error: string
    message: string
}

export interface PaginatedResult<T> {
    data: T
    pagination?: Pagination
}

export type ApiRequestOverrides = {
    token?: string
    baseUrl?: string
    /**
     * Accept a 204 No Content success as no data (`ol api`, where e.g.
     * `shares.info` answers 204). Off by default: the typed commands expect a
     * body, so their `data` is never `undefined`.
     */
    allowNoContent?: boolean
}

/**
 * Resolve the token for a request. A caller-supplied override is used as-is.
 * On the managed path, prefer the token `proactiveRefresh` resolved (rotated
 * or current) so unrefreshable/access-only accounts stay on a single store
 * read; only fall back to `getApiToken` when proactive refresh bows out.
 * `handshake` pins the refresh to the `--user` account's instance.
 */
async function resolveRequestToken(
    managed: boolean,
    override?: string,
    handshake?: RefreshHandshake,
): Promise<string> {
    if (override) return override
    if (managed) {
        const refreshed = await proactiveRefresh(handshake)
        if (refreshed) return refreshed
    }
    return getApiToken()
}

type AuthorizedTarget = {
    baseUrl: string
    token: string
    managed: boolean
    handshake?: RefreshHandshake
}

/**
 * Resolve the instance base URL and bearer token for a request, the same way
 * for JSON API calls and raw transfers (attachment uploads and downloads).
 */
async function resolveTarget(overrides: ApiRequestOverrides): Promise<AuthorizedTarget> {
    // Only stored credentials can be refreshed: a caller-supplied token
    // override or the `OUTLINE_API_TOKEN` env var is taken as-is.
    const managed = !overrides.token && !process.env[TOKEN_ENV_VAR]?.trim()

    // A caller-supplied base URL (login validate, auth status) skips account
    // resolution — those paths pass an explicit token, so no refresh runs.
    // Otherwise resolve the request's base URL and, for a `--user` account, the
    // refresh handshake that keeps rotation pinned to that account's instance.
    let resolvedBaseUrl: string
    let handshake: RefreshHandshake | undefined
    if (overrides.baseUrl) {
        resolvedBaseUrl = overrides.baseUrl.replace(/\/$/, '')
    } else {
        const ctx = await getRequestContext()
        resolvedBaseUrl = ctx.baseUrl
        handshake = ctx.handshake
    }

    const token = await resolveRequestToken(managed, overrides.token, handshake)
    return { baseUrl: resolvedBaseUrl, token, managed, handshake }
}

/**
 * The token to send again with after the instance answers 401, or `undefined`
 * to give up. Only a managed token is rotated, with a forced refresh.
 * `reactiveRefresh` throws `NoTokenError` when the refresh token is gone, so an
 * unrecoverable 401 surfaces the re-login hint.
 */
async function rotatedToken(target: AuthorizedTarget): Promise<string | undefined> {
    if (!target.managed || !(await reactiveRefresh(target.handshake))) return undefined
    return getApiToken()
}

/**
 * The message for a failed Outline API response: the `message` from Outline's
 * JSON error body when there is one, else the status line.
 */
function apiErrorMessage(status: number, statusText: string, body: unknown): string {
    const message =
        typeof body === 'object' && body !== null ? (body as Partial<ApiError>).message : undefined
    return message ? `API error: ${message}` : `API error: ${status} ${statusText}`
}

/**
 * The message for a failed transfer to third-party storage (S3 and
 * compatibles), which answers with an XML error body rather than Outline's
 * JSON: the status line, and S3's `<Message>` when there is one.
 */
function storageErrorMessage(status: number, statusText: string, body: unknown): string {
    const detail =
        typeof body === 'string'
            ? (body.match(/<Message>([^<]*)<\/Message>/)?.[1]?.trim() ?? '')
            : ''
    return `Storage error: ${`${status} ${statusText}`.trim()}${detail ? ` (${detail})` : ''}`
}

/**
 * Turn sdk-core's error for a failed API call into the CLI's. A request that
 * got no response keeps sdk-core's `NetworkError`, whose message names the
 * cause (`fetch failed (ECONNREFUSED: ...)`), and a download that redirected
 * too many times keeps its message too, rather than reading as a 302.
 */
function toCliApiError(error: ApiRequestError): Error {
    const status = error.httpStatusCode
    if (status === undefined || (status >= 300 && status < 400)) return error
    return new Error(apiErrorMessage(status, STATUS_CODES[status] ?? '', error.responseData), {
        cause: error,
    })
}

/** Turn sdk-core's error for a failed transfer to storage into the CLI's. */
function toStorageError(error: ApiRequestError): Error {
    const status = error.httpStatusCode
    if (status === undefined) return error
    return new Error(storageErrorMessage(status, STATUS_CODES[status] ?? '', error.responseData), {
        cause: error,
    })
}

/**
 * An sdk-core API client for the target's instance and token. The token only
 * goes to the instance's own origin.
 */
function createOutlineClient(target: AuthorizedTarget) {
    let token = target.token
    return createApiClient({
        baseUrl: `${target.baseUrl}/api`,
        token: () => token,
        fetch: outlineFetch,
        timeout: API_TIMEOUT_MS,
        createError: toCliApiError,
        onUnauthorized: async () => {
            const rotated = await rotatedToken(target)
            if (rotated === undefined) return false
            token = rotated
            return true
        },
    })
}

/**
 * Core API request function without spinner wrapping.
 */
async function rawApiRequest<T>(
    path: string,
    body: object = {},
    overrides: ApiRequestOverrides = {},
): Promise<PaginatedResult<T | undefined>> {
    const client = createOutlineClient(await resolveTarget(overrides))
    const { data: json, status } = await client.requestWithResponse<ApiResponse<T> | undefined>({
        method: 'POST',
        path,
        body,
    })

    // A success with no body: there is no data, and nothing to parse.
    if (json === undefined) {
        if (status === 204 && overrides.allowNoContent) return { data: undefined }
        throw new Error(apiErrorMessage(status, STATUS_CODES[status] ?? '', undefined))
    }
    // The client hands back a body that isn't JSON as text. The message leaves
    // it out, as it may be a file's contents.
    if (typeof json !== 'object' || json === null) {
        throw new SyntaxError(`${path} did not return JSON`)
    }
    return { data: json.data, pagination: json.pagination }
}

export type AuthorizedDownload = {
    /** The successful response, unread. */
    response: FetchResponse
    /**
     * The URL the response came from, after any redirects, or `''` when the
     * response doesn't say.
     */
    url: string
}

/**
 * Download a file from a path on the Outline instance, such as
 * `/api/attachments.redirect?id=...`, appended to the base URL the way
 * `apiRequest` builds its URLs, so a sub-path install keeps its prefix.
 *
 * Redirects are followed (at most 5), and the bearer token is dropped at the
 * first one to another origin, so it never reaches third-party storage such as
 * S3. A 401 from the instance refreshes a stored token and tries once more. The
 * response comes back unread, with no timeout, for the caller to stream; an
 * error status rejects with the same error `apiRequest` throws.
 */
export async function authorizedDownload(
    path: string,
    overrides: ApiRequestOverrides = {},
): Promise<AuthorizedDownload> {
    const target = await resolveTarget(overrides)
    const url = `${target.baseUrl}${path}`
    const response = await createOutlineClient(target).download({ url, timeout: 0 })
    // undici's response carries the URL it was fetched from, which after
    // redirects is the last one's target. sdk-core's response type leaves it out.
    return { response, url: (response as { url?: string }).url ?? '' }
}

/**
 * Upload a file as a `multipart/form-data` POST, to where `attachments.create`
 * said: a path on the Outline instance (`/api/files.create` with local storage,
 * appended to the base URL the way `apiRequest` builds its URLs) or a presigned
 * POST to storage such as S3.
 *
 * The token goes only to the instance, where a 401 refreshes a stored token and
 * sends once more, and never to storage. There is no timeout, as a large file
 * can take a while. A failure rejects with the error `apiRequest` throws for the
 * instance, and with a `Storage error: ...` for storage.
 */
export async function postUpload(
    url: string,
    body: MultipartBody,
    overrides: ApiRequestOverrides = {},
): Promise<void> {
    const target = await resolveTarget(overrides)
    const instancePath = url.startsWith('/') && !url.startsWith('//')
    const absolute = instancePath ? `${target.baseUrl}${url}` : url
    const onInstance = new URL(absolute).origin === new URL(target.baseUrl).origin
    const client = onInstance
        ? createOutlineClient(target)
        : createApiClient({ baseUrl: absolute, fetch: outlineFetch, createError: toStorageError })
    await client.request({
        method: 'POST',
        baseUrl: absolute,
        path: '',
        body,
        timeout: 0,
        ignoreResponseBody: true,
    })
}

/**
 * Upload a file with a presigned PUT, which `attachments.create` hands out for
 * S3-compatible storage. The URL carries its own signature, so no token is
 * sent. There is no timeout. A failure rejects with a `Storage error: ...`.
 */
export async function putUpload(
    url: string,
    init: { headers: Record<string, string>; body: Blob },
): Promise<void> {
    // `withRetry` never sends a PUT twice, but turns one that got no response
    // into sdk-core's `NetworkError`, which names the cause, as `postUpload`'s
    // client does.
    const response = await withRetry(outlineFetch)(url, { method: 'PUT', ...init })
    if (response.ok) return
    let body = ''
    try {
        body = await response.text()
    } catch {}
    throw new Error(storageErrorMessage(response.status, response.statusText, body))
}

/**
 * Public API request function that wraps rawApiRequest with automatic spinners.
 * Spinner messages are configured per API path in API_SPINNER_CONFIG.
 */
export async function apiRequest<T>(
    path: string,
    body: object | undefined,
    overrides: ApiRequestOverrides & { allowNoContent: true },
): Promise<PaginatedResult<T | undefined>>
export async function apiRequest<T>(
    path: string,
    body?: object,
    overrides?: ApiRequestOverrides & { allowNoContent?: false },
): Promise<PaginatedResult<T>>
export async function apiRequest<T>(
    path: string,
    body: object = {},
    overrides: ApiRequestOverrides = {},
): Promise<PaginatedResult<T | undefined>> {
    const spinnerConfig = API_SPINNER_CONFIG[path] ?? {
        text: 'Loading...',
        color: 'blue' as const,
    }

    return withSpinner(spinnerConfig, () => rawApiRequest<T>(path, body, overrides))
}
