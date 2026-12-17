// Tiny headless-Chrome driver over the DevTools protocol (no dependencies).
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CHROME = process.env.CHROME || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function launch({ width = 1440, height = 900 } = {}) {
  const profile = mkdtempSync(join(tmpdir(), "cdp-"));
  const port = 9300 + Math.floor(Math.random() * 500);
  const proc = spawn(CHROME, ["--headless=new", `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`,
    `--window-size=${width},${height}`, "--no-first-run", "--autoplay-policy=no-user-gesture-required", "about:blank"], { stdio: "ignore" });
  let target;
  for (let i = 0; i < 50 && !target; i++) {
    await sleep(200);
    try { target = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find((t) => t.type === "page"); } catch {}
  }
  if (!target) throw new Error("Chrome did not start");
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((r) => (ws.onopen = r));
  let id = 0;
  const pending = {};
  const errors = [];
  const handlers = {};
  ws.onmessage = (m) => {
    const d = JSON.parse(m.data);
    if (d.method && handlers[d.method]) handlers[d.method](d.params);
    if (pending[d.id]) { pending[d.id](d); delete pending[d.id]; }
    if (d.method === "Runtime.exceptionThrown") errors.push(d.params.exceptionDetails.exception?.description?.slice(0, 200));
    if (d.method === "Page.javascriptDialogOpening") errors.push("native dialog: " + d.params.message);
  };
  const send = (method, params = {}) => new Promise((r) => { const i = ++id; pending[i] = r; ws.send(JSON.stringify({ id: i, method, params })); });
  const ev = async (expression) => {
    const r = (await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true })).result;
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || "evaluate failed");
    return r.result?.value;
  };
  await send("Runtime.enable");
  await send("Page.enable");
  await send("DOM.enable");
  await send("Emulation.setFocusEmulationEnabled", { enabled: true }); // headless pages never have OS focus
  const page = {
    send, ev, errors,
    async goto(url) { await send("Page.navigate", { url }); await sleep(1500); },
    async waitFor(expr, ms = 10000, step = 250) {
      for (let t = 0; t < ms; t += step) { if (await ev(expr)) return true; await sleep(step); }
      throw new Error(`timed out waiting for: ${expr}`);
    },
    on(method, fn) { handlers[method] = fn; },
    // Make every request matching urlPattern fail at the network level (e.g. a dropped upload).
    async failRequests(urlPattern) {
      handlers["Fetch.requestPaused"] = (p) => send("Fetch.failRequest", { requestId: p.requestId, errorReason: "ConnectionReset" });
      await send("Fetch.enable", { patterns: [{ urlPattern }] });
    },
    async stopFailing() { await send("Fetch.disable"); delete handlers["Fetch.requestPaused"]; },
    async setFiles(selector, files) {
      const { root } = (await send("DOM.getDocument")).result;
      const { nodeId } = (await send("DOM.querySelector", { nodeId: root.nodeId, selector })).result;
      await send("DOM.setFileInputFiles", { nodeId, files });
    },
    async screenshot(path) {
      const shot = await send("Page.captureScreenshot", { format: "jpeg", quality: 75 });
      (await import("node:fs")).writeFileSync(path, Buffer.from(shot.result.data, "base64"));
    },
    async close() {
      ws.close();
      const exited = new Promise((r) => proc.once("exit", r));
      proc.kill();
      await exited;
      rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    },
  };
  return page;
}

// Minimal test runner: named checks, prints pass/fail, exits 1 on any failure.
export async function run(checks) {
  let failed = 0;
  for (const [name, fn] of checks) {
    try { await fn(); console.log(`  ✓ ${name}`); } catch (e) { failed += 1; console.log(`  ✗ ${name}\n      ${e.message}`); }
  }
  console.log(`${checks.length - failed}/${checks.length} passed`);
  return failed;
}

export function assert(cond, msg) { if (!cond) throw new Error(msg); }
