import { type FetchInit, type FetchResponse, getDefaultFetch } from '@todoist/sdk-core'

/**
 * Every request the CLI makes goes through here: `@todoist/sdk-core`'s default
 * fetch, which in Node sends through undici's own `fetch`, honouring
 * `HTTP_PROXY`, `HTTPS_PROXY` and `NO_PROXY` and decoding gzip, deflate, br and
 * zstd bodies. Idle connections close after 1ms, so the process exits as soon
 * as its last request is done rather than holding a keep-alive socket open.
 *
 * It sends each request once, with no timeout of its own: wrap it in
 * `withTimeout` from `@todoist/sdk-core` where a call needs one.
 */
export function outlineFetch(url: string, init?: FetchInit): Promise<FetchResponse> {
    return getDefaultFetch({ keepAliveTimeout: 1 })(url, init)
}
