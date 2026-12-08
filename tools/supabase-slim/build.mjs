// Builds vendor/supabase.slim.min.js: supabase-js (auth + database) without Realtime, Storage and Functions, which the
// site doesn't use (35 KB gzipped instead of 57 KB). Rebuild after changing the version:
//   cd tools/supabase-slim && npm i --no-save @supabase/supabase-js@2.119.2 esbuild@0.25.12 && node build.mjs
// If this file fails to load, app.js falls back to the full build from the jsdelivr CDN.
import * as esb from "esbuild"; import path from "node:path"; import { fileURLToPath } from "node:url";
const here = path.dirname(fileURLToPath(import.meta.url));
await esb.build({
  entryPoints: [path.join(here, "entry.mjs")], bundle: true, minify: true, format: "iife", globalName: "supabase", target: "es2020",
  outfile: path.join(here, "..", "..", "vendor", "supabase.slim.min.js"), legalComments: "none",
  banner: { js: "/* @supabase/supabase-js 2.119.2 (MIT), slim build: auth + postgrest only. See tools/supabase-slim. */" },
  plugins: [{ name: "stub", setup(b) { b.onResolve({ filter: /^@supabase\/(realtime-js|storage-js|functions-js)$/ }, () => ({ path: path.join(here, "stubs.mjs") })); } }],
});
