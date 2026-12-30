# QuickOpenMD

QuickOpenMD is a portable, offline Markdown viewer. It opens local `.md` and `.markdown` files in a read-only view and renders embedded Mermaid diagrams.

## Features

- Read GitHub Flavored Markdown files offline and copy selections as Markdown.
- Fit Mermaid diagrams to the window, zoom in, and choose a layout or edge routing for supported diagrams.
- Follow relative Markdown links in the same window or a new one and return to your previous reading position.
- Open files by dropping them into the viewer or register QuickOpenMD with Windows File Explorer.
- See changes as a file is saved while keeping your place in the document.

## Quick start on Windows

1. Open [GitHub Releases](https://github.com/mcnilz/QuickOpenMD/releases) and download the Windows x64 ZIP under **Assets**.
2. Extract the ZIP to a folder of your choice. Install the [Microsoft Edge WebView2 Runtime](https://developer.microsoft.com/en-us/microsoft-edge/webview2/#download) if Windows does not already have it.
3. Run `QuickOpenMD.exe`. Press `Ctrl+O` to pick a Markdown file or drop a file into the window.

## Quick start on Linux

For releases that include a Linux asset, download `QuickOpenMD-<version>-linux-x64.tar.gz` from [GitHub Releases](https://github.com/mcnilz/QuickOpenMD/releases). Extract it into a directory of your choice and run `./QuickOpenMD` in a graphical session.

The archive targets x86-64 Linux with glibc 2.39 or later. Install WebKitGTK 4.1 (including JavaScriptCoreGTK), GTK 3 (including GDK and GdkPixbuf), GLib, Cairo, D-Bus, libsoup 3, and the GCC runtime with your distribution's package manager. Use an active desktop D-Bus session. Mermaid rendering also requires a systemd user manager with cgroup v2 memory control. When that control is unavailable, the viewer displays the Mermaid source. The release archive was tested on Ubuntu 24.04 x64 in Multipass.

## Using the viewer

- **Files and links.** Drop a file into an occupied window to choose **Replace**, **Open in New Window**, or **Cancel**. Hover over a relative Markdown or web link to see its destination at the bottom of the window. Click a relative Markdown link or focus it and press `Enter` to follow it in the current window. Middle-click opens it in a new window. Right-click an HTTP or HTTPS link and choose **Open in External Browser** to open it in your default browser. On Linux this action uses `xdg-open` from `xdg-utils`. Press `Alt+←` or use the mouse Back button to go back. Opening a document that is already displayed focuses its window and preserves its reading position.
- **Project sidebar.** Move the pointer to the top-left corner and click the sidebar icon to show or hide the file tree. You can also right-click a document and choose **Show Project Sidebar**. The tree shows Markdown files under the nearest folder containing a `.git` directory or worktree file. Outside Git projects, the document’s own folder is the root. The sidebar lists immediate subfolders and Markdown files, expanding the path to the open document. It reads other folders only when you expand them and reloads them each time you reopen them. Empty and Git-ignored folders are visible. Git metadata stays hidden. The tree keeps its position when you switch files within the same root.
- **Live updates.** Linux uses one inotify watch for the project root and one per expanded folder. Collapsing a folder releases watches for the whole branch. Windows uses one recursive watch. Open folders update through native file notifications, including for Git-ignored files. If a watch is unavailable, the active sidebar checks that folder every four seconds.
- **Git colors.** With Git on your PATH, new Markdown files appear in green and modified files in amber. Parent folders use the same colors up to the project root, with purple for folders containing both kinds of changes. Hover over a name to read its status. Ignored files keep their normal color. On Linux, the active sidebar checks Git every four seconds to keep collapsed folder colors up to date. Updates pause while the window is inactive and resume on focus.
- **File size.** QuickOpenMD opens Markdown files up to 10 MiB. If an open file grows past that limit, the viewer shows the last readable version with an out-of-date notice until the file fits again.
- **Mermaid diagrams.** Diagrams render automatically as images, with visible blocks given priority. Links inside diagrams are inactive. Hover over a diagram or focus its controls with the keyboard to zoom. **Fit to Width** restores automatic fitting. Supported diagrams offer ELK, Dagre, or Layered layouts, and flowcharts also offer **Compact ELK**. **Labels** reveals selectable text and screen readers can read the image description. Copying a complete diagram as Markdown preserves its original Mermaid code. If a render fails, its source remains available alongside an explanation.
- **Appearance.** Right-click and choose **Settings** or press `Ctrl+,`. Choose **Light**, **Dark**, or **System** to follow the system theme. Set separate font families and sizes for **Interface**, **Body text**, and **Code**. The list refreshes when you open Settings. **Code** lists only monospaced fonts. For **Interface** and **Body text**, choose **Custom** to type a name. On Linux, listing fonts requires `fc-list`. Changes are saved locally as you make them. **Reset appearance** restores the original fonts and light theme.
- **File Explorer.** Choose **Settings → Register File Associations** from the right-click menu. QuickOpenMD appears under **Open with** and **Settings → Apps → Default apps** for both Markdown extensions. **Remove File Associations** removes its registration. Both commands apply to the current Windows account and work without administrator rights. Before moving the executable, close the viewer. Run it from its new location and register it again.

Git changes are visible by default in tracked files. Green marks additions and amber marks replacements compared with `HEAD`, including staged changes. A short red line marks a deletion, with an approximate position inside multi-line blocks. In long documents, matching marks beside the scrollbar show where changes occur throughout the document. The comparison refreshes when the document changes or the window regains focus. Right-click and choose **Hide Git Changes** or **Show Git Changes** to toggle both sets of markers.

Try the [sample document](tests/fixtures/Markdown%20sample%20%E4%B8%96%E7%95%8C.md) to see GitHub Flavored Markdown, a flowchart with nested groups, a sequence diagram, and an invalid Mermaid block.

## Build and test

### Windows

Install Node.js 22.12 or later, Rust 1.94 or later, Microsoft C++ Build Tools, a Windows SDK, and WebView2. The browser tests use Microsoft Edge on Windows.

```powershell
npm ci
npm test
cargo test --locked --manifest-path src-tauri/Cargo.toml
npm run tauri -- build -- --locked
```

The portable executable from a regular build is `src-tauri/target/release/QuickOpenMD.exe`. Run `npm run tauri -- dev` to open the development window.

See [Mermaid renderer verification](docs/mermaid-renderer.md) for the native renderer tests and resource limits.

### Linux

Install Git, Node.js 22.12 or later, Rust 1.94 or later, and the native build dependencies for your distribution, including WebKitGTK 4.1. Install the system libraries Chromium needs for the browser tests. [Tauri Linux prerequisites](https://v2.tauri.app/start/prerequisites/#linux) · [Playwright browser dependencies](https://playwright.dev/docs/browsers#install-system-dependencies)

```bash
git clone https://github.com/mcnilz/QuickOpenMD.git quickopenmd
cd quickopenmd
npm ci
npx playwright install chromium
npm test
cargo test --locked --manifest-path src-tauri/Cargo.toml
npm run tauri -- build -- --locked
```

For a native smoke test, open a terminal in a graphical session, change to the checkout, and run `./src-tauri/target/release/QuickOpenMD`. Press `Ctrl+O` and select `tests/fixtures/Markdown sample 世界.md`. Confirm that the window title shows the filename, the **Markdown and Mermaid sample** heading is visible, and **Flowchart with nested groups** shows a rendered diagram. Right-click the viewer and check that **Open File** and **Settings → Third-Party Licenses** are available. The file-association commands are available on Windows.

#### Local Linux testing with Multipass on Windows

Install Multipass for Windows and create the guest from the Ubuntu 24.04 x64 image used for local verification. [Multipass installation](https://canonical.com/multipass/docs/latest/how-to-guides/install-multipass/)

```powershell
multipass launch 24.04 --name quickopenmd-linux --cpus 4 --memory 8G --disk 32G
multipass shell quickopenmd-linux
```

Install the native build dependencies in the guest.

```bash
sudo apt update
sudo apt install build-essential ca-certificates curl file git libwebkit2gtk-4.1-dev \
  libxdo-dev libssl-dev libayatana-appindicator3-dev librsvg2-dev fonts-dejavu-core
```

Install Node.js and Rust in the guest and follow the Linux build instructions above. The verified setup used Node.js 26.14.0 and Rust 1.100.1. After `npm ci`, run `npx playwright install --with-deps chromium` to install Chromium and its system dependencies in one step. Use `multipass transfer` to copy local edits from Windows into the guest checkout before rebuilding.

To run the native smoke test from Windows, install a guest desktop and `xrdp` with `sudo apt install ubuntu-desktop xrdp`, then set the guest user's password with `sudo passwd ubuntu`. Get the guest IP from `multipass info quickopenmd-linux` and connect with Windows Remote Desktop. Select **Xorg** and sign in as `ubuntu`. [Multipass graphical setup](https://canonical.com/multipass/docs/latest/how-to-guides/customise-multipass/set-up-a-graphical-interface/)

## Building a Linux release archive

On Linux x64, install the Linux build dependencies above, `tar`, `gzip`, and `readelf` from GNU binutils. Use the reviewed Rust version in [the license review](licenses/review.json) with the `x86_64-unknown-linux-gnu` toolchain. Build on a system with the documented glibc baseline to avoid introducing newer symbol requirements.

```bash
npm ci
npm run release:linux -- v0.1.0
```

Pass the intended release tag for the checkout. The command prints the path to the archive in the Cargo target directory's `distribution` folder. The archive contains the executable, project license, third-party notices, and required source archives.

To verify the archive, extract it on a Linux system with the documented runtime libraries and run the extracted `./QuickOpenMD` as a regular user. Open the sample document with `Ctrl+O`, confirm that Markdown and Mermaid render, then open **Third-Party Licenses** and check that the viewer displays the notices.

## Cutting a release

QuickOpenMD follows [Semantic Versioning](https://semver.org/) from its initial `0.1.0` version. During initial development, increment the patch for compatible fixes and the minor for features or breaking changes. Use `1.0.0` to mark the first stable release. After that, increment the major for breaking changes to documented behavior, the minor for compatible features, and the patch for compatible fixes.

1. Use the reviewed Rust toolchain and run `npm run release:prepare -- v0.1.2`, substituting your intended tag. The command preserves prerelease and build metadata across the npm, Cargo, and Tauri version entries. Before saving version changes, it validates the versions, license review, and locked Linux x64 Cargo inventory. On Windows, it accounts for the reviewed Windows host dependencies of procedural macros. If the license evidence or inventory differs from the review, follow [AGENTS.md](AGENTS.md) and rerun the command.
2. Review the diff and run `npm test`. To build the archives locally, run `npm run release:windows -- v0.1.2` on Windows and `npm run release:linux -- v0.1.2` on Linux. Both commands write to the Cargo target directory's `distribution` folder.
3. Commit the release changes, then tag that commit with `git tag -a v0.1.2 -m "QuickOpenMD 0.1.2"` and push the tag with `git push origin v0.1.2`.
4. Check the [Release QuickOpenMD workflow](https://github.com/mcnilz/QuickOpenMD/actions/workflows/release.yml). Both build jobs must pass before the publication job publishes the GitHub Release. The publication job downloads both assets and verifies their checksums. Confirm that the release's **Assets** list includes the Windows x64 ZIP and Linux x64 `tar.gz` for the tag.

Both archives include the executable, project license, third-party notices, and the required source archives. Source downloads retry HTTP 429 up to three times, starting with a five-second wait. They honor a longer `Retry-After` up to two minutes and verify each downloaded archive against the reviewed SHA-256 hash.

## License

The original project source and assets are available under the [MIT License](LICENSE). See the [third-party license notices](THIRD-PARTY-NOTICES.txt) for the applicable terms and source-code information. In the viewer, choose **Settings → Third-Party Licenses** from the right-click menu or open that menu with `Shift+F10`.
