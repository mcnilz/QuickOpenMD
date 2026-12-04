# QuickOpenMD

QuickOpenMD is an offline Markdown viewer for Windows. It opens local `.md` and `.markdown` files in a read-only view and fits embedded Mermaid diagrams to the window width. Use the slider in the upper-right corner of a diagram to set its zoom. The viewer keeps your zoom level when the window resizes, and you can scroll enlarged diagrams horizontally. **Fit to Width** restores automatic fitting. The controls appear when you hover over them or focus them with the keyboard.

For supported diagrams, use the layout menu to choose ELK, Dagre, or Layered. Flowcharts also offer **Compact ELK**, which uses SVG text and rounded decision boxes with dotted borders. The routing menu is available for Layered diagrams and Dagre flowcharts. The **Document layout** and **Document routing** options restore the diagram's settings. The viewer applies these choices to the current view and keeps the original Mermaid code when you copy it as Markdown.

## Run and open files

Place `QuickOpenMD.exe` in any folder and run it directly. The executable uses the Microsoft Edge WebView2 Runtime installed on Windows. Choose **Open File** from the right-click menu or press `Ctrl+O` to open the Windows file picker for the current window. Drop a Markdown file into an empty window to open it. If the window already shows a document, choose **Replace**, **Open in New Window**, or **Cancel**.

Click a relative link to a `.md` or `.markdown` file, or focus it and press `Enter`, to open it in the same window. Middle-click a link to open its target in a new window. Press `Alt+←` or use the mouse Back button to go back to the previous document. If it is already displayed, Back focuses its window and moves one step through the source window’s history. Otherwise, Back restores the previous document and reading position in the source window.

To open documents from File Explorer, right-click in the viewer and choose **Register File Associations**. QuickOpenMD then appears for `.md` and `.markdown` under **Open with** and **Settings → Apps → Default apps**, where you can set it as the default.

Opening a file that the viewer already displays brings its window to the foreground and keeps its reading position. A minimized window is restored. This applies to File Explorer, the file picker, drag and drop, and Markdown links.

Choose **Remove File Associations** from the same menu to remove the viewer's registration for both extensions. Both actions apply to the current Windows account and work without administrator rights. To move the executable, close all viewer windows first. Run it from its new location and register the file associations again.

The window title shows the filename. When you save a file, its viewer window refreshes and keeps its reading position as far as the updated document allows.

Choose **Third-Party Licenses** from the right-click menu or open that menu with **Shift+F10**. The notices and source-code information are available offline in the executable.

## Build and test

Install Node.js 22.12 or later, Rust 1.94 or later, Microsoft C++ Build Tools, a Windows SDK, and WebView2. The browser tests use Microsoft Edge on Windows.

```powershell
npm ci
npm test
cargo test --locked --manifest-path src-tauri/Cargo.toml
npm run tauri -- build -- --locked
```

The portable executable from a regular build is `src-tauri/target/release/QuickOpenMD.exe`. Run `npm run tauri -- dev` to open the development window.

For distribution, follow [Release versioning](#release-versioning) and use the Rust toolchain recorded in the [license review](licenses/review.json). The packaging command builds the Windows x64 executable and writes `QuickOpenMD-<version>-windows-x64.zip` under the Cargo target directory's `distribution` folder. The ZIP contains `QuickOpenMD.exe`, the project license, third-party notices, and the required accompanying source archives. Upload that ZIP as the Windows release asset.

Use the [sample document](tests/fixtures/Markdown%20sample%20%E4%B8%96%E7%95%8C.md) to check the file picker, opening from File Explorer, and rendering without an internet connection. It includes GitHub Flavored Markdown, a flowchart with nested groups, a sequence diagram, and an invalid Mermaid block.

## Release versioning

QuickOpenMD follows [Semantic Versioning](https://semver.org/) from its initial `0.1.0` version. During initial development, increment the patch for compatible fixes and the minor for features or breaking changes. Use `1.0.0` to mark the first stable release. After that, increment the major for breaking changes to documented behavior, the minor for compatible features, and the patch for compatible fixes.

1. Run `npm version 0.1.1 --no-git-tag-version`, substituting the version you chose. This updates the npm manifest and lockfile. If the version includes `+build` metadata, restore that suffix in the manifest and both npm lockfile version fields after npm removes it.
2. Set the same version in `src-tauri/Cargo.toml` and `src-tauri/tauri.conf.json`, then run `cargo update --workspace --manifest-path src-tauri/Cargo.toml` to update the Cargo lockfile. Check the lockfile diff for dependency changes.
3. Update the [license review](licenses/review.json) following [AGENTS.md](AGENTS.md), then run `npm run licenses:check` and `npm test`.
4. Run `npm run version:check -- v0.1.1` with the intended tag to check it against the manifests and lockfiles. Build the ZIP with `npm run release:windows -- v0.1.1` using that same tag. Tag the release commit with the validated tag.

## License

The original project source and assets are available under the [MIT License](LICENSE). See the [third-party license notices](THIRD-PARTY-NOTICES.txt) for the applicable terms and source-code information.
