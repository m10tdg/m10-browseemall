import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    testTimeout: 120_000,
    hookTimeout: 120_000,
    // config.ts requires a JWT secret; tests never talk to the auth-service.
    env: { JWT_SECRET: "test-only-secret", HEADLESS: "true" },
  },
});
