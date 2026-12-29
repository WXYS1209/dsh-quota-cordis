// Public package metadata only. Never inspect profiles, credentials or app boot payloads.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { basename, dirname, isAbsolute, join } from 'node:path';

const semanticVersion = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const validVersion = value => {
  if (typeof value !== 'string' || value.length > 256) return false;
  const match = semanticVersion.exec(value);
  return Boolean(match && (!match[1] || match[1].split('.').every(part => !/^\d+$/.test(part) || part === '0' || part[0] !== '0')));
};
const numericIdentifier = /^\d+$/;
function parseVersion(value) {
  if (!validVersion(value)) return undefined;
  const match = semanticVersion.exec(value);
  const main = value.split(/[-+]/, 1)[0].split('.').map(part => BigInt(part));
  return { main, prerelease: match[1]?.split('.') ?? [] };
}
function compareIdentifier(left, right) {
  const leftNumeric = numericIdentifier.test(left);
  const rightNumeric = numericIdentifier.test(right);
  if (leftNumeric && rightNumeric) {
    const a = BigInt(left);
    const b = BigInt(right);
    return a === b ? 0 : a < b ? -1 : 1;
  }
  if (leftNumeric !== rightNumeric) return leftNumeric ? -1 : 1;
  return left === right ? 0 : left < right ? -1 : 1;
}
// SemVer precedence for the single DSH compatibility range declared in package.json.
// Build metadata is ignored; prerelease identifiers use SemVer ordering rather
// than Facebook-era string comparison (rc.10 sorts after rc.5).
export function compareDshVersions(left, right) {
  const a = parseVersion(left);
  const b = parseVersion(right);
  if (!a || !b) return undefined;
  for (let index = 0; index < 3; index++) {
    if (a.main[index] !== b.main[index]) return a.main[index] < b.main[index] ? -1 : 1;
  }
  if (a.prerelease.length === 0 || b.prerelease.length === 0) {
    return a.prerelease.length === b.prerelease.length ? 0 : a.prerelease.length ? -1 : 1;
  }
  for (let index = 0; index < Math.max(a.prerelease.length, b.prerelease.length); index++) {
    if (index >= a.prerelease.length) return -1;
    if (index >= b.prerelease.length) return 1;
    const comparison = compareIdentifier(a.prerelease[index], b.prerelease[index]);
    if (comparison !== 0) return comparison;
  }
  return 0;
}
const DSH_MIN_VERSION = '0.2.2-rc.1';
// The declared ceiling stays two-part in the engines string; the comparator
// needs a full semver, so the same ceiling is spelled `0.5.0` below.
const DSH_BELOW_VERSION = '0.5';
const DSH_BELOW_SEMVER = '0.5.0';
export const DSH_COMPATIBILITY_RANGE = `>=${DSH_MIN_VERSION} <${DSH_BELOW_VERSION}`;
export function isSupportedDshVersion(version) {
  const low = compareDshVersions(version, DSH_MIN_VERSION);
  const high = compareDshVersions(version, DSH_BELOW_SEMVER);
  return low !== undefined && low >= 0 && high < 0;
}
const readManifest = filename => JSON.parse(readFileSync(filename, 'utf8'));
const ownPackage = readManifest(fileURLToPath(new URL('../package.json', import.meta.url)));
if (ownPackage.name !== 'dsh-quota-cordis' || !validVersion(ownPackage.version)) throw new Error('invalid-plugin-metadata');
export const PLUGIN_VERSION = ownPackage.version;

// The launcher provides this anchor to the Host before mounting plugins. The
// DSH_INSTALL_DIR variable is a shell overlay and may be absent in the Host.
export function resolveHostDshInstallation(profileContext, fallback = process.env.DSH_INSTALL_DIR) {
  const anchor = profileContext?.installAnchor;
  if (typeof anchor === 'string' && isAbsolute(anchor) && basename(anchor) === 'package.json') return dirname(anchor);
  return typeof fallback === 'string' && isAbsolute(fallback) ? fallback : undefined;
}

// The managed installation path identifies the CLI package, not the outer
// Desktop runtime wrapper. Do not import/execute an SDK just to report a version.
export function resolveDshRuntimeVersion({ installation = process.env.DSH_INSTALL_DIR, read = readManifest } = {}) {
  if (typeof installation !== 'string' || !isAbsolute(installation)) return 'unknown';
  try {
    const manifest = read(join(installation, 'package.json'));
    return manifest?.name === '@deepseek-ai/dsh' && validVersion(manifest.version)
      ? manifest.version : 'unknown';
  } catch { return 'unknown'; }
}
