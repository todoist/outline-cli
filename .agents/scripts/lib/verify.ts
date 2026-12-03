import { spawn } from 'node:child_process'
import { createWriteStream, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { cleanGitEnv, git } from './git.ts'
import { forgetPassedPatch, recordPassedPatch } from './patches.ts'
import { clearVerified, stateDir, writeVerified } from './state.ts'
import {
    changedCodePaths,
    changedSince,
    classify,
    codeFingerprint,
    commitFingerprint,
    needsChecks,
    snapshot,
} from './tree.ts'

export type Step = {
    name: string
    command: string
    args: string[]
    /** Runs only after this step has passed. Steps without one start together. */
    after?: string
    /** Starts only after these steps have finished, passed or not: they share files on disk. */
    waitFor?: string[]
    env?: Record<string, string>
    /**
     * Runs only when a path changed since the base starts with one of these, or a file was deleted
     * or renamed (the agent docs may name it). With nothing changed it runs, as every step does.
     * CI runs the step on every pull request regardless.
     */
    onlyWhenChanged?: string[]
}

export type VerifyOptions = {
    root: string
    steps: Step[]
    /** Where the branch left the default branch; undefined when there is no default branch. */
    base: string | undefined
    baseName?: string
    out?: (line: string) => void
}

export type VerifyResult = { ok: boolean; recorded: boolean }

const LOG_TAIL_LINES = 30

export async function runVerify(options: VerifyOptions): Promise<VerifyResult> {
    const { root, steps, base, baseName = 'main', out = console.log } = options

    // What changed since the base, or undefined when there is no base and every step runs.
    let changes: string[] | undefined
    if (base === undefined) {
        out(`No ${baseName} branch found, so checking the whole tree.`)
    } else {
        changes = changedSince(root, base)
        const kinds = new Set(
            changes.map((path) => (needsChecks(root, path) ? 'code' : classify(path))),
        )
        if (changes.length > 0 && !kinds.has('code')) {
            if (kinds.has('unchecked')) {
                const unchecked = changes.filter((path) => classify(path) === 'unchecked')
                out(`No local check reads what changed since ${baseName}: ${unchecked.join(', ')}.`)
                out('CI is the only check for these. Nothing recorded.')
            } else {
                out(`Only docs changed since ${baseName}: nothing to check. Nothing recorded.`)
            }
            return { ok: true, recorded: false }
        }
        if (changes.length === 0) out(`No changes since ${baseName}; checking the tree anyway.`)
    }

    // From here the checks run, so a run that does not end in a pass must not leave an earlier
    // pass behind, of the tree or of the branch's changes. (A docs-only run returns above: docs
    // are outside the fingerprint, so an earlier pass is still valid.)
    clearVerified(root)
    const head = git(root, ['rev-parse', 'HEAD'])
    const commit = head.ok ? head.stdout.trim() : undefined
    if (commit !== undefined && base !== undefined) forgetPassedPatch(root, base, commit)
    const before = snapshot(root)

    const logDir = join(stateDir(root), 'logs')
    mkdirSync(logDir, { recursive: true })
    const skipped = new Set(
        steps.filter((step) => nothingItReadsChanged(root, step, changes)).map((step) => step.name),
    )
    for (const name of skipped) {
        out(
            `- ${name} skipped: nothing it reads changed since ${baseName}; CI runs it on every pull request`,
        )
    }
    const passed = await runSteps(root, steps, logDir, out, skipped)
    if (!passed) return { ok: false, recorded: false }

    const after = snapshot(root)
    if (codeFingerprint(after) !== codeFingerprint(before)) {
        const changed = changedCodePaths(before, after)
        out(`Files changed during the run: ${changed.join(', ')}. Nothing recorded; run it again.`)
        return { ok: false, recorded: false }
    }

    const fingerprint = codeFingerprint(after)
    writeVerified(root, { fingerprint, head: commit ?? 'none', at: new Date().toISOString() })
    // When the tree is exactly the last commit, its changes can push again after a rebase.
    if (
        commit !== undefined &&
        base !== undefined &&
        commitFingerprint(root, commit) === fingerprint
    ) {
        recordPassedPatch(root, base, commit)
    }
    out(`Verified. Recorded fingerprint ${fingerprint.slice(0, 12)}.`)
    return { ok: true, recorded: true }
}

/** Whether a step that reads only some paths can be left out: none of them changed. */
function nothingItReadsChanged(root: string, step: Step, changes: string[] | undefined): boolean {
    const prefixes = step.onlyWhenChanged
    // With nothing changed, verify checks the whole tree, so every step runs.
    if (changes === undefined || changes.length === 0 || prefixes === undefined) return false
    // A deleted or renamed file can be one the agent docs name, which the tests check exists.
    if (changes.some((path) => !existsSync(join(root, path)))) return false
    return !changes.some((path) => prefixes.some((prefix) => path.startsWith(prefix)))
}

async function runSteps(
    root: string,
    steps: Step[],
    logDir: string,
    out: (line: string) => void,
    /** Steps left out, which count as passed, so the steps after them still run. */
    skipped: Set<string>,
): Promise<boolean> {
    const results = new Map<string, Promise<boolean>>()
    const start = (step: Step): Promise<boolean> => {
        const existing = results.get(step.name)
        if (existing) return existing
        if (skipped.has(step.name)) {
            const result = Promise.resolve(true)
            results.set(step.name, result)
            return result
        }
        const find = (name: string) => {
            const found = steps.find((s) => s.name === name)
            if (!found) throw new Error(`step ${step.name} runs after unknown ${name}`)
            return found
        }
        const dependency = step.after ? find(step.after) : undefined
        const waits = (step.waitFor ?? []).map(find)
        const result = Promise.all([
            dependency ? start(dependency) : Promise.resolve(true),
            ...waits.map(start),
        ]).then(([ready]) => {
            if (ready) return runStep(root, step, logDir, out)
            out(`- ${step.name} skipped: ${step.after} failed`)
            return false
        })
        results.set(step.name, result)
        return result
    }
    const outcomes = await Promise.all(steps.map(start))
    return outcomes.every(Boolean)
}

function runStep(
    root: string,
    step: Step,
    logDir: string,
    out: (line: string) => void,
): Promise<boolean> {
    const logPath = join(logDir, `${step.name.replace(/[^\w.-]/g, '_')}.log`)
    const log = createWriteStream(logPath)
    const startedAt = Date.now()
    return new Promise((resolve) => {
        const child = spawn(step.command, step.args, {
            cwd: root,
            env: { ...cleanGitEnv(), ...step.env },
            stdio: ['ignore', 'pipe', 'pipe'],
        })
        child.stdout.pipe(log, { end: false })
        child.stderr.pipe(log, { end: false })
        let finished = false
        const finish = (code: number | null, error?: Error) => {
            if (finished) return
            finished = true
            if (error) log.write(`\n${error.message}\n`)
            log.end(() => {
                const seconds = ((Date.now() - startedAt) / 1000).toFixed(1)
                if (code === 0) {
                    out(`✓ ${step.name} (${seconds}s)`)
                    resolve(true)
                    return
                }
                const lines = readFileSync(logPath, 'utf8').trimEnd().split('\n')
                out(`✗ ${step.name} (${error ? error.message : `exit ${code}`}, ${seconds}s)`)
                for (const line of lines.slice(-LOG_TAIL_LINES)) out(`    ${line}`)
                out(`    full log: ${relative(process.cwd(), logPath) || logPath}`)
                resolve(false)
            })
        }
        child.on('error', (error) => finish(null, error))
        child.on('close', (code) => finish(code))
    })
}
