# AppWeave engine stack (灵玑•织语)

Source: https://gitee.com/tlaic/appweave.git
Commit: f0f3936c1ffb186c7b264965fff2717c97589ff5 (Mulan PSL-2.0, copyright the AppWeave authors).

`upstream-<commit>.tar.gz` is the sealed upstream tree that the shipped 灵玑•织语 plugin loads in
the KeeCo process. The desktop backend copies `vendor/` as published, so no user machine clones,
builds or resolves dependencies. The same file is excluded from the Web deployment image; the
plugin declares the desktop platform only.

## Contents

The commit above with the three reviewed patches of
`packages/plugins/src/modules/appweave/patches`, reduced to what the engine loads:

- upstream sources without tests, documentation, sample business materials, build tooling and the
  two upstream web consoles;
- the built `contracts` package;
- production dependencies only, in a flat layout, as regular files (no links).

Before sealing, text files are neutralized with the upstream packaging rules
(`appweave-pack/scripts/lib/payload-rules.mjs` at the same commit): customer identifiers, internal
addresses and key prefixes of the upstream development history become neutral examples. A scan
for the same patterns must stay at zero hits or the build fails. This copy has 15 replacements
in 7 files (comments, documentation and a parity script).

Native files in the archive: `oracledb` ships its Thick-mode client for five platforms in one
package, and `fsevents` is the macOS-only optional module that stays inert elsewhere. No optional
binary package of a single platform is included.

## Integrity

`packages/plugins/src/modules/appweave/upstream.lock.json` pins the archive hash inside the sealed
plugin Bundle. At first use the plugin verifies the hash, extracts regular files only, re-checks
the seal and admits the tree by an atomic rename; the seal is verified again file by file whenever
the engine loads. `scripts/public-archive-checksums.json` records the same hash for the public
source check.

## Rebuild

```sh
node vendor/appweave/build.mjs      # Node 24, Git and corepack; needs network access
```

The script prints the new hash. Record it in the lock and the checksum manifest. A rebuild of the
same commit need not be byte-identical. Development hosts that lack the archive fall back to
acquiring the same commit from its public source.
