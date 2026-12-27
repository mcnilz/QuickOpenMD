import { parseDocument } from "yaml";

type MetadataFields = ReadonlyMap<unknown, unknown>;

export function readFrontmatter(text: string) {
  const opening = /^\uFEFF?---[ \t]*\r?\n/.exec(text);
  if (!opening) return;

  const source = text.slice(opening[0].length);
  const closing = /(?:^|(?<=\n))---[ \t]*(?:\r?\n|$)/.exec(source);
  if (!closing) return;

  try {
    // Display scalars as text, preserving identifiers such as 0011.
    const yaml = parseDocument(source.slice(0, closing.index), { schema: "failsafe", resolveKnownTags: false });
    if (yaml.errors.length === 0) {
      const metadata: unknown = yaml.toJS({ mapAsMap: true });
      if (metadata instanceof Map) {
        const lines = 1 + source.slice(0, closing.index).split("\n").length;
        return { metadata, lines, body: source.slice(closing.index + closing[0].length) };
      }
    }
  } catch {
    // Keep the original Markdown when the YAML parser cannot read the header.
  }
}

function MetadataValue({ value, ancestors = [] }: { value: unknown; ancestors?: readonly object[] }) {
  if (value instanceof Map || Array.isArray(value)) {
    if (ancestors.includes(value)) return "Circular reference";
    const nestedAncestors = [...ancestors, value];

    if (value instanceof Map) {
      if (value.size === 0) return "{}";
      return (
        <dl>
          {Array.from(value, ([key, field], index) => (
            <div key={index}>
              <dt><MetadataValue value={key} ancestors={nestedAncestors} /></dt>
              <dd className={key === "name" ? "metadata-name" : undefined}>
                <MetadataValue value={field} ancestors={nestedAncestors} />
              </dd>
            </div>
          ))}
        </dl>
      );
    }

    if (value.length === 0) return "[]";
    return (
      <ul>
        {value.map((item, index) => <li key={index}><MetadataValue value={item} ancestors={nestedAncestors} /></li>)}
      </ul>
    );
  }
  return <span className="metadata-scalar">{String(value ?? "null")}</span>;
}

export function DocumentMetadata({ fields, change, deletion }: {
  fields: MetadataFields; change?: string; deletion: boolean;
}) {
  return (
    <section className="document-metadata" aria-label="Document metadata" data-change={change}
      data-deletion={deletion ? "0" : undefined}>
      <MetadataValue value={fields} />
    </section>
  );
}
