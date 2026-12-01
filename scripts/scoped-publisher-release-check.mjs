import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';

const root = realpathSync(process.cwd());
const oldManifest = 'config/releases/network-tools-complex-20261130.json';
const newManifest = 'config/releases/scoped-publication-20261202.json';
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

function file(path) {
  assert(path.split('/').every(segment => segment.length > 0 && segment !== '.' && segment !== '..') && !path.includes('\\'));
  const target = resolve(root, path);
  const rel = relative(root, target);
  assert(rel && !isAbsolute(rel) && !rel.startsWith('..') && lstatSync(target).isFile() && realpathSync(target) === target);
  return readFileSync(target);
}

assert.equal(process.env.VERCEL_ENV, 'production');
assert.equal(process.env.VERCEL_PROJECT_ID, 'prj_NDXJxUIEmhZtBwa7oAfVrA0g5UeU');
const baseline = file(oldManifest);
const reviewed = file(newManifest);
assert.equal(digest(baseline), process.env.QCS_TOOLS_RELEASE_MANIFEST_SHA256, 'Previously admitted tools release manifest changed');
assert.equal(digest(reviewed), process.env.QCS_SCOPED_RELEASE_MANIFEST_SHA256, 'Scoped publisher manifest changed');
const { config, files, adds } = JSON.parse(reviewed);
const expected = new Map(Object.entries(files));
const prior = new Map(JSON.parse(baseline).files.map(row => [row.path, row.sha256]));
for (const [path, hash] of prior) {
  const expectedHash = expected.get(path) ?? hash;
  assert.equal(digest(file(path)), expectedHash, path);
  expected.delete(path);
}
assert.deepEqual([...expected.keys()].sort(), adds);
for (const [path, hash] of expected) assert.equal(digest(file(path)), hash, path);
const deploymentConfig = JSON.parse(file('vercel.json'));
// Vercel's packaging step can serialize the JSON again and attach the two
// deployment-specific variables. Verify their exact authorized values and
// compare every other setting structurally.
if (deploymentConfig.env?.QCS_SCOPED_PUBLICATION_ENABLED === '1') {
  delete deploymentConfig.env.QCS_SCOPED_PUBLICATION_ENABLED;
  if (!Object.keys(deploymentConfig.env).length) delete deploymentConfig.env;
}
if (deploymentConfig.build?.env?.QCS_TOOLS_RELEASE_MANIFEST_SHA256 === digest(baseline)) {
  delete deploymentConfig.build.env.QCS_TOOLS_RELEASE_MANIFEST_SHA256;
  if (!Object.keys(deploymentConfig.build.env).length) delete deploymentConfig.build.env;
  if (!Object.keys(deploymentConfig.build).length) delete deploymentConfig.build;
}
assert.deepEqual(deploymentConfig, config);

const permitted = new Set([...prior.keys(), ...Object.keys(files), oldManifest, newManifest]);
function walk(folder) {
  for (const item of readdirSync(folder, { withFileTypes: true })) {
    const path = resolve(folder, item.name);
    if (item.isDirectory()) walk(path);
    else assert(item.isFile() && permitted.has(relative(root, path).split(sep).join('/')), `Unreviewed release input ${item.name}`);
  }
}
for (const folder of ['src', 'scripts', 'prisma', 'config']) walk(resolve(root, folder));
console.log(JSON.stringify({ scopedPublisherBuildAdmission: 'passed', previouslyAdmitted: prior.size, publisherPaths: Object.keys(files).length }));
