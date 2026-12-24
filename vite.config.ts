import { defineConfig } from 'vite';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

/**
 * STAMP THE BUILD BEFORE VITE READS A SINGLE MODULE.
 *
 * tools/stamp_version.mjs writes src/version.generated.ts + public/version.json from git (commit
 * sha, short sha, commit date, `git rev-list --count HEAD`). Doing it here — rather than trusting
 * a hand-typed number, or only the npm pre-scripts — means `npm run dev`, `npm run build`,
 * `npx vite build` and CI all carry the commit they were actually built from. Nothing to remember.
 *
 * It prints one line (`[version] v1.0.0 · a829623 · #164 · …`) and writes nothing when the stamp
 * is already current, so a dev-server restart never churns the files (an unchanged
 * src/version.generated.ts must not trigger a reload).
 *
 * A missing git (an export, a shallow clone) is not fatal: the script falls back to GITHUB_SHA /
 * GITHUB_RUN_NUMBER, and if even that fails the previous stamp stands.
 */
try {
  execFileSync(process.execPath, [fileURLToPath(new URL('./tools/stamp_version.mjs', import.meta.url))], {
    stdio: 'inherit',
  });
} catch (err) {
  console.warn('[version] stamp failed — keeping the last generated stamp:', err);
}

// base './' so the built bundle works from a GitHub Pages subpath.
export default defineConfig({
  base: './',
  server: { host: '0.0.0.0', port: 8777, strictPort: false },
  preview: { host: '0.0.0.0', port: 8778 },
  build: { target: 'es2022', chunkSizeWarningLimit: 8000, assetsInlineLimit: 0 },
  esbuild: { target: 'es2022' },
});
