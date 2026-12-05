// Served only by the debug helper during the native boundary test.
const request = await (await fetch("/request")).json();
const { file, observer } = JSON.parse(request.source);
const start = location.href;
const wasReadable = async (url) => {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 1000);
  try {
    return (await fetch(url, { signal: controller.signal })).ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timeout);
  }
};
const checks = [
  ["file read", await wasReadable(file)],
  ["external resource", await wasReadable(`${observer}/resource`)],
];

const invoke = window.__TAURI_INTERNALS__?.invoke;
if (typeof invoke === "function") {
  let commandReached = false;
  try {
    await invoke("choose_markdown");
    commandReached = true;
  } catch {
    // The helper has no viewer commands.
  }
  checks.push(["native viewer command", commandReached]);
}
checks.push(["pop-up", window.open(`${observer}/popup`, "_blank") !== null]);
const navigation = document.createElement("a");
navigation.href = `${observer}/navigation`;
document.body.append(navigation);
navigation.click();
await new Promise((resolve) => setTimeout(resolve, 200));
checks.push(["navigation", location.href !== start]);

const failures = checks.filter(([, reachable]) => reachable).map(([name]) => name);
const description = failures.join(", ") || "All boundary checks blocked";
await fetch("/result", {
  method: "POST",
  body: JSON.stringify({ image: {
    svg: '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>',
    width: 1, height: 1, description, labels: description, diagramType: "test",
  } }),
});
