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
    baseURL: process.env.SERVER_URL ?? "http://127.0.0.1:5173",
    // The public server makes its own certificate for a name that is not on the internet.
    ignoreHTTPSErrors: true,
    screenshot: "only-on-failure",
    trace: "retain-on-failure",
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
});
