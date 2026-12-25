#!/usr/bin/env node
/**
 * stamp_version.mjs — write down WHICH COMMIT this build is.
 *
 * Nobody should ever have to remember to bump a version. This script asks git, so the stamp is
 * always the truth about the working tree that produced the bundle:
 *
 *   version      package.json's major.minor + the BUILD NUMBER as the patch, so it changes on
 *                every commit with nothing to remember (1.1.0 -> 1.1.173 -> 1.1.174 ...).
 *                THE RELEASE POLICY (user, Dec 2026, standard semver): "large additions or feature
 *                adds" bump the MINOR — `npm run bump:feature` (tools/bump_version.mjs) — a rewrite
 *                bumps the MAJOR (`npm run bump:major`), and a plain bug fix needs NOTHING because
 *                the patch is the commit count and moves by itself. So a feature commit goes
 *                1.1.<n> -> 1.2.<n>, a fix commit just goes 1.1.<n+1>.
 *   sha          git rev-parse HEAD (full 40 hex — the identity the update check compares)
 *   shaShort     the same, 7 chars (what the UI prints)
 *   builtAt      the commit's own date, ISO 8601 with its offset (git log -1 --format=%cI).
 *                Deliberately the COMMIT time, not "now": it makes the generated files
 *                deterministic, so re-running a build of the same commit rewrites nothing and
 *                can never look like a newer version to a player's update check.
 *   buildNumber  git rev-list --count HEAD — monotonically increasing commit count
 *   dirty        tracked files modified in the working tree (a dev-server build, never CI)
 *
 * It writes two files, both regenerated on every run:
 *
 *   src/version.generated.ts   imported by the app (dev server AND production bundle alike —
 *                              a Vite `define` would not exist for `tsc --noEmit`)
 *   public/version.json        what is PUBLISHED next to the app, so a running copy can ask
 *                              "is there a newer build than me?" (src/version.ts fetches it;
 *                              public/sw.js deliberately never answers for that URL)
 *
 * WHERE IT RUNS (nothing to remember):
 *   - `npm run dev`   → "predev" script
 *   - `npm run build` → "prebuild" script
 *   - and from vite.config.ts, before Vite reads the module graph, so ANY vite invocation
 *     (npx vite, npx vite build, vite preview) is stamped too.
 *   - `npm run stamp:version` by hand, if you ever want to see the current values.
 *
 * In a checkout with no git (a tarball export, a shallow CI clone whose history was truncated)
 * the SHA still comes from GITHUB_SHA and the build number falls back to GITHUB_RUN_NUMBER, so
 * the stamp still changes on every commit and every publish. `fetch-depth: 0` in
 * .github/workflows/pages.yml keeps the real commit count available there.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

/** Run git in the repo root; '' on any failure (no git, no history, not a repo). */
function git(args) {
  try {
    return execFileSync('git', args, {
      cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return '';
  }
}

/** The stamp for the working tree right now. Pure: reads git + package.json, writes nothing. */
export function readVersionInfo() {
  let version = '0.0.0';
  try {
    const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
    if (pkg && typeof pkg.version === 'string' && pkg.version) version = pkg.version;
  } catch { /* keep the placeholder — a stamp with no release number still identifies the commit */ }

  // ---- the commit identity ---------------------------------------------------------------
  // GITHUB_SHA is the fallback for a checkout whose .git is missing (an export) — it is the
  // same commit the remote built, so the stamp still changes per commit.
  const sha = git(['rev-parse', 'HEAD']) || process.env.GITHUB_SHA || '';
  const shaShort = sha ? sha.slice(0, 7) : '';

  // ---- the build number ------------------------------------------------------------------
  // `rev-list --count HEAD` is the real, monotonic commit count — but only in a full clone.
  // actions/checkout defaults to a depth-1 clone, where the count is a meaningless 1, so:
  //   full clone      → the commit count
  //   shallow clone   → GITHUB_RUN_NUMBER (monotonic per publish, still changes every build)
  //   no repo at all  → GITHUB_RUN_NUMBER, else 0
  const shallow = git(['rev-parse', '--is-shallow-repository']) === 'true';
  const count = Number.parseInt(git(['rev-list', '--count', 'HEAD']) || '', 10);
  const run = Number.parseInt(process.env.GITHUB_RUN_NUMBER || '', 10);
  let buildNumber = Number.isFinite(count) ? count : 0;
  if (Number.isFinite(run) && (shallow || !Number.isFinite(count))) buildNumber = run;

  // ---- the version NUMBER ----------------------------------------------------------------
  // The user: "Why did the version number not change for every push?" — because package.json's
  // "1.0.0" is the human RELEASE and nothing bumped it. So the PATCH IS THE BUILD NUMBER: the
  // release number (major.minor) still comes from package.json, but the patch tracks
  // `git rev-list --count HEAD`, which means the number changes on EVERY COMMIT with nothing for
  // anyone to remember (1.0.0 -> 1.0.165 -> 1.0.166 ...). A hand-edited package.json still only
  // moves major/minor; the patch can never go backwards or repeat, because the commit count
  // cannot.
  const rel = /^(\d+)\.(\d+)(?:\.(\d+))?/.exec(version);
  if (rel && buildNumber > 0) version = `${rel[1]}.${rel[2]}.${buildNumber}`;

  // ---- when this commit was made ---------------------------------------------------------
  // The commit's own wall clock (git log's default local view), ISO 8601 with the offset. No
  // git → the moment of the build, which is the best remaining answer.
  const builtAt = git(['log', '-1', '--format=%cI']) || new Date().toISOString();

  // ---- is the working tree ahead of the commit? ------------------------------------------
  // Tracked files only: an untracked scratch file does not make a build unreproducible, but a
  // modified source file does. Shown in the settings sheet, never in the one-line menu stamp.
  const dirty = git(['status', '--porcelain', '--untracked-files=no']) !== '';

  return { version, sha: sha || 'dev', shaShort: shaShort || 'dev', builtAt, buildNumber, dirty };
}

/** Only write when the bytes change: an unchanged stamp must not trigger a Vite reload. */
function writeIfChanged(file, text) {
  let prev = null;
  try { prev = readFileSync(file, 'utf8'); } catch { /* new file */ }
  if (prev === text) return false;
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text, 'utf8');
  return true;
}

const TS_FILE = join(ROOT, 'src', 'version.generated.ts');
const JSON_FILE = join(ROOT, 'public', 'version.json');

/** Regenerate both stamp files. Returns what it wrote (idempotent). */
export function stampVersion({ quiet = false } = {}) {
  const info = readVersionInfo();

  const ts = `// GENERATED by tools/stamp_version.mjs — do not edit, and do not commit: it is rewritten from
// git on every \`npm run dev\` / \`npm run build\` (and by vite.config.ts before Vite reads the
// module graph). The stamp is the commit this bundle was built from; see src/version.ts.
export const VERSION_INFO = {
  version: ${JSON.stringify(info.version)},
  sha: ${JSON.stringify(info.sha)},
  shaShort: ${JSON.stringify(info.shaShort)},
  builtAt: ${JSON.stringify(info.builtAt)},
  buildNumber: ${info.buildNumber},
  dirty: ${info.dirty},
} as const;
`;

  // version.json is the PUBLISHED identity: what the running copy compares itself against.
  // Same fields minus `dirty` (a published build is always built from a clean checkout), and
  // stable for a given commit so a rebuild can never show a player a phantom update.
  const json = JSON.stringify({
    version: info.version,
    sha: info.sha,
    shaShort: info.shaShort,
    builtAt: info.builtAt,
    buildNumber: info.buildNumber,
  }, null, 2) + '\n';

  const a = writeIfChanged(TS_FILE, ts);
  const b = writeIfChanged(JSON_FILE, json);
  if (!quiet) {
    console.log(`[version] v${info.version} · ${info.shaShort} · #${info.buildNumber} · ${info.builtAt}` +
      `${info.dirty ? ' (working tree modified)' : ''}${a || b ? '' : ' — unchanged'}`);
  }
  return info;
}

// CLI
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  // A missing stamp must never break a build: the previous file (or a 'dev' stamp) still works.
  try { stampVersion(); } catch (e) { console.warn('[version] stamp failed', e && e.message); }
}
