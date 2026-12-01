import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { isAbsolute, posix, relative, resolve, sep } from "node:path";

const root = realpathSync(process.cwd());
const project = "prj_NDXJxUIEmhZtBwa7oAfVrA0g5UeU";
const manifestPath = "config/releases/network-tools-complex-20261130.json";
const normalConfig = "config/releases/cloud-normal-vercel-20261127.json";
const checkPath = "scripts/tools-release-check.mjs";
const baselinePath = "config/releases/cloud-content-20261127.json";
const digest = (value) => createHash("sha256").update(value).digest("hex");
const overlay = new Set([
  "src/app/api/network-tools/route.ts", "src/lib/capture-filters.ts", "src/lib/dns-mail-diagnostics.ts",
  "src/lib/password-search-space.ts", "src/lib/vendor-task-scripts.ts", "src/lib/web-security-results.ts",
  "src/lib/web-tool-http.ts"
]);

function file(name) {
  assert.ok(typeof name === "string" && !name.includes("\\") && !posix.isAbsolute(name));
  assert.ok(name.split("/").every(part => part && part !== ".." && part !== "."));
  const path = resolve(root, name);
  const local = relative(root, path);
  assert.ok(local && !local.startsWith("..") && !isAbsolute(local));
  assert.ok(lstatSync(path).isFile() && realpathSync(path) === path, "Release inputs must be regular files");
  return readFileSync(path);
}

assert.equal(process.env.VERCEL_ENV, "production");
assert.equal(process.env.VERCEL_PROJECT_ID, project);
const raw = file(manifestPath);
assert.match(process.env.QCS_TOOLS_RELEASE_MANIFEST_SHA256 ?? "", /^[a-f0-9]{64}$/);
assert.equal(digest(raw), process.env.QCS_TOOLS_RELEASE_MANIFEST_SHA256);
const manifest = JSON.parse(raw);
assert.equal(manifest.project, project);
assert.equal(manifest.liveBaseline, "dpl_2Zjq16PXTEMHXGn5RGjmNX7LuzZ7");
const pinnedBaseline = file(baselinePath);
assert.equal(digest(pinnedBaseline), manifest.baselineManifestHash);
const baseline = JSON.parse(pinnedBaseline);
assert.equal(baseline.contentCommit, "7206517800d28ad01362d92e4f17ce23f29a1bf0");
const original = new Map(baseline.files.map(entry => [entry.path, entry.sha256]));
const expected = new Set([...original.keys(), ...overlay, baselinePath, checkPath]);
expected.delete("vercel.json");
const admitted = new Map(manifest.files.map(entry => [entry.path, entry.sha256]));
assert.equal(admitted.size, manifest.files.length);
assert.deepEqual([...admitted.keys()].sort(), [...expected].sort());
for (const [name, sha256] of admitted) {
  if (original.has(name) && !overlay.has(name)) assert.equal(sha256, original.get(name), `Baseline differs: ${name}`);
  assert.equal(digest(file(name)), sha256, `Release input differs: ${name}`);
}
for (const folder of ["src", "scripts", "prisma", "config"]) {
  const walk = dir => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = resolve(dir, entry.name);
      assert.ok(!entry.isSymbolicLink());
      if (entry.isDirectory()) walk(path);
      else {
        const name = relative(root, path).split(sep).join("/");
        assert.ok(name === manifestPath || admitted.has(name), `Unreviewed release input: ${name}`);
      }
    }
  };
  walk(resolve(root, folder));
}
const normal = JSON.parse(file(normalConfig));
const config = JSON.parse(file("vercel.json"));
assert.deepEqual(config, {
  ...normal, name: "network-qcs", installCommand: "npm ci",
  buildCommand: "node scripts/tools-release-check.mjs && npm run build", version: 2
});
const commands = JSON.parse(file("package.json")).scripts;
assert.equal(commands.postinstall, "prisma generate");
assert.equal(commands.prebuild, "prisma generate");
assert.equal(commands.build, "next build");
console.log(JSON.stringify({ toolsReleaseAdmission: "passed", liveBaseline: manifest.liveBaseline, approvedToolFiles: overlay.size, protectedFiles: admitted.size, databaseMigration: false }));
