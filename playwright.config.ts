import { defineConfig } from "@playwright/test";
export default defineConfig({
  testDir: "tests",
  testMatch: "**/*.spec.ts",
  timeout: 300000,
  workers: 1,
  use: {
    actionTimeout: 12000,
    baseURL: process.env.BASE_URL || "http://127.0.0.1:3048",
    viewport: { width: 1340, height: 840 },
    video: { mode: "on", size: { width: 1340, height: 840 } },
  },
});
