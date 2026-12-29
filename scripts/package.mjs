// Makes the file to upload to the Chrome Web Store: dist/fol-<version>.zip,
// the extension/ folder without its tests and developer notes.
// Run: npm run package (needs the `zip` command, which macOS and Linux have).
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ext = path.join(root, "extension");
const { version } = JSON.parse(fs.readFileSync(path.join(ext, "manifest.json"), "utf8"));

// Copies the model runtime afresh, so the zip never holds an old one.
execFileSync(process.execPath, [path.join(root, "scripts", "vendor.mjs")], { stdio: "inherit" });

const out = path.join(root, "dist", `fol-${version}.zip`);
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.rmSync(out, { force: true });
execFileSync("zip", ["-q", "-r", "-X", out, ".", "-x", "*/test/*", "captions/README.md", "*.DS_Store"], { cwd: ext });
console.log(`fol: ${path.relative(root, out)} (${Math.round(fs.statSync(out).size / 1e6)} MB)`);
