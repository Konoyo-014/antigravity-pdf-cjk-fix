# antigravity-pdf-cjk-fix (Antigravity Plus)

[中文文档](README.md)

An offline, update-proof, Google-signature-preserving macOS runtime fix for missing Chinese/CJK characters in **Google Antigravity Desktop**'s built-in PDF previewer, with optional integration for [Antigravity-Chinese-Localization](https://github.com/antigravity-cn-community/Antigravity-Chinese-Localization).

## Root Cause

Antigravity Desktop renders PDFs inside the Jetski Web frontend bundled in `Contents/Resources/bin/language_server` using `pdfjs-dist` (`5.3.93`). Two omissions cause CJK text to vanish:

1. The embedded web bundle ships only `workers/pdf.min.mjs`, `workers/pdf.worker.mjs`, and `workers/pdfjs_loader.mjs`, without `cmaps/` (`.bcmap` files) or `standard_fonts/`.
2. Although the internal wrapper `aFe.prototype.load(a, b)` accepts `b.cMapUrl` and `b.standardFontDataUrl`, both call sites (`sGe` and `tGe`) omit the second argument `b`.

Any PDF relying on predefined CID CMaps (such as `UniGB-UCS2-H`, `UniGB-UTF16-H`, `GBK-EUC-H`, `UniCNS-UTF16-H`) or non-embedded standard fonts fails in `BaseCMapReaderFactory.fetch` and falls back to `ErrorFont`, leaving CJK characters completely blank.

## How It Works

Modifying `/Applications/Antigravity.app/Contents/Resources/app.asar` directly on Apple Silicon macOS breaks Google's Developer ID signature and `ElectronAsarIntegrity`, causing macOS to reject the bundle as damaged and breaking `Squirrel.Mac` auto-updates.

This tool leaves `/Applications/Antigravity.app` completely unmodified and launches it through Electron's private inherited `--remote-debugging-pipe` (FD 3/4, no TCP port opened):

- **Browser-level CDP `Fetch.enable`**: Intercepts `http(s)://127.0.0.1:*/workers/pdfjs_loader.mjs*` and `http(s)://127.0.0.1:*/__agy_pdf_assets/*` before any window, restored PDF tab, iframe, or Web Worker runs (compatible with both `2.39.x` HTTPS and `2.40.0+` HTTP Hub origins).
- **Offline `pdfjs-dist@5.3.93` assets**: Serves 168 `.bcmap` files, 14 standard fonts, ICC profiles, and version-gated WASM decoders directly from local disk with zero CDN dependency.
- **Resilient across official updates**: Automatically injects missing `cMapUrl` / `standardFontDataUrl` / `iccUrl` / `useSystemFonts`, installs a main-world `globalThis.__resolvePdfjs` fallback hook in case the loader filename changes, and yields automatically if a future official release supplies its own `cMapUrl`.
- **Optional Chinese UI localization**: Loads dictionary data from `Antigravity-Chinese-Localization` inside a restricted `vm` sandbox (no host `require`/`fs`/`process`) and injects it into an isolated world on verified Hub windows and `plugin://` subframes.

## Requirements

- macOS 13+ (Apple Silicon or Intel)
- Node.js `>= 20.0.0`
- Official `/Applications/Antigravity.app`

## Quick Start

```bash
git clone https://github.com/Konoyo-014/antigravity-pdf-cjk-fix.git
cd antigravity-pdf-cjk-fix

# Install PDF CJK fix only
./scripts/install-macos.sh

# Install PDF CJK fix + clone Antigravity-Chinese-Localization
./scripts/install-macos.sh --with-i18n

# Or point to an existing local Antigravity-Chinese-Localization checkout
./scripts/install-macos.sh --i18n-repo /path/to/Antigravity-Chinese-Localization
```

After installation:

- Open **`~/Applications/Antigravity Plus.app`** (or search `Antigravity Plus` in Spotlight).
- Or use the CLI:
  - `agy-plus` — launch with PDF CJK fix (and Chinese UI if configured)
  - `agy-plus --no-i18n` — PDF CJK fix only, English UI
  - `agy-plus --restart` — gracefully quit standard Antigravity and relaunch with the fix
  - `agy-plus --check` — verify Google signature, upstream PDF bundle state, local offline assets, and running processes
  - `agy-plus --update-i18n` — fast-forward update the configured localization repository

To uninstall:

```bash
./scripts/uninstall-macos.sh          # Remove launcher app, CLI symlink, and LaunchAgent
./scripts/uninstall-macos.sh --purge  # Also remove local logs, state, and config
```

## Tests

```bash
npm run test:unit   # Portable unit tests (CI-safe)
npm run test:e2e    # Real headless Chrome + Antigravity pdf.js CJK rendering matrix
npm run test:live   # End-to-end test inside real signed /Applications/Antigravity.app
npm test            # Run all test suites
```

## License

- Source code: [MIT License](LICENSE).
- Bundled `assets/` (`cmaps/`, `standard_fonts/`, `iccs/`, `wasm/`): redistributed from [Mozilla PDF.js (`pdfjs-dist@5.3.93`)](https://github.com/mozilla/pdf.js) under Apache-2.0 and each subdirectory's upstream license files.
