import { STATUS_CODES } from 'node:http'
import { type ApiRequestError, createApiClient, type FetchResponse } from '@todoist/sdk-core'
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
 * Send a request with the target's token, and once more with a rotated token
 * if the instance answers 401.
 */
async function sendWithAuth(
    target: AuthorizedTarget,
    send: (token: string) => Promise<FetchResponse>,
): Promise<FetchResponse> {
    const res = await send(target.token)
    if (res.status !== 401) return res
    const rotated = await rotatedToken(target)
    return rotated === undefined ? res : send(rotated)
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
 * Build the error thrown for a failed Outline API response, preferring the
 * message from Outline's JSON error body.
 */
export async function toApiError(res: FetchResponse): Promise<Error> {
    let body: unknown
    try {
        body = await res.json()
    } catch {}
    return new Error(apiErrorMessage(res.status, res.statusText, body))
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
    /** The URL the response came from, after any redirects. */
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
    return { response, url: (response as { url?: string }).url || url }
}

export type AuthorizedFetchInit = {
    method: string
    headers?: Record<string, string>
    body?: BodyInit
    redirect?: RequestRedirect
}

export type AuthorizedFetchResult = {
    response: FetchResponse
    /** Absolute URL the request went to. */
    url: string
    /** Whether that URL is on the Outline instance (and so carried the token). */
    onInstance: boolean
}

/**
 * Send a raw request with the account's bearer token, for transfers that are
 * not JSON API calls (multipart uploads, file downloads). `url` is either a
 * path on the Outline instance (`/api/...`, appended to the base URL the same
 * way `apiRequest` builds its URLs, so a sub-path install keeps its prefix) or
 * an absolute URL. The token is only attached when the URL is on the
 * instance's own origin, so it never reaches third-party storage such as S3.
 * The response is returned as-is: callers check `ok` and read the body.
 */
export async function authorizedFetch(
    url: string,
    init: AuthorizedFetchInit,
    overrides: ApiRequestOverrides = {},
): Promise<AuthorizedFetchResult> {
    const target = await resolveTarget(overrides)
    const instancePath = url.startsWith('/') && !url.startsWith('//')
    const resolved = new URL(instancePath ? `${target.baseUrl}${url}` : url)
    const onInstance = resolved.origin === new URL(target.baseUrl).origin

    const send = (token?: string) =>
        outlineFetch(resolved.toString(), {
            method: init.method,
            headers: {
                ...init.headers,
                ...(token ? { Authorization: `Bearer ${token}` } : {}),
            },
            ...(init.body === undefined ? {} : { body: init.body }),
            ...(init.redirect ? { redirect: init.redirect } : {}),
        })

    const response = onInstance ? await sendWithAuth(target, send) : await send()
    return { response, url: resolved.toString(), onInstance }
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
