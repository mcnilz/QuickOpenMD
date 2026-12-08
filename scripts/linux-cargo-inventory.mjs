import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";

export function verifyLinuxCargoInventory(cwd, { target, cargoInventorySha256, windowsHostOnlyPackages = [] }) {
  const tree = execFileSync("cargo", [
    "tree", "--manifest-path", "src-tauri/Cargo.toml", "--locked", "--target", target,
    "--features", "tauri/custom-protocol", "--edges", "normal", "--prefix", "none", "--format", "{p} | {l}",
  ], { cwd, encoding: "utf8" });
  const packages = new Set(tree.trim().split(/\r?\n/).slice(1).map((line) => {
    const match = line.match(/^(\S+) v(\S+).*? \| (.*?)(?: \(\*\))?$/);
    if (!match) throw new Error(`Unexpected Linux Cargo inventory entry ${JSON.stringify(line)}.`);
    const [, name, version, terms] = match;
    return `${name} ${version} | ${terms}`;
  }));
  // Cargo resolves procedural macro dependencies for the host, even with a Linux target.
  if (process.platform === "win32") {
    for (const entry of windowsHostOnlyPackages) {
      if (!packages.delete(entry)) {
        throw new Error(`The Windows host dependencies for the Linux Cargo inventory differ from the license review. Missing ${entry}.`);
      }
    }
  }
  const inventory = [...packages].sort().join("\n");
  const actual = createHash("sha256").update(inventory).digest("hex");
  if (actual !== cargoInventorySha256) {
    throw new Error(`The Linux Cargo dependency inventory differs from the license review. Expected ${cargoInventorySha256}, got ${actual}.`);
  }
}
