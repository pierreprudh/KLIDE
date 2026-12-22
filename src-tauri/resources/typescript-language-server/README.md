`lib/cli.mjs` and `package.json` are typescript-language-server 5.3.0 (Apache-2.0), unmodified apart
from the dropped source-map comment. `src/lsp.rs` embeds it and runs it on the
project's own Node and TypeScript.

To update: `npm pack typescript-language-server@<version>`, copy `lib/cli.mjs`,
`package.json` and `LICENSE` here, and change `TS_SERVER_VERSION` in `src/lsp.rs`.
npm shasum of the 5.3.0 tarball: 0f3e8c9d1ea915d4d74c548803346a157ae29856
