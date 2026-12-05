import { cp, mkdir } from "node:fs/promises";
import { build } from "esbuild";

await mkdir("dist", { recursive: true });
await cp("public", "dist", { recursive: true });
await build({
  entryPoints: { app: "src/index.js" },
  outdir: "dist",
  loader: { ".js": "jsx" },
  jsx: "automatic",
  bundle: true,
  minify: true,
  target: "es2022",
  alias: { "@": "./src" },
});
