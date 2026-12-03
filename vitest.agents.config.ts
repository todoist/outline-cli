import { defineConfig } from 'vitest/config'

export default defineConfig({
    test: {
        // The agent tooling's tests (`npm run test:agents`). They check the tooling, not what
        // ships, so publishing never runs them; CI runs them on every pull request.
        include: ['.agents/scripts/**/*.test.ts'],
    },
})
