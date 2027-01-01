import { defineConfig, devices } from "@playwright/test";

/** Tests against a server that was installed and started before. See server-install.yml. */
export default defineConfig({
  testDir: ".",
  workers: 1,
  timeout: 600_000,
  expect: { timeout: 20_000 },
  reporter: "list",
  outputDir: "../test-results/server",
  use: {
    baseURL: "http://127.0.0.1:5173",
    screenshot: "only-on-failure",
    trace: "retain-on-failure",
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
});
