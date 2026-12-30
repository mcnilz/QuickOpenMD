import { invoke } from "@tauri-apps/api/core";
import { useEffect, useLayoutEffect, useState } from "react";
import type { Ref } from "react";

type FileAssociationAction = "register" | "remove";
const storageKey = "quickopenmd.appearance";
const fonts = [
  { key: "ui", label: "Interface" },
  { key: "prose", label: "Body text" },
  { key: "mono", label: "Code" },
] as const;
const themes = ["Light", "Dark", "System"] as const;
type Theme = typeof themes[number];
const defaults = {
  theme: "Light" as Theme,
  ui: { family: "", size: 0 },
  prose: { family: "", size: 0 },
  mono: { family: "", size: 0 },
};
type Appearance = typeof defaults;

function readAppearance(): Appearance {
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey) ?? "null");
    const theme = saved?.theme ?? (saved?.dark ? "Dark" : "Light");
    if (themes.includes(theme) && fonts.every(({ key }) => {
      const font = saved[key];
      return typeof font?.family === "string" && Number.isInteger(font.size) &&
        (font.size === 0 || (font.size >= 10 && font.size <= 32));
    })) return { theme, ui: saved.ui, prose: saved.prose, mono: saved.mono };
  } catch {
    // The webview may restrict storage or contain invalid data.
  }
  return defaults;
}

function FontPicker({ id, names, value, onChange }: {
  id: string;
  names: string[];
  value: string;
  onChange: (family: string) => void;
}) {
  const [manual, setManual] = useState(false);
  if (!names.length || manual) {
    return (
      <div className="font-entry">
        <input id={id} placeholder="Default" value={value} spellCheck={false}
          onChange={event => onChange(event.target.value)} />
        {names.length > 0 && (
          <button type="button" className="text-action" onClick={() => setManual(false)}>List</button>
        )}
      </div>
    );
  }
  return (
    <select id={id} value={value} onChange={event => {
      if (event.target.value === "__custom__") setManual(true);
      else onChange(event.target.value);
    }}>
      <option value="">Default</option>
      <option value="__custom__">Custom…</option>
      {value && !names.includes(value) && <option>{value}</option>}
      {names.map(name => <option key={name}>{name}</option>)}
    </select>
  );
}

interface FontFamilies {
  all: string[];
  monospace: string[];
}

async function loadFamilies(): Promise<FontFamilies> {
  const { all, monospace } = await invoke<FontFamilies>("installed_fonts");
  const { compare } = new Intl.Collator();
  return { all: all.sort(compare), monospace: monospace.sort(compare) };
}

interface SettingsProps {
  ref: Ref<HTMLDialogElement>;
  canSetFileAssociations: boolean;
  showLicenses: () => void;
}

export function SettingsDialog({ ref, canSetFileAssociations, showLicenses }: SettingsProps) {
  const [appearance, setAppearance] = useState(readAppearance);
  const [families, setFamilies] = useState<FontFamilies>();
  const [saveError, setSaveError] = useState(false);
  const [associationFeedback, setAssociationFeedback] = useState<{ message: string; error: boolean } | null>(null);

  useEffect(() => {
    function sync(event: StorageEvent) {
      if (event.key === storageKey || event.key === null) setAppearance(readAppearance());
    }
    window.addEventListener("storage", sync);
    return () => window.removeEventListener("storage", sync);
  }, []);

  useEffect(() => {
    if (appearance.mono.family && !families) {
      void loadFamilies().then(setFamilies).catch(() => setFamilies({ all: [], monospace: [] }));
    }
  }, [appearance.mono.family, families]);

  const codeFamily = families?.monospace.find(name =>
    name.toLowerCase() === appearance.mono.family.trim().toLowerCase()) ?? "";

  useLayoutEffect(() => {
    const root = document.documentElement;
    root.dataset.theme = appearance.theme;
    for (const { key } of fonts) {
      const { size } = appearance[key];
      const family = key === "mono" ? codeFamily : appearance[key].family;
      root.style.setProperty("--" + key + "-family", family.trim() ? JSON.stringify(family.trim()) : "");
      root.style.setProperty("--" + key + "-size", size ? size + "px" : "");
    }
  }, [appearance, codeFamily]);

  function update(next: Appearance) {
    setAppearance(next);
    try {
      localStorage.setItem(storageKey, JSON.stringify(next));
      setSaveError(false);
    } catch {
      setSaveError(true);
    }
  }

  async function setFileAssociations(action: FileAssociationAction) {
    setAssociationFeedback(null);
    try {
      await invoke("set_file_associations", { action });
      setAssociationFeedback({
        message: action === "register"
          ? "QuickOpenMD is registered for .md and .markdown."
          : "File associations for .md and .markdown were removed.",
        error: false,
      });
    } catch (error) {
      setAssociationFeedback({
        message: typeof error === "string" ? error : "Could not change file associations.",
        error: true,
      });
    }
  }

  return (
    <dialog ref={ref} className="settings-dialog" aria-labelledby="settings-title"
      onToggle={event => {
        if (event.currentTarget.open) {
          void loadFamilies().then(setFamilies).catch(() => setFamilies({ all: [], monospace: [] }));
        }
      }}
      onClose={() => setAssociationFeedback(null)}>
      <h2 id="settings-title">Settings</h2>
      <section>
        <fieldset className="theme-option">
          <legend>Theme</legend>
          {themes.map(theme => (
            <label key={theme}>
              <input type="radio" name="theme" checked={appearance.theme === theme}
                onChange={() => update({ ...appearance, theme })} />
              {theme}
            </label>
          ))}
        </fieldset>
        <h3>Fonts</h3>
        <p>Code uses monospaced fonts only.</p>
        {fonts.map(({ key, label }) => {
          const font = appearance[key];
          return (
            <div className="font-row" key={key}>
              <label htmlFor={key + "-font"}>{label}</label>
              {key === "mono" ? (
                <select id="mono-font" value={codeFamily}
                  onChange={event => update({ ...appearance, mono: { ...font, family: event.target.value } })}>
                  <option value="">Default</option>
                  {families?.monospace.map(name => <option key={name}>{name}</option>)}
                </select>
              ) : (
                <FontPicker id={key + "-font"} names={families?.all ?? []} value={font.family}
                  onChange={family => update({ ...appearance, [key]: { ...font, family } })} />
              )}
              <select aria-label={label + " size"} value={font.size}
                onChange={event => update({ ...appearance, [key]: { ...font, size: Number(event.target.value) } })}>
                <option value={defaults[key].size}>Auto</option>
                {Array.from({ length: 23 }, (_, i) => i + 10).map(size =>
                  <option key={size} value={size}>{size} px</option>)}
              </select>
            </div>
          );
        })}
        <div className="font-preview">The quick brown fox <code>123 + abc</code></div>
        <button type="button" className="text-action" onClick={() => update(defaults)}>Reset appearance</button>
        {saveError && <p role="alert">Could not save appearance for the next launch.</p>}
      </section>
      {canSetFileAssociations && (
        <section>
          <h3>Windows file associations</h3>
          <p>These actions change the Open with menu for .md and .markdown files immediately.</p>
          <div className="drop-actions">
            <button type="button" onClick={() => void setFileAssociations("register")}>Register File Associations</button>
            <button type="button" onClick={() => void setFileAssociations("remove")}>Remove File Associations</button>
          </div>
          {associationFeedback && (
            <div className={associationFeedback.error ? "read-error" : "association-status"}
              role={associationFeedback.error ? "alert" : "status"}>
              {associationFeedback.message}
            </div>
          )}
        </section>
      )}
      <footer className="drop-actions">
        <button type="button" onClick={showLicenses}>Third-Party Licenses</button>
        <button type="button" onClick={event => event.currentTarget.closest("dialog")?.close()}>Close</button>
      </footer>
    </dialog>
  );
}
