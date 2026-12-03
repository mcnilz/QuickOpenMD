# Markdown and Mermaid sample

- A list item
- [x] Initial check complete
- [ ] Confirm the result

| View | Content |
| --- | --- |
| Markdown | Table |

```js
const greeting = "Hello, 世界";
```

An inline Mermaid expression such as `flowchart LR` stays as source text.

## Flowchart with nested groups

```mermaid
flowchart LR
  subgraph source[Document handoff from Windows File Explorer]
    subgraph intake[Check the selected local Markdown file]
      A["`File Explorer passes the full path, including spaces and Unicode characters`"]
      B["`The viewer determines the filename and layout for the current application window`"]
    end
    C[Read the UTF-8 file]
  end
  subgraph display[Document view with local Mermaid rendering]
    D[Format the Markdown]
    E["`Display the diagram with its labels in the corresponding section of the document`"]
  end
  A -->|"`pass the full file path to the running QuickOpenMD app on Windows`"| B
  B --> C --> D --> E
```

## Invalid diagram block

```mermaid
flowchart LR
  A --> [
```

## Opening a document

```mermaid
sequenceDiagram
  participant Reader as Reader at the Windows desktop
  participant Explorer as Windows File Explorer and file associations
  participant Viewer as QuickOpenMD with document view
  Reader->>Explorer: Selects a local Markdown file to open in read-only mode
  Explorer->>Viewer: Passes the full file path, including spaces and Unicode characters
  Viewer-->>Reader: Displays the filename, formatted Markdown, and Mermaid diagrams
```

Text after the diagrams stays visible.

<button>Raw HTML should not appear</button>
