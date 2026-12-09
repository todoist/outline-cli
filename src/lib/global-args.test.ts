import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { BaseCliError } from './errors.js'
import {
    applyUserSelector,
    getGlobalArgs,
    getRequestedUserRef,
    resetGlobalArgs,
    validateRootUserFlag,
} from './global-args.js'

const COMMANDS = new Set([
    'api',
    'auth',
    'search',
    'document',
    'collection',
    'skill',
    'changelog',
    'update',
])

// The global-args store reads `process.argv` lazily and caches the result, so
// each case sets argv then clears the cache. (Static import is fine: this file
// doesn't use `vi.resetModules()`, so a dynamic import would return the same
// module instance anyway.)
function setArgv(...args: string[]) {
    process.argv = ['node', 'ol', ...args]
    resetGlobalArgs()
}

beforeEach(() => setArgv())
afterEach(() => setArgv())

describe('getRequestedUserRef', () => {
    it('resolves the ref off argv', () => {
        setArgv('--user', 'scott', 'document', 'list')
        expect(getRequestedUserRef()).toBe('scott')
    })

    it('keeps the root ref when a later token looks like --user', () => {
        setArgv('--user', 'bob', 'api', 'users.list', '--file', '--user=ada')
        expect(getRequestedUserRef()).toBe('bob')

        setArgv('--user=bob', 'document', 'list', '--user', 'ada')
        expect(getRequestedUserRef()).toBe('bob')
    })

    it('takes the last root --user', () => {
        setArgv('--user', 'ada', '--user', 'bob', 'document', 'list')
        expect(getRequestedUserRef()).toBe('bob')
    })

    it('keeps an earlier --user when a later root --user has no value', () => {
        setArgv('--user', 'bob', '--user=', 'document', 'list')
        expect(getRequestedUserRef()).toBe('bob')
    })

    it('stops reading at --', () => {
        setArgv('--', '--user', 'bob', 'document', 'list')
        expect(getRequestedUserRef()).toBeUndefined()
    })

    it('does not take -- as the value of --user', () => {
        setArgv('--user', '--', 'document', 'list')
        expect(getRequestedUserRef()).toBeUndefined()
    })

    it('ignores a --user that only appears after the command', () => {
        setArgv('api', 'users.list', '--file', '--user=ada')
        expect(getRequestedUserRef()).toBeUndefined()
    })

    it('still reads the output flags from anywhere in argv', () => {
        setArgv('--no-spinner', '--user', 'bob', 'api', 'users.list', '--json', '--accessible')
        expect(getGlobalArgs()).toMatchObject({
            user: 'bob',
            json: true,
            ndjson: false,
            noSpinner: true,
            accessible: true,
        })

        setArgv('api', 'users.list', '--ndjson')
        expect(getGlobalArgs()).toMatchObject({ json: false, ndjson: true })
    })
    // Absent-flag case is covered by the applyUserSelector no-op test below;
    // flag-form parsing (`--user=`) belongs to cli-core's parseGlobalArgs.
})

describe('validateRootUserFlag', () => {
    it('passes a valid ref', () => {
        expect(() =>
            validateRootUserFlag(['--user', 'scott', 'document', 'list'], COMMANDS),
        ).not.toThrow()
    })

    it('is silent when --user is absent', () => {
        expect(() => validateRootUserFlag(['document', 'list'], COMMANDS)).not.toThrow()
    })

    it('ignores a --user that appears after a command (left for Commander)', () => {
        // Late flag: stripUserFlag won't remove it, so Commander reports the
        // unknown option — the validator must not pre-empt with its own error.
        expect(() => validateRootUserFlag(['document', '--user'], COMMANDS)).not.toThrow()
        expect(() =>
            validateRootUserFlag(['document', 'list', '--user', 'scott'], COMMANDS),
        ).not.toThrow()
    })

    it('errors on a bare --user', () => {
        expect(() => validateRootUserFlag(['--user'], COMMANDS)).toThrow(BaseCliError)
    })

    it('errors on an empty --user=', () => {
        expect(() => validateRootUserFlag(['--user=', 'document'], COMMANDS)).toThrow(BaseCliError)
    })

    it('errors on an empty root --user even when a later token supplies one', () => {
        expect(() =>
            validateRootUserFlag(
                ['--user=', 'api', 'users.list', '--file', '--user=ada'],
                COMMANDS,
            ),
        ).toThrow(expect.objectContaining({ code: 'INVALID_USER_FLAG' }))
    })

    it('passes when a later empty --user= follows a valid one', () => {
        expect(() =>
            validateRootUserFlag(['--user', 'bob', '--user=', 'document', 'list'], COMMANDS),
        ).not.toThrow()
    })

    it('is silent for a --user after --', () => {
        expect(() => validateRootUserFlag(['--', '--user'], COMMANDS)).not.toThrow()
    })

    it('errors when --user is followed by --', () => {
        expect(() => validateRootUserFlag(['--user', '--', 'document'], COMMANDS)).toThrow(
            expect.objectContaining({ code: 'INVALID_USER_FLAG' }),
        )
    })

    it('errors when the value is a command name (forgotten value)', () => {
        expect(() => validateRootUserFlag(['--user', 'document', 'list'], COMMANDS)).toThrow(
            expect.objectContaining({ code: 'INVALID_USER_FLAG' }),
        )
    })
})

describe('applyUserSelector (entrypoint flow)', () => {
    it('validates, warms the cache, then strips --user from argv', () => {
        setArgv('--user', 'scott', 'document', 'list')
        applyUserSelector(COMMANDS)
        // Ref survives because the cache was warmed before the strip...
        expect(getRequestedUserRef()).toBe('scott')
        // ...and Commander sees argv without the root --user.
        expect(process.argv.slice(2)).toEqual(['document', 'list'])
    })

    it('keeps the root ref and leaves a later --user-like token for the command', () => {
        setArgv('--user', 'bob', 'api', 'users.list', '--file', '--user=ada')
        applyUserSelector(COMMANDS)
        expect(getRequestedUserRef()).toBe('bob')
        expect(process.argv.slice(2)).toEqual(['api', 'users.list', '--file', '--user=ada'])
    })

    it('throws before stripping when the root flag is malformed', () => {
        setArgv('--user')
        expect(() => applyUserSelector(COMMANDS)).toThrow(BaseCliError)
    })

    it('is a no-op for argv without --user', () => {
        setArgv('document', 'list')
        applyUserSelector(COMMANDS)
        expect(getRequestedUserRef()).toBeUndefined()
        expect(process.argv.slice(2)).toEqual(['document', 'list'])
    })
})
