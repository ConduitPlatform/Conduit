import fs from 'node:fs';
import path from 'node:path';

const OPEN_RANGE = /^>=\s*(\d+\.\d+\.\d+)$/;

function unquote(value: string): string {
  const v = value.trim();
  if (v.length >= 2 && (v[0] === "'" || v[0] === '"') && v.at(-1) === v[0]) {
    return v.slice(1, -1);
  }
  return v;
}

function splitSelector(key: string): { name: string; range?: string } {
  const at = key.indexOf('@', 1);
  return at === -1 ? { name: key } : { name: key.slice(0, at), range: key.slice(at + 1) };
}

// Open `>=x.y.z` targets become `^x.y.z` so npm does not jump to a new major.
function normalizeTarget(target: string): string {
  const open = target.match(OPEN_RANGE);
  return open ? `^${open[1]}` : target;
}

function parseVersion(value: string): number[] {
  const m = value.match(/^(\d+)\.(\d+)\.(\d+)/);
  if (!m) {
    throw new Error(`Unsupported version "${value}"`);
  }
  return m.slice(1).map(Number);
}

function compare(a: number[], b: number[]): number {
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}

// Handles the forms used by workspace overrides: x.y.z, ^x.y.z, >=x.y.z.
function satisfiesRange(version: string, range: string): boolean {
  const v = parseVersion(version);
  const r = range.trim();
  if (r.startsWith('>=')) {
    return compare(v, parseVersion(r.slice(2).trim())) >= 0;
  }
  if (r.startsWith('^')) {
    const min = parseVersion(r.slice(1));
    if (compare(v, min) < 0) {
      return false;
    }
    if (min[0] > 0) {
      return v[0] === min[0];
    }
    return v[0] === 0 && (min[1] > 0 ? v[1] === min[1] : v[1] === 0 && v[2] === min[2]);
  }
  return compare(v, parseVersion(r)) === 0;
}

/** Reads the flat `overrides:` map of pnpm-workspace.yaml. */
export function readWorkspaceOverrides(workspaceRoot: string): Record<string, string> {
  const file = path.join(workspaceRoot, 'pnpm-workspace.yaml');
  if (!fs.existsSync(file)) {
    return {};
  }
  const result: Record<string, string> = {};
  let inBlock = false;
  for (const raw of fs.readFileSync(file, 'utf8').split('\n')) {
    const line = raw.replace(/\s+#.*$/, '').trimEnd();
    if (!line.trim()) {
      continue;
    }
    if (/^\S/.test(line)) {
      inBlock = /^overrides:\s*$/.test(line);
      continue;
    }
    if (!inBlock) {
      continue;
    }
    const m = line.match(/^\s+('[^']+'|"[^"]+"|[^\s:]+):\s*(.+)$/);
    if (!m) {
      throw new Error(`Unsupported pnpm-workspace.yaml overrides entry: ${line}`);
    }
    const key = unquote(m[1]);
    // pnpm `parent>child` selectors have no npm equivalent
    if (/[^@\s|]>/.test(key)) {
      throw new Error(`Unsupported pnpm-workspace.yaml overrides selector "${key}"`);
    }
    result[key] = unquote(m[2]);
  }
  return result;
}

/** Pins direct dependencies to their unscoped override target, in place. */
export function applyDirectOverrides(
  dependencies: Record<string, string>,
  overrides: Record<string, string>,
): void {
  for (const [key, target] of Object.entries(overrides)) {
    const { name, range } = splitSelector(key);
    if (range || !(name in dependencies)) {
      continue;
    }
    const declared = dependencies[name].match(/\d+\.\d+\.\d+/)?.[0];
    // An open `>=` override leaves a declared version that already satisfies it untouched
    if (declared && OPEN_RANGE.test(target) && satisfiesRange(declared, target)) {
      continue;
    }
    dependencies[name] = normalizeTarget(target);
  }
}

/** Translates pnpm overrides to npm; direct dependencies use `$name`, which npm requires. */
export function toNpmOverrides(
  overrides: Record<string, string>,
  dependencies: Record<string, string>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of Object.keys(overrides).sort()) {
    const { name, range } = splitSelector(key);
    if (name in dependencies && !range) {
      out[name] = `$${name}`;
    } else {
      out[key] = normalizeTarget(overrides[key]);
    }
  }
  return out;
}

/** Returns the lockfile entries that violate the overrides. */
export function findOverrideViolations(
  lock: { packages?: Record<string, { version?: string }> },
  overrides: Record<string, string>,
): string[] {
  const violations: string[] = [];
  for (const [location, entry] of Object.entries(lock.packages ?? {})) {
    if (!location || !entry.version) {
      continue;
    }
    const name = location.slice(
      location.lastIndexOf('node_modules/') + 'node_modules/'.length,
    );
    for (const [key, target] of Object.entries(overrides)) {
      const selector = splitSelector(key);
      if (selector.name !== name) {
        continue;
      }
      if (selector.range && !satisfiesRange(entry.version, selector.range)) {
        continue;
      }
      if (!satisfiesRange(entry.version, target)) {
        violations.push(
          `${location}@${entry.version} does not satisfy override ${key}: ${target}`,
        );
      }
    }
  }
  return violations;
}
