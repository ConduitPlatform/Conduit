#!/usr/bin/env node
// Most packages name their test files one by one in the package.json "test" script and
// in tsconfig.test.json, so a new test file that nobody adds there never runs. Fails when
// a tracked test file is missing from either. Jest packages discover their tests themselves.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join, matchesGlob } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const testFiles = execFileSync('git', ['ls-files', 'modules', 'packages', 'libraries'], {
  cwd: root,
  encoding: 'utf8',
})
  .split('\n')
  .filter(file => /\.(test|spec)\.[cm]?[jt]sx?$/.test(file));

function isCompiled(pkg, source) {
  const config = readFileSync(join(root, pkg, 'tsconfig.test.json'), 'utf8');
  return JSON.parse(config).include.some(pattern => matchesGlob(source, pattern));
}

const scripts = new Map();
const missing = [];
for (const file of testFiles) {
  const pkg = file.split('/').slice(0, 2).join('/');
  if (!scripts.has(pkg)) {
    const { scripts: s } = JSON.parse(
      readFileSync(join(root, pkg, 'package.json'), 'utf8'),
    );
    scripts.set(pkg, s?.test ?? '');
  }
  const words = scripts.get(pkg).split(/\s+/);
  if (words.includes('jest')) continue;

  // Tests run either from source or compiled from src/ to dist-test/.
  const source = file.slice(pkg.length + 1);
  const compiled = source.replace(/^src\//, 'dist-test/').replace(/\.ts$/, '.js');
  const patterns = words.filter(word => /\.(test|spec)\./.test(word));
  const runsFrom = path => patterns.some(pattern => matchesGlob(path, pattern));
  const listed = runsFrom(source) || (runsFrom(compiled) && isCompiled(pkg, source));
  if (!listed) missing.push(file);
}

if (missing.length > 0) {
  console.error('Test files that no "test" script runs:');
  for (const file of missing) console.error(`  ${file}`);
  console.error(
    'Add them to the "test" script in package.json and to tsconfig.test.json.',
  );
  process.exit(1);
}
console.log(`OK: all ${testFiles.length} test files are run by their package.`);
