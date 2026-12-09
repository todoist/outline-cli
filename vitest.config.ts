import { defineConfig } from 'vitest/config'

export default defineConfig({
    test: {
        // The package's own tests, which `npm test` and publishing run. The agent tooling's tests
        // in .agents/scripts/ have their own config, vitest.agents.config.ts. Listing src/ keeps
        // the tests of another copy of the repository inside the checkout, such as a git worktree,
        // out of this run.
        include: ['src/**/*.test.ts'],
        server: {
            deps: {
                inline: ['@todoist/cli-core'],
            },
        },
    },
})
