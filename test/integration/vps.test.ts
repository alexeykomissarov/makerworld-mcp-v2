import { tmpdir } from "node:os";
import { expect, test } from "vitest";
import { TOKEN } from "../fixtures/account.js";
import { connect, fakeApi } from "../helpers.js";

test("VPS keeps the deployed tool set and checks storage before asking MakerWorld for a download", async () => {
  const api = fakeApi([]);
  const conn = await connect(api, {
    vps: true,
    token: TOKEN,
    env: { MW_DOWNLOAD_DIR: tmpdir(), MW_MAX_DOWNLOAD_MB: "1000000000" },
  });
  try {
    const { tools } = await conn.client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([
      "browse_models",
      "download_model",
      "get_collection",
      "get_contest",
      "get_model",
      "get_print_profile",
      "get_user",
      "list_categories",
      "list_comments",
      "list_contests",
      "list_my_filaments",
      "list_my_library",
      "list_my_printers",
      "list_related_models",
      "list_user_models",
      "manage_collection",
      "recommend_models",
      "save_to_collection",
      "search_collections",
      "search_models",
      "search_posts",
      "search_users",
      "whoami",
    ]);
    expect(tools.find((t) => t.name === "download_model")?.description).toContain("on the VPS");
    const result = await conn.call("download_model", { model: "40146" });
    expect(result.isError).toBe(true);
    expect(result.text).toContain("Low disk space");
    expect(api.calls).toHaveLength(0);
  } finally {
    await conn.close();
  }
});
