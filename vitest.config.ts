import { defineConfig } from 'vitest/config';

export default defineConfig({
    test: {
        globals: true,
        environment: 'node',
        include: ['src/__tests__/**/*.test.ts'],
        setupFiles: ['src/__tests__/setup.ts'],
        globalSetup: ['src/__tests__/dbTemplate.ts'],
        testTimeout: 10000,
        // Files run side by side, each in a process of its own: its database is in
        // memory and its files are in a work folder (`workDir.ts`; a thread cannot
        // have one). Four is what CI's runner has cores for.
        pool: 'forks',
        maxWorkers: 4,
    },
});
