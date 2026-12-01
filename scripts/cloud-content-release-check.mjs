import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {pathToFileURL} from 'node:url';

export const PROJECT = 'prj_NDXJxUIEmhZtBwa7oAfVrA0g5UeU';
export const MANIFEST = 'config/releases/cloud-content-20261127.json';
export const NORMAL_CONFIG = 'config/releases/cloud-normal-vercel-20261127.json';
export const CHECK = 'scripts/cloud-content-release-check.mjs';
export const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const DIGEST = /^[a-f0-9]{64}$/;

function safePath(root, name) {
  assert(typeof name === 'string' && name.length > 0 && !name.includes('\\'));
  assert(!path.posix.isAbsolute(name) && !name.split('/').some(p => p === '..' || p === '.' || !p));
  const resolved = path.resolve(root, name);
  const relative = path.relative(root, resolved);
  assert(relative && !relative.startsWith('..') && !path.isAbsolute(relative));
  return resolved;
}

export function validateContentRelease(root, env = process.env, now = Date.now()) {
  root = fs.realpathSync(root);
  assert.equal(env.VERCEL_ENV, 'production', 'Content release must be staged as production');
  assert.equal(env.VERCEL_PROJECT_ID, PROJECT, 'Unexpected project');
  assert(DIGEST.test(env.QCS_CONTENT_MANIFEST_SHA256 || ''), 'Missing external manifest pin');
  const raw = fs.readFileSync(path.join(root, MANIFEST));
  assert.equal(hash(raw), env.QCS_CONTENT_MANIFEST_SHA256, 'Manifest differs from the staged pin');
  const manifest = JSON.parse(raw);
  assert.equal(manifest.mode, 'cloud-content-only');
  assert.equal(manifest.projectId, PROJECT);
  assert.equal(manifest.baselineCommit, 'a034dbe593c15237121cbbbdd6392cde2aefc1e6');
  assert.equal(manifest.contentCommit, '7206517800d28ad01362d92e4f17ce23f29a1bf0');
  assert.equal(manifest.baselineDeployment, 'dpl_Gg891J6vfAFSys2zz22brEJG9J3F');
  assert(Number.isFinite(Date.parse(manifest.expiresAt)) && Date.parse(manifest.expiresAt) > now, 'Release pin expired');
  assert(Array.isArray(manifest.files) && manifest.files.length > 0);
  const admitted = new Set();
  for (const entry of manifest.files) {
    assert(DIGEST.test(entry.sha256));
    assert(!admitted.has(entry.path), 'Duplicate manifest file');
    assert.notEqual(entry.path, MANIFEST);
    admitted.add(entry.path);
    const file = safePath(root, entry.path);
    const stat = fs.lstatSync(file);
    assert(stat.isFile() && !stat.isSymbolicLink(), 'Only regular source files are admitted');
    assert.equal(fs.realpathSync(file), file, 'Source path contains a link');
    // Vercel rewrites this generated transport file before the build. Its complete
    // settings are checked below against the byte-pinned normal configuration.
    // Every application, security, dependency and schema file still uses raw hashes.
    if (entry.path !== 'vercel.json') {
      assert.equal(hash(fs.readFileSync(file)), entry.sha256, 'Source changed: ' + entry.path);
    }
  }
  for (const required of ['package.json', 'package-lock.json', 'vercel.json', NORMAL_CONFIG, CHECK]) {
    assert(admitted.has(required), 'Missing protected control: ' + required);
  }
  // Reject added application, migration, or build code outside the admitted inventory.
  for (const directory of ['src', 'scripts', 'prisma', 'config']) {
    const start = path.join(root, directory);
    if (!fs.existsSync(start)) continue;
    const walk = dir => {
      for (const item of fs.readdirSync(dir, {withFileTypes: true})) {
        const full = path.join(dir, item.name);
        assert(!item.isSymbolicLink(), 'Unexpected source symlink');
        if (item.isDirectory()) walk(full);
        else {
          const relative = path.relative(root, full).split(path.sep).join('/');
          assert(relative === MANIFEST || admitted.has(relative), 'Unadmitted source: ' + relative);
        }
      }
    };
    walk(start);
  }
  const normal = JSON.parse(fs.readFileSync(path.join(root, NORMAL_CONFIG)));
  assert.equal(normal.buildCommand, 'node scripts/verifygrid-production-preflight.mjs && npm run build');
  const deployed = JSON.parse(fs.readFileSync(path.join(root, 'vercel.json')));
  assert.deepEqual(deployed, {...normal, name: 'network-qcs', installCommand: 'npm ci', buildCommand: 'node ' + CHECK + ' && npm run build', version: 2});
  return {contentOnlyAdmission: 'passed', protectedFiles: admitted.size, contentCommit: manifest.contentCommit, databaseConnection: false, databaseMigrations: false};
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try { console.log(JSON.stringify(validateContentRelease(process.cwd()))); }
  catch (error) { console.error('Content-only release rejected:', error.message); process.exitCode = 1; }
}
