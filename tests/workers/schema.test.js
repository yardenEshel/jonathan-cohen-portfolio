import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";

describe("D1 schema", () => {
  it("has items and site tables", async () => {
    const { results } = await env.DB.prepare("SELECT name FROM sqlite_master WHERE type='table'").all();
    const names = results.map((r) => r.name);
    expect(names).toContain("items");
    expect(names).toContain("site");
  });

  it("rejects an unknown item status", async () => {
    await expect(
      env.DB.prepare("INSERT INTO items (id, type, slug, status) VALUES ('p-x','photo','x','done')").run()
    ).rejects.toThrow();
  });
});
