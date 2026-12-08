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
console.log("fol: copied on-device model runtime to extension/vendor/");
