import type { ConfirmationOptions } from '@todoist/cli-core'
import { type Command, Option } from 'commander'
import { outputItem } from './output.js'

export type DeleteOptions = {
    yes?: boolean
    confirm?: boolean
    dryRun?: boolean
    json?: boolean
}

/**
 * Give a delete command the shared confirmation flags: `--yes` to delete,
 * `--dry-run` to preview, `--json`, and `--confirm`, the flag deletes took
 * before `--yes`, kept as a hidden alias so existing scripts still work.
 */
export function addDeleteOptions(command: Command): Command {
    return command
        .option('--yes', 'Confirm the deletion')
        .option('--dry-run', 'Preview what would happen without executing')
        .option('--json', 'Output JSON')
        .addOption(new Option('--confirm', 'Same as --yes').hideHelp())
}

export function toConfirmationOptions(opts: DeleteOptions): ConfirmationOptions {
    return { yes: Boolean(opts.yes || opts.confirm), dryRun: opts.dryRun, json: opts.json }
}

export function printDeleted(id: string, opts: DeleteOptions): void {
    outputItem({ id, deleted: true }, () => 'Deleted.', undefined, { json: opts.json })
}
