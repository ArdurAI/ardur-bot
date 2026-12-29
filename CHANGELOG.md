# Changelog

## Unreleased

Changes since `v0.1.0-alpha.2` that a person installing or upgrading will notice. This list
covers the work of late December 2026 and is not yet complete for the whole period; pull
request numbers are in brackets.

### Upgrade note

- An install that still uses the secrets printed in `.env.example` or the self-host guide no
  longer starts, and the Compose file now requires `BETTER_AUTH_SECRET` and `ENCRYPTION_KEY`.
  Replace them with your own values, then reconnect model providers and integrations, because
  stored credentials were encrypted with the old key (#371).

### Fixed

- Desktop app: the packaged app includes the provider sign-in flows and Amazon Bedrock (#362,
  #368).
- A bot's computer starts on macOS shared folders, and when its home holds read-only files or
  folders the bot's user can still read (#363, #367).
- Learning settings save, including for models that have no thinking setting (#364, #365).
- Settings, Usage shows numbers when opened from the settings list, and says when they could
  not be loaded (#366, #386). The phone shows the right run count (#369).
- A request for someone else's record answers "not found" rather than a server error (#330).
- After you press Done or Skip on a bot's screen request, the bot no longer asks again before
  it has seen your answer (#356).
- Board: an action's error stays until your next action; comment times use your local format;
  the Epics view says when there are none; Send lists only bots that can take board work, on
  web and phone (#378, #379, #383).
- Goals: linking a finished goal to a board item says why it is refused (#391).
- The composer says when a file type is not supported (#377).
- Command line: `ardur --version`, `--help` after any command, and both ids in `runs show` and
  `tasks show` (#376, #380).

### Added

- Licence files travel with every package: `LICENSE` and `NOTICE` in the desktop app, the
  updater image and the computer image; a licence report for the web app; and third-party
  notices for the packages inside the desktop service bundles. The desktop build stops on a
  bundled package without a licence text or with a licence that is not on the accepted list
  (#374, #375, #387, #388).
- Screen readers: names for seven form fields, and each Board column's new-item field is
  described by its column (#373, #390).

### Changed

- The web app starts in English instead of following the browser's language, because the other
  eight languages are only partly translated. Pick one in Settings, General; a language you
  already picked is kept.
- The mobile app no longer names another project's Expo account; a preview or production build
  needs your own (#372).
- The old marketing website folder is removed; the site under `site/` is the website (#382).
- Sample names in the product and in tests are neutral (#370, #381).
- The README and the self-host guide match what exists: Podman and Kubernetes computers are
  available, and the Compose guide has no separate image build step (#385, #392).

### Security

- Dependency updates for published advisories (#319, #361).

### Earlier

- Forked from Rakazo commit `59d4f0c2` (2026-09-23) under Apache-2.0. See `NOTICE`.
- Project-wide rename to Ardur (`scripts/rename-from-upstream.py`).
- Trimmed CI to advisory lint, typecheck, build and unit tests.
- Added `NOTICE`, issue templates, and the ADR log under `docs/decisions/`.
- Retired `scripts/rename-from-upstream.py` (kept in the Git history). A unit test now fails if
  the upstream name appears outside `LICENSE`, `NOTICE` and the fork entry above.
