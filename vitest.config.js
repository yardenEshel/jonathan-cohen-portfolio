import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

const migrations = await readD1Migrations("workers/migrations");

const project = (name, configPath, include, bindings = {}) => ({
  plugins: [
    cloudflareTest({
      wrangler: { configPath },
      miniflare: { bindings: { TEST_MIGRATIONS: migrations, ...bindings } },
    }),
  ],
  test: { name, include, setupFiles: ["tests/workers/setup.js"] },
});

export default defineConfig({
  test: {
    projects: [
      project("site", "./wrangler.site.jsonc", ["tests/workers/{schema,site,job}.test.js"], { JOB_TOKEN: "test-job-token" }),
      project("admin", "./wrangler.admin.jsonc", ["tests/workers/{admin,access}.test.js"], { REQUIRE_ACCESS: "0" }),
    ],
  },
});
