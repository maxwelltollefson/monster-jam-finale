#!/usr/bin/env node
/**
 * bump_version.mjs — the RELEASE number, by hand, the way the user asked for it.
 *
 * THE POLICY (user, Dec 2026): "If I do large additions or feature adds I want to up the first dot.
 * If it's just a bug fix it can be the second dot." Confirmed as standard semver:
 *
 *     v1.1.42   ←  major . minor . build
 *        │  │  └── BUILD: the commit count, written by tools/stamp_version.mjs — never touched here.
 *        │  └───── MINOR: a feature / large addition — `npm run bump:feature`
 *        └──────── MAJOR: a rewrite / a breaking change — `npm run bump:major`
 *
 * So a normal bug-fix commit needs NOTHING from anyone: the patch is `git rev-list --count HEAD`,
 * so it moves by itself on every commit (1.1.41 -> 1.1.42). This script only exists for the one
 * case git cannot know about — a commit that is a FEATURE — and it just edits package.json's
 * major.minor. The next build then stamps 1.2.<build>.
 *
 * Usage:
 *     node tools/bump_version.mjs feature    # 1.1.42 -> 1.2.0   (the "first dot")
 *     node tools/bump_version.mjs major      # 1.1.42 -> 2.0.0   (a rewrite)
 *     node tools/bump_version.mjs show       # print the current numbers, change nothing
 *     node tools/bump_version.mjs fix        # no-op, with a note (the build number does it)
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const PKG = join(ROOT, 'package.json');

function readPkg() {
  return JSON.parse(readFileSync(PKG, 'utf8'));
}

/** major.minor of package.json, ignoring any patch it happens to carry. */
export function releaseOf() {
  const v = String(readPkg().version || '1.0.0');
  const m = /^(\d+)\.(\d+)/.exec(v);
  return m ? { major: Number(m[1]), minor: Number(m[2]) } : { major: 1, minor: 0 };
}

/** Bump the release number in package.json. Returns the new "major.minor.0". */
export function bump(kind) {
  const pkg = readPkg();
  const { major, minor } = releaseOf();
  let next;
  if (kind === 'major') next = { major: major + 1, minor: 0 };
  else if (kind === 'feature' || kind === 'minor') next = { major, minor: minor + 1 };
  else throw new Error(`bump: unknown kind ${JSON.stringify(kind)} (feature | major)`);
  pkg.version = `${next.major}.${next.minor}.0`;
  writeFileSync(PKG, JSON.stringify(pkg, null, 2) + '\n', 'utf8');
  return pkg.version;
}

const CLI_ALIASES = {
  feature: 'feature', minor: 'feature', f: 'feature',
  major: 'major', M: 'major',
};

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const arg = (process.argv[2] || 'show').trim();
  const { major, minor } = releaseOf();
  try {
    if (arg === 'show') {
      console.log(`release ${major}.${minor} — the build number is the patch and moves on every commit ` +
        `(stamped v${major}.${minor}.<build>)`);
    } else if (arg === 'fix' || arg === 'fixes' || arg === 'bug') {
      console.log('a bug fix needs no bump: the patch IS the commit count, so it moves by itself ' +
        `(v${major}.${minor}.<build>). Nothing changed.`);
    } else if (CLI_ALIASES[arg]) {
      const before = `${major}.${minor}`;
      const v = bump(CLI_ALIASES[arg]);
      console.log(`release ${before} -> ${v}  (the next build stamps v${v.replace(/\.0$/, '')}.<build>)`);
    } else {
      console.error(`bump: unknown argument ${JSON.stringify(arg)} (feature | major | fix | show)`);
      process.exitCode = 2;
    }
  } catch (e) {
    console.error('bump failed:', e && e.message);
    process.exitCode = 1;
  }
}
