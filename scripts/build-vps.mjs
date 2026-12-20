import { build } from "esbuild";

await build({
  entryPoints: ["src/http.ts", "src/index.ts"],
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node24",
  banner: {
    js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);",
  },
  outdir: "dist",
});
