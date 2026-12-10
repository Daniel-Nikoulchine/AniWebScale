---
name: install-aniwebscale-zen
description: Install AniWebScale into the real Zen Browser profile. Build the production Firefox target, replace the installed copy in the active Zen profile, verify the installed files match the build byte for byte, and leave only a Zen restart to the user. Use for "build for Zen", "install into Zen", "put it in Zen so only a browser restart is needed", and after any change that must reach the user's running Zen.
---

# Install AniWebScale into Zen

Zen loads the installed copy from the active profile's `extensions/` directory.
The running Zen process keeps the old code in memory, so replacing files plus one
full browser restart is the install route. A rebuilt `dist-firefox/` alone changes
nothing the user sees.

All commands run from the repo root. The Gecko ID is `aniwebscale@korrespont.com`
(read it from `dist-firefox/manifest.json`, `browser_specific_settings.gecko.id`).

## Steps

1. **Resolve the active profile.** Read `~/.zen/profiles.ini`. The profile named
   by `Default=` in the `[Install<hash>]` section (with `Locked=1` while Zen runs)
   is the active one. Its `Path=` can be absolute outside `~/.zen`, for example
   under `~/.config/zen/`.
   Done when: exactly one profile path is resolved and its `extensions.json` exists.
   Hash directories under `~/.zen` that no `Install` section names are stale.
   Installing there does nothing.

2. **Build the production Firefox target.** Run `npm run build:firefox`.
   Done when: `dist-firefox/manifest.json` version equals `package.json` version
   and the Gecko ID matches. An `ANIME4K_E2E=1` build overwrites `dist-firefox/`
   with the test bundle, so rebuild plain before installing for the real browser.

3. **Read the existing install shape.** In `<profile>/extensions.json`, find the
   addon with the AniWebScale ID and read its `path` and `rootURI`.
   Done when: the shape is named. A path ending in `extensions/<id>` is a copied
   directory. A path ending in `extensions/<id>.xpi` is a packed XPI. No entry
   means a fresh install, use the XPI shape.

4. **Back up the replaced copy outside `extensions/`.** Zip the current installed
   directory or XPI to a dated file under `/tmp/opencode/`.
   Done when: the backup file exists and `extensions/` gained no extra entries.
   Zen scans `extensions/` at startup, so a backup sitting there becomes a
   duplicate install.

5. **Replace in the same shape.**
   - Directory: `rsync -a --delete dist-firefox/ "<profile>/extensions/<id>/"`
   - XPI: pack every file in `dist-firefox/` with ZIP_DEFLATED (Python `zipfile`
     works when `zip` is absent), then copy the result to
     `<profile>/extensions/<id>.xpi`.
   Done when: exactly one entry for this ID exists in `extensions/`, either the
   directory or the XPI, never both. A directory and an XPI for the same ID make
   the loaded copy ambiguous.

6. **Verify installed equals built.**
   - Directory: `diff -qr dist-firefox "<profile>/extensions/<id>"` prints nothing.
   - XPI: `testzip()` returns no bad file, the manifest inside the XPI reports the
     expected ID and version, and the installed file's SHA256 equals the packed file.
   Done when: the comparison is clean, and a grep for the change that motivated
   this reinstall (a class name, a CSS value, a marker string) hits in the
   installed files.

7. **Hand off the restart.** Tell the user to restart Zen completely. A new tab
   is not a restart, and the running process keeps the old code.
   Done when: the handoff message names the restart as the only remaining step.
   Browser session, tabs, and profile settings survive replacement because they
   live outside `extensions/<id>`.

## Reading the pre-restart state

After a copy is dropped while Zen runs, `extensions.json` can show
`active: false` and `visible: false` with `userDisabled: false`. That is the
normal pre-restart state of a directory or XPI install. The restart activates it.
`userDisabled: true` is different: the user disabled the addon, so surface that
instead of assuming activation.

## Guardrails

- Keep exactly one install shape per profile. Match the shape `extensions.json`
  already reports, or remove the old shape before switching to the other one.
- Keep backups outside `extensions/`.
- Leave restarting Zen to the user. The agent replaces files only.
- A temporary add-on loaded through `about:debugging` vanishes on the next
  restart. It is a debugging route, never this install.
- Settings and granted permissions live in the profile outside the installed
  copy. Replacing code keeps them.
