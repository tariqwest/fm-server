# Releasing fm-server

Release process for fm-server, including Homebrew tap publication.

## Version Numbering

Semantic versioning: `MAJOR.MINOR.PATCH`

- **MAJOR**: Breaking changes to the API interface
- **MINOR**: New features
- **PATCH**: Bug fixes and minor improvements

## Quick Start

```bash
gh auth login                 # one-time setup
pnpm run release              # auto-detect bump + build + publish (GH + Homebrew)
pnpm run release patch        # explicit patch bump + publish
pnpm run release -- --dry-run # dry-run (no bump, no publish)
```

## How It Works

A single script (`scripts/release.js`) handles the entire release:

1. Bumps the version in `package.json` (skipped during `--dry-run`)
2. Builds the project (`pnpm run build`)
3. Bundles the compiled API, Homebrew-only server launcher, and vendored runtime dependencies
4. Creates the GitHub release and uploads the artifact using `gh`
5. Generates and publishes the Homebrew formula to the tap

### Version Bump

Pass an explicit strategy as a positional argument, or let it auto-detect from git history:

```bash
node scripts/release.js patch   # 0.2.0 → 0.2.1
node scripts/release.js minor   # 0.2.0 → 0.3.0
node scripts/release.js major   # 0.2.0 → 1.0.0
node scripts/release.js 1.2.3   # explicit version
node scripts/release.js         # auto-detect from commits
```

Auto-detection heuristic (from commits since last tag):

- `BREAKING CHANGE` in body or `feat!:` prefix → **major**
- `feat:` or `feat(scope):` prefix → **minor**
- Default → **minor**

### Dry Run

```bash
pnpm run release -- --dry-run
```

Skips bumping, building, uploading, and tap publishing. Uses the current version from `package.json` for display.

## Scripts

- `pnpm run release [patch|minor|major|version]` — Bump + build + publish (GH + Homebrew)
- `pnpm run ci` — Build + test + typecheck

## Flags

- `--dry-run` — Skip bump and all destructive operations

## Environment Variables

- `JS_APPLE_FM_SDK_PATH` or `APPLE_FM_SDK_PATH` — Optional override for javascript-apple-fm-sdk (default: `node_modules/javascript-apple-fm-sdk`, then `../javascript-apple-fm-sdk`)
- `FM_SERVE_ANYWHERE_PATH` — Optional override for fm-serve-anywhere (default: `node_modules/fm-serve-anywhere`, then `../fm-serve-anywhere`)
- `FM_ACCESS_PCC_PATH` / `FM_WRAP_PATH` — Deprecated aliases for `FM_SERVE_ANYWHERE_PATH`
- `TAP_REPO` — Homebrew tap repository (default: `tariqwest/homebrew-tap`)
- `TAP_DIR` — Local tap clone directory (default: `~/.cache/fm-server-tap`)

## Homebrew Tap

Users install and start the Homebrew service via:

```bash
brew tap tariqwest/tap
brew install fm-server
brew services start fm-server
```

The service launcher reads `FM_SERVER_HOST` (default `127.0.0.1`), `FM_SERVER_PORT` (default `11434`), and optional `FM_SERVER_TOKEN`. To embed the server in an application, use the package API (`startServer()` or `createApp()`). The package does not provide a general-purpose CLI.
