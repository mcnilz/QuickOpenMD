# QuickOpenMD

**A portable, offline Markdown viewer for Windows and Linux.** Open a README, browse a project's docs, and zoom into Mermaid diagrams. QuickOpenMD opens local `.md` and `.markdown` files read-only, so you can keep writing in your favorite editor.

[**Download the latest release**](https://github.com/mcnilz/QuickOpenMD/releases/latest) · [Windows setup](#quick-start-on-windows) · [Linux setup](#quick-start-on-linux) · [Keyboard shortcuts](#keyboard-shortcuts)

## Features

- **Preview edits as you save.** Keep the viewer beside your editor. The document refreshes automatically and keeps your reading position.
- **Browse project docs.** Switch files in the sidebar, open relative links in a second window, or go back to where you left off.
- **Review Git changes.** Spot new and modified files in the sidebar. See additions, replacements, and deletions in the rendered document and beside the scrollbar.
- **Explore [Mermaid diagrams](#supported-mermaid-diagrams).** Zoom in, fit a diagram to the window, or try a different layout to untangle a busy flowchart.
- **Inspect YAML front matter.** Read metadata such as titles, tags, and nested fields above the document.
- **Copy as Markdown.** Select rendered text and copy it with its formatting. Copy a whole diagram to get the original Mermaid code.
- **Choose your reading setup.** Use a light, dark, or system theme and set separate fonts and sizes for body text, code, and the interface.

## Quick start on Windows

1. Download `QuickOpenMD-<version>-windows-x64.zip` from **Assets** on the [releases page](https://github.com/mcnilz/QuickOpenMD/releases).
2. Extract the ZIP and run `QuickOpenMD.exe`. If Windows is missing the [Microsoft Edge WebView2 Runtime](https://developer.microsoft.com/en-us/microsoft-edge/webview2/#download), install it first.
3. Drop a Markdown file into the window or press `Ctrl+O` to choose one.

To open files from File Explorer, right-click in the viewer and choose **Settings → Register File Associations**. You can then select QuickOpenMD under **Open with** or set it as your default Markdown viewer in Windows.

## Quick start on Linux

1. Under **Assets** on the [releases page](https://github.com/mcnilz/QuickOpenMD/releases), choose a release that includes `QuickOpenMD-<version>-linux-x64.tar.gz`.
2. Extract the archive and run `./QuickOpenMD` from the extracted directory in a graphical desktop session.
3. Drop a Markdown file into the window or press `Ctrl+O` to choose one.

<details>
<summary>Linux requirements and troubleshooting</summary>

The archive targets x86-64 Linux with glibc 2.39 or later. Install WebKitGTK 4.1 (including JavaScriptCoreGTK), GTK 3 (including GDK and GdkPixbuf), GLib, Cairo, D-Bus, libsoup 3, and the GCC runtime with your distribution's package manager. Use an active desktop D-Bus session. Mermaid rendering also requires a systemd user manager with cgroup v2 memory control. When that control is unavailable, the viewer displays the Mermaid source. The release archive was tested on Ubuntu 24.04 x64 in Multipass.

Install `xdg-utils` to open web links in your default browser. The font picker uses `fc-list` to list installed fonts.

</details>

## Supported Mermaid diagrams

Start a `mermaid` code block with one of the keywords below. For example, use `xychart` to plot bars, lines, or both.

````markdown
```mermaid
xychart
    x-axis [Jan, Feb, Mar]
    bar [3, 5, 4]
    line [2, 4, 5]
```
````

<details>
<summary>Supported Mermaid diagram types and keywords</summary>

QuickOpenMD bundles Mermaid 12.4.1. Keep the capitalization and any `-beta` suffix shown below. Where multiple keywords are listed, you can use any of them for that diagram type.

| Diagram | Starting keyword |
| --- | --- |
| **Charts and data** | |
| XY chart (bars and lines) | `xychart`, `xychart-beta` |
| Pie chart | `pie` |
| Quadrant chart | `quadrantChart` |
| Radar chart | `radar-beta` |
| Sankey diagram | `sankey`, `sankey-beta` |
| Treemap | `treemap`, `treemap-beta` |
| Venn diagram | `venn-beta` |
| **Processes and planning** | |
| Flowchart | `flowchart`, `graph`, `flowchart-elk` |
| Agent flow | `agentflow`, `agentflow-beta` |
| Swimlane diagram | `swimlane-beta` |
| User journey | `journey` |
| Gantt chart | `gantt` |
| Kanban board | `kanban` |
| Timeline | `timeline` |
| **Software and systems** | |
| Architecture diagram | `architecture-beta` |
| Block diagram | `block`, `block-beta` |
| C4 model | `C4Context`, `C4Container`, `C4Component`, `C4Dynamic`, `C4Deployment` |
| Class diagram | `classDiagram`, `classDiagram-v2` |
| Entity relationship diagram | `erDiagram` |
| Event modeling | `eventmodeling` |
| Git graph | `gitGraph` |
| Packet diagram | `packet`, `packet-beta` |
| Requirement diagram | `requirementDiagram` |
| Sequence diagram | `sequenceDiagram` |
| State diagram | `stateDiagram`, `stateDiagram-v2` |
| Use case diagram | `usecase-beta` |
| **Analysis and mapping** | |
| Cynefin framework | `cynefin-beta` |
| Ishikawa (fishbone) diagram | `ishikawa`, `ishikawa-beta` |
| Mind map | `mindmap` |
| Tree view | `treeView-beta` |
| Wardley map | `wardley-beta` |
| **Grammar and syntax** | |
| Railroad diagram | `railroad-beta` |
| Railroad diagram from EBNF | `railroad-ebnf-beta` |
| Railroad diagram from ABNF | `railroad-abnf-beta` |
| Railroad diagram from PEG | `railroad-peg-beta` |

Use `info` to display the bundled Mermaid version. Layout and routing controls vary by diagram type.

</details>

## Using the viewer

Click a section's summary or focus it and press `Enter` to expand or collapse it. QuickOpenMD supports `<details>`, `<details open>`, and `<summary>`. Leave a blank line after `</summary>` and before `</details>` for Markdown formatting inside the section.

QuickOpenMD uses [`remark-gfm`](https://github.com/remarkjs/remark-gfm) for Markdown extensions. The viewer skips other embedded HTML and shows alt text in place of images. Footnote and email links are inactive.

Try the [sample document](tests/fixtures/Markdown%20sample%20%E4%B8%96%E7%95%8C.md) to explore a nested flowchart, a sequence diagram, and an intentionally invalid Mermaid block.

### Keyboard shortcuts

| Action | Shortcut |
| --- | --- |
| Open a Markdown file | `Ctrl+O` |
| Copy the selection as Markdown | `Ctrl+C` |
| Follow a focused relative Markdown link | `Enter` |
| Return to the previous document and reading position | `Alt+←` |
| Open settings | `Ctrl+,` |
| Open the context menu | `Shift+F10` |

### Browse a project

Right-click and choose **Show Project Sidebar**, or move the pointer to the top-left corner and click the sidebar icon. The tree starts at the nearest Git project root or, outside a repository, the open file's folder.

Hover over a link to preview its destination. Click a relative Markdown link to follow it, or middle-click to read both files side by side. Use the mouse Back button to return. For web links, right-click and choose **Open in External Browser**.

### Review Git changes

With Git on your `PATH`, the sidebar highlights new files in green and modified files in amber. A purple folder contains both. Hover over a name to see its status.

In tracked documents, QuickOpenMD compares your file with `HEAD`, including staged changes. Green marks additions, amber marks replacements, and a short red line marks deletions. In long documents, look beside the scrollbar to find changes off screen. Right-click and choose **Hide Git Changes** or **Show Git Changes** to toggle the markers.

### Explore a diagram

Hover over a diagram or focus its controls with the keyboard to zoom. **Fit to Width** restores automatic sizing. Use **Labels** to select text inside a diagram. Depending on the diagram type, you can change the layout or edge routing. Flowcharts also offer **Compact ELK**.

If a diagram fails to render, you can still read its source and the error explanation. Links inside diagrams are inactive.

<details>
<summary>More about files, appearance, and Windows integration</summary>

Drop a file onto an open document to choose **Replace**, **Open in New Window**, or **Cancel**. If the file is already open, QuickOpenMD focuses its window and preserves your reading position.

- **File size.** QuickOpenMD opens files up to 10 MiB. If a file grows beyond that limit, the viewer keeps the last readable version on screen with an out-of-date notice until the file fits again.
- **Appearance.** Press `Ctrl+,` to choose **Light**, **Dark**, or **System**. Set fonts and sizes separately for **Interface**, **Body text**, and **Code**. The font list refreshes when you open settings. **Code** lists monospaced fonts only. For the other two, choose **Custom** to enter a font name. Changes save locally as you make them. **Reset appearance** restores the original fonts and light theme.
- **Windows file associations.** Registration applies to your Windows account and requires no administrator rights. Choose **Settings → Remove File Associations** to unregister both extensions. To move the executable, close the viewer first, then launch it from its new location and register it again.

</details>

<details>
<summary>How the project sidebar refreshes</summary>

The sidebar expands the path to the open file and reads other folders as you expand them. It keeps its position when you switch files within the same project. Empty and Git-ignored folders remain visible. Ignored files keep their normal color, and Git metadata stays hidden.

Linux uses one inotify watch for the project root and one per expanded folder. Collapsing a folder releases watches for the whole branch. Windows uses one recursive watch. Open folders update through native file notifications, including for Git-ignored files. If a watch is unavailable, the active sidebar checks that folder every four seconds.

On Linux, the active sidebar checks Git every four seconds to update collapsed folder colors. Updates pause while the window is inactive and resume on focus.

</details>

## Development

<details>
<summary>Build, test, and release QuickOpenMD</summary>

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

</details>

## License

The original project source and assets are available under the [MIT License](LICENSE). See the [third-party license notices](THIRD-PARTY-NOTICES.txt) for the applicable terms and source-code information. In the viewer, choose **Settings → Third-Party Licenses** from the right-click menu or open that menu with `Shift+F10`.
