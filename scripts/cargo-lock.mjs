export function findLocalCargoPackage(lock, name) {
  // Keep the entry's original text so the release command can update it in place.
  return lock.split(/(?=^\[\[package\]\]\r?$)/m).find((entry) =>
    entry.startsWith("[[package]]") && entry.match(/^name = "([^"]+)"\r?$/m)?.[1] === name && !/^source = /m.test(entry));
}
