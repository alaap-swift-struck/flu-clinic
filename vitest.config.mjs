import { defineConfig } from "vitest/config";
import { cloudflareTest } from "@cloudflare/vitest-pool-workers";

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        // Glide credentials are secrets in production. The suite never talks to
        // the real Glide — every outbound call is intercepted and served from an
        // in-memory fake (see test/worker.spec.js) — so these are placeholders.
        bindings: {
          GLIDE_APP_ID: "test-app-id",
          GLIDE_TEAM_KEY: "test-team-key",
          GLIDE_TABLE_ID: "native-table-testtable",
          AUTO_RELEASE_BUFFER_MINUTES: "120",
        },
      },
    }),
  ],
});
