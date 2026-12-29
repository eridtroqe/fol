// Copies the on-device speech/translation runtime (Transformers.js + ONNX
// Runtime WebAssembly files) from node_modules into extension/vendor/.
// Runs automatically after `npm install`. extension/vendor/ is git-ignored.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const out = path.join(root, "extension", "vendor");
const tf = path.join(root, "node_modules", "@huggingface", "transformers", "dist");
const ort = path.join(root, "node_modules", "onnxruntime-web", "dist");

fs.mkdirSync(out, { recursive: true });
const copy = (from, name) => fs.copyFileSync(path.join(from, name), path.join(out, name));
copy(tf, "transformers.min.js");
for (const variant of ["", ".asyncify", ".jsep"]) {
  for (const ext of [".mjs", ".wasm"]) copy(ort, `ort-wasm-simd-threaded${variant}${ext}`);
}

// Transformers.js would fetch the ONNX runtime from a CDN when no path is set.
// fol always sets one (audio/offscreen.js), so that address is never used, but
// the Chrome Web Store turns down extensions that contain a link to code hosted
// elsewhere. Take it out, and stop if a new version words it differently.
const bundle = path.join(out, "transformers.min.js");
const code = fs.readFileSync(bundle, "utf8");
const local = code.replace(/`https:\/\/cdn\.jsdelivr\.net\/npm\/onnxruntime-web@\$\{[^}]*\}\/dist\/`/g, "`./`");
if (local === code || local.includes("cdn.jsdelivr.net")) {
  throw new Error("fol: couldn't remove the CDN address from transformers.min.js; check scripts/vendor.mjs");
}
fs.writeFileSync(bundle, local);
console.log("fol: copied on-device model runtime to extension/vendor/");
