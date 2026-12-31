import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    testTimeout: 60000,
    hookTimeout: 60000,
    // Both test files write and read `<root>/importmap.json`.
    fileParallelism: false,
  },
});
