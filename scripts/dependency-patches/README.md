# Reproducible npm dependencies

A fresh `npm ci` installs the two reviewed package directories from `vendor/` as regular files, including when lifecycle scripts are disabled. Their versions are pinned in the lockfile. Run `python3 scripts/dependency-patches/rebuild.py --check` to download the pinned npm releases, verify their SHA-512 integrity, apply the reviewed changes, and compare every installed source file and license with the checkout. Omit `--check` to regenerate the directories.

- Zod 3.25.76 supplies the legacy API used by A2UI, the session chart contract and FlowGram. Only the v3 entry points are packaged. The ESM and CommonJS patch rejects oversized constrained arrays, fixed tuples and sets before visiting their children. Large unbounded arrays stop after the first invalid element or async batch, limiting diagnostics while preserving transformed values for valid input. Modern consumers use the registry release of Zod 4. [Upstream advisory](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5)
- The distributed JavaScript of `@svgr/plugin-svgo@8.1.0` does not import deepmerge. Its local manifest omits that unused dependency. The SVG optimizer and its license come from the upstream tarball. [Deepmerge advisory](https://github.com/advisories/GHSA-gcqx-w48m-w2h4)

The regression cases in `tests/dependency-security.test.ts` load both Zod module formats from each consumer and exercise the math renderer. Review the upstream code and these cases when updating either dependency.

To update a registry package in the lockfile, for example Zod, run `python3 scripts/dependency-patches/update-lock.py zod` with Node 24 and npm 11 on your path. npm 11 can resolve a relative file override against its consumer during `npm update` and fail with `ENOENT`. The helper gives npm absolute paths in a temporary workspace, checks the package versions, and writes repository-relative paths back to the lockfile. Review the lockfile diff and run `npm ci` after the update.
