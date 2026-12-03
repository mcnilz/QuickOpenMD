import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "./tests",
  use: {
    baseURL: "https://viewer.test",
    channel: process.platform === "win32" ? "msedge" : undefined,
  },
});
