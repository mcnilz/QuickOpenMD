# QuickOpenMD

QuickOpenMD is a portable, offline Markdown viewer for Windows. It opens local `.md` and `.markdown` files in a read-only view and renders embedded Mermaid diagrams.

## Features

- Read GitHub Flavored Markdown files offline and copy selections as Markdown.
- Fit Mermaid diagrams to the window, zoom in, and choose a layout or edge routing for supported diagrams.
- Follow relative Markdown links in the same window or a new one and return to your previous reading position.
- Open files by dropping them into the viewer or register QuickOpenMD with Windows File Explorer.
- See changes as a file is saved while keeping your place in the document.

## Quick start on Windows

1. Open [GitHub Releases](https://github.com/mcnilz/QuickOpenMD/releases) and download the `QuickOpenMD-<version>-windows-x64.zip` asset.
2. Extract the ZIP to a folder of your choice. Install the [Microsoft Edge WebView2 Runtime](https://developer.microsoft.com/en-us/microsoft-edge/webview2/#download) if Windows does not already have it.
3. Run `QuickOpenMD.exe`. Press `Ctrl+O` to pick a Markdown file or drop a file into the window.

## Using the viewer

- **Files and links.** Drop a file into an occupied window to choose **Replace**, **Open in New Window**, or **Cancel**. Click a relative Markdown link to follow it in the current window or middle-click it to open it in a new window. Press `Alt+←` or use the mouse Back button to go back. Opening a document that is already displayed focuses its window and preserves its reading position.
- **Mermaid diagrams.** Hover over a diagram or focus its controls with the keyboard to zoom. **Fit to Width** restores automatic fitting. Supported diagrams offer ELK, Dagre, or Layered layouts, and flowcharts also offer **Compact ELK**. The layout and routing menus apply to the current view. Copying a diagram as Markdown preserves its original Mermaid code.
- **File Explorer.** Choose **Register File Associations** from the right-click menu. QuickOpenMD appears under **Open with** and **Settings → Apps → Default apps** for both Markdown extensions. **Remove File Associations** removes its registration. Both commands apply to the current Windows account and work without administrator rights. Before moving the executable, close the viewer. Run it from its new location and register it again.

Try the [sample document](tests/fixtures/Markdown%20sample%20%E4%B8%96%E7%95%8C.md) to see GitHub Flavored Markdown, a flowchart with nested groups, a sequence diagram, and an invalid Mermaid block.

## Build and test

Install Node.js 22.12 or later, Rust 1.94 or later, Microsoft C++ Build Tools, a Windows SDK, and WebView2. The browser tests use Microsoft Edge on Windows.

```powershell
npm ci
npm test
cargo test --locked --manifest-path src-tauri/Cargo.toml
npm run tauri -- build -- --locked
```

The portable executable from a regular build is `src-tauri/target/release/QuickOpenMD.exe`. Run `npm run tauri -- dev` to open the development window.

## Cutting a Windows release

QuickOpenMD follows [Semantic Versioning](https://semver.org/) from its initial `0.1.0` version. During initial development, increment the patch for compatible fixes and the minor for features or breaking changes. Use `1.0.0` to mark the first stable release. After that, increment the major for breaking changes to documented behavior, the minor for compatible features, and the patch for compatible fixes.

For the initial `v0.1.0` release, start at step 3 and use `v0.1.0` in the commands.

1. Run `npm version 0.1.1 --no-git-tag-version`, substituting the version you chose. This updates the npm manifest and lockfile. If the version includes `+build` metadata, restore that suffix in the manifest and both npm lockfile version fields after npm removes it.
2. Set the same version in `src-tauri/Cargo.toml` and `src-tauri/tauri.conf.json`, then run `cargo update --workspace --manifest-path src-tauri/Cargo.toml` to update the Cargo lockfile. Check the lockfile diff for dependency changes.
3. Update the [license review](licenses/review.json) following [AGENTS.md](AGENTS.md). Use the Rust toolchain recorded there and run `npm run licenses:check`, `npm test`, and `npm run version:check -- v0.1.1` with the intended tag. To build the ZIP locally, run `npm run release:windows -- v0.1.1`. The ZIP appears in the Cargo target directory's `distribution` folder.
4. Commit the release changes, then tag that commit with `git tag -a v0.1.1 -m "QuickOpenMD 0.1.1"` and push the tag with `git push origin v0.1.1`.
5. Check the [Release Windows x64 workflow](https://github.com/mcnilz/QuickOpenMD/actions/workflows/release-windows.yml). It validates the tag, runs tests, verifies the ZIP and the executable's license dialog, then publishes the GitHub Release and downloads the ZIP to confirm it matches the build. Open the corresponding release and check its **Assets** list for the Windows x64 ZIP.

The ZIP includes the executable, project license, third-party notices, and the required source archives.

## License

The original project source and assets are available under the [MIT License](LICENSE). See the [third-party license notices](THIRD-PARTY-NOTICES.txt) for the applicable terms and source-code information. In the viewer, choose **Third-Party Licenses** from the right-click menu or open that menu with `Shift+F10`.
