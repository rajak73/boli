import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Each test file boots an embedded Postgres (PGlite/WASM); give it room on slow machines.
    hookTimeout: 60_000,
    testTimeout: 60_000,
  },
});
