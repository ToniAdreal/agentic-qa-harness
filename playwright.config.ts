import { defineConfig } from "@playwright/test";

const PORT = 3100;

export default defineConfig({
  testDir: "e2e",
  timeout: 60_000,
  // Retries would mask the raw pass/fail outcomes flake detection needs.
  retries: 0,
  // The system under test is a single-process demo with a JSON store;
  // serial execution keeps runs deterministic.
  workers: 1,
  reporter: [
    ["list"],
    ["json", { outputFile: process.env.PW_JSON_OUT ?? "runs/last.json" }],
  ],
  use: {
    baseURL: `http://127.0.0.1:${PORT}`,
    trace: "off",
  },
  webServer: {
    command: "node scripts/start-sut.mjs",
    url: `http://127.0.0.1:${PORT}`,
    timeout: 300_000,
    reuseExistingServer: !process.env.CI,
  },
});
