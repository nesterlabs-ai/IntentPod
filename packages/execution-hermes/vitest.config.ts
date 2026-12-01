import { defineProject } from 'vitest/config'
export default defineProject({ test: { name: 'execution-hermes', include: ['test/**/*.test.ts'] } })
