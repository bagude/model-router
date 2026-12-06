// Guards against a test file that exists but is never run.
//
// `npm run test:unit` and `npm run test:mod` list their files and plugins by hand. A new
// test file that is not added to the list passes CI by not running at all, which is how a
// PR once shipped a 500-line integration test that had never executed.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const SKIP_DIRS = new Set(['node_modules', 'dist', '.git', 'fixtures']);

function walk(dir, out = []) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.isDirectory()) {
      if (!SKIP_DIRS.has(ent.name)) walk(path.join(dir, ent.name), out);
    } else {
      out.push(path.relative(ROOT, path.join(dir, ent.name)).split(path.sep).join('/'));
    }
  }
  return out;
}

const files = ['plugins', 'evals', 'infra'].flatMap((d) => walk(path.join(ROOT, d)));
const pluginDirs = fs
  .readdirSync(path.join(ROOT, 'plugins'), { withFileTypes: true })
  .filter((d) => d.isDirectory())
  .map((d) => `plugins/${d.name}`);

test('every node test file is listed in the test:unit script', () => {
  const listed = pkg.scripts['test:unit'].split(/\s+/);
  const nodeTests = files.filter((f) => /\.(unit|test)\.mjs$/.test(f));
  assert.ok(nodeTests.length > 0, 'expected to find node test files');
  const missing = nodeTests.filter((f) => !listed.includes(f));
  assert.deepEqual(missing, [], `add these to "test:unit" in package.json: ${missing.join(', ')}`);
  const stale = listed.filter((f) => /\.mjs$/.test(f) && !fs.existsSync(path.join(ROOT, f)));
  assert.deepEqual(stale, [], `"test:unit" lists files that do not exist: ${stale.join(', ')}`);
});

test('every plugin with integration tests is run by the test:mod script', () => {
  const withModTests = pluginDirs.filter((p) => files.some((f) => f.startsWith(`${p}/tests/`) && f.endsWith('.test.ts')));
  assert.ok(withModTests.length > 0, 'expected to find plugins with .test.ts files');
  const missing = withModTests.filter((p) => !pkg.scripts['test:mod'].includes(`claude plugin test ${p}`));
  assert.deepEqual(missing, [], `add "claude plugin test <dir>" to "test:mod" for: ${missing.join(', ')}`);
});

test('every plugin is checked by the validate script', () => {
  const withManifest = pluginDirs.filter((p) => fs.existsSync(path.join(ROOT, p, '.claude-plugin', 'plugin.json')));
  const missing = withManifest.filter((p) => !pkg.scripts.validate.includes(`claude plugin validate --strict ${p}`));
  assert.deepEqual(missing, [], `add "claude plugin validate --strict <dir>" to "validate" for: ${missing.join(', ')}`);
});
