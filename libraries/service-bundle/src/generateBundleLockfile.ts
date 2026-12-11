import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { findWorkspaceRoot } from './paths.js';
import { findOverrideViolations, readWorkspaceOverrides } from './overrides.js';

export interface GenerateBundleLockfileOptions {
  serviceRoot?: string;
}

export function generateBundleLockfile(
  options: GenerateBundleLockfileOptions = {},
): string {
  const serviceRoot = path.resolve(options.serviceRoot ?? process.cwd());
  const manifestPath = path.join(serviceRoot, 'package.bundle.json');
  const lockPath = path.join(serviceRoot, 'package.bundle-lock.json');

  if (!fs.existsSync(manifestPath)) {
    throw new Error(
      `Missing ${manifestPath}. Run generate-manifest before generate-lockfile.`,
    );
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'conduit-bundle-lock-'));
  try {
    fs.copyFileSync(manifestPath, path.join(tmpDir, 'package.json'));
    // Seed with the existing lockfile to keep resolution stable
    if (fs.existsSync(lockPath)) {
      fs.copyFileSync(lockPath, path.join(tmpDir, 'package-lock.json'));
    }
    execFileSync('npm', ['install', '--package-lock-only', '--ignore-scripts'], {
      cwd: tmpDir,
      stdio: 'pipe',
      encoding: 'utf8',
    });
    const generated = path.join(tmpDir, 'package-lock.json');
    const violations = findOverrideViolations(
      JSON.parse(fs.readFileSync(generated, 'utf8')),
      readWorkspaceOverrides(findWorkspaceRoot(serviceRoot)),
    );
    if (violations.length > 0) {
      throw new Error(`Lockfile violates workspace overrides:\n${violations.join('\n')}`);
    }
    fs.copyFileSync(generated, lockPath);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  return lockPath;
}
