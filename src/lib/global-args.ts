import {
    createAccessibleGate,
    createGlobalArgsStore,
    createSpinnerGate,
    parseGlobalArgs,
    stripUserFlag,
} from '@todoist/cli-core'
import { CliError } from './errors.js'

type RootUserFlag = { present: boolean; value?: string }

/**
 * The root `--user` selector, read only from the tokens before the subcommand:
 * the scan stops at the first non-flag token or `--`, the same boundary
 * `stripUserFlag` uses. A later token that looks like the flag (a `--file`
 * value of `--user=bob`, a subcommand argument) is never the account selector,
 * so it can't send the request to another account. The last root `--user`
 * with a value wins, and a value-less one (`--user`, `--user=`) leaves an
 * earlier value in place; `value` is `undefined` when no root `--user` has one.
 */
function readRootUserFlag(argv: string[]): RootUserFlag {
    const flag: RootUserFlag = { present: false }
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i]
        if (arg === '--' || !arg.startsWith('-')) break
        if (arg === '--user') {
            const next = argv[i + 1]
            const hasValue = next !== undefined && next !== '--' && !next.startsWith('-')
            flag.present = true
            if (hasValue) {
                flag.value = next
                i++
            }
        } else if (arg.startsWith('--user=')) {
            flag.present = true
            flag.value = arg.slice('--user='.length) || flag.value
        }
    }
    return flag
}

// cli-core's `parseGlobalArgs` reads `--user` from anywhere in argv, so the
// account selector comes from the root tokens instead. The output flags
// (`--json`, `--ndjson`, `--no-spinner`, `--accessible`) still count anywhere.
const store = createGlobalArgsStore(() => {
    const argv = process.argv.slice(2)
    return { ...parseGlobalArgs(argv), user: readRootUserFlag(argv).value }
})

export const getGlobalArgs = store.get
export const resetGlobalArgs = store.reset

export const isAccessible = createAccessibleGate({
    envVar: 'OL_ACCESSIBLE',
    getArgs: store.get,
})

export const shouldDisableSpinner = createSpinnerGate({
    envVar: 'OL_SPINNER',
    getArgs: store.get,
})

export function isJsonMode(): boolean {
    const args = store.get()
    return args.json || args.ndjson
}

/**
 * Pre-subcommand `ol --user <ref>` selector, read from the root tokens only
 * (see `readRootUserFlag`). `applyUserSelector` strips the flag before
 * Commander parses, so this reads the value off the warmed cache.
 */
export function getRequestedUserRef(): string | undefined {
    return store.get().user
}

/**
 * Guard a root `--user` against the two common footguns before it's stripped:
 * a value-less flag (`--user`, `--user=`) and a forgotten value where the next
 * token is actually a command (`ol --user document list`). Pure — pass the
 * pre-strip argv and the set of registered command names. Reads the flag the
 * same way as `getRequestedUserRef`, so it is silent when `--user` is absent
 * or appears only *after* the subcommand (a late flag is left for Commander to
 * reject as an unknown option, matching what `stripUserFlag` leaves in argv).
 */
export function validateRootUserFlag(argv: string[], knownCommands: ReadonlySet<string>): void {
    const { present, value: ref } = readRootUserFlag(argv)
    if (!present) return
    if (!ref) {
        throw new CliError('INVALID_USER_FLAG', '--user requires a value: <id|name>.', [
            'Example: ol --user scott@example.com document list',
        ])
    }
    if (knownCommands.has(ref)) {
        throw new CliError(
            'INVALID_USER_FLAG',
            `--user requires a value: got "${ref}", which looks like a command — did you forget the value?`,
            [`Example: ol --user scott@example.com ${ref}`],
        )
    }
}

/**
 * Entrypoint wiring for the global `--user` selector, kept here so the
 * validate → warm-cache → strip order is exercised by tests rather than living
 * untested in `src/index.ts`. Validates the root flag, warms the global-args
 * cache off the *original* argv (so the ref survives), then rewrites
 * `process.argv` with the flag stripped for Commander. Throws `INVALID_USER_FLAG`
 * on a malformed root flag.
 */
export function applyUserSelector(knownCommands: ReadonlySet<string>): void {
    const original = process.argv.slice(2)
    validateRootUserFlag(original, knownCommands)
    getRequestedUserRef()
    process.argv = [process.argv[0], process.argv[1], ...stripUserFlag(original)]
}
