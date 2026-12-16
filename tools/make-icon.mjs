// tools/make-icon.mjs: renders hub/public/favicon.svg into app/agent-hub.ico, the icon of the Start menu entry
// `npm run setup` creates. Run it again after the favicon changes. It uses headless Microsoft Edge over the DevTools
// protocol (like tools/check-ui.mjs), and writes an .ico of png images (Windows reads those at every size).
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SIZES = [16, 20, 24, 32, 40, 48, 64, 256];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** An .ico of PNG images: [{ size, png }] (size 256 is written as 0, as the format wants). */
export function icoOf(images) {
  const head = Buffer.alloc(6 + 16 * images.length);
  head.writeUInt16LE(0, 0);
  head.writeUInt16LE(1, 2);
  head.writeUInt16LE(images.length, 4);
  let offset = head.length;
  images.forEach(({ size, png }, i) => {
    const e = 6 + 16 * i;
    head.writeUInt8(size >= 256 ? 0 : size, e);
    head.writeUInt8(size >= 256 ? 0 : size, e + 1);
    head.writeUInt8(0, e + 2);
    head.writeUInt8(0, e + 3);
    head.writeUInt16LE(1, e + 4);
    head.writeUInt16LE(32, e + 6);
    head.writeUInt32LE(png.length, e + 8);
    head.writeUInt32LE(offset, e + 12);
    offset += png.length;
  });
  return Buffer.concat([head, ...images.map((x) => x.png)]);
}

async function render(edge, svg) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-icon-"));
  const proc = spawn(edge, ["--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run",
    "--no-default-browser-check", "--disable-extensions", "about:blank"], { stdio: "ignore" });
  try {
    let port = 0;
    for (let i = 0; i < 150 && !port; i++) {
      await sleep(100);
      try {
        port = Number(fs.readFileSync(path.join(profile, "DevToolsActivePort"), "utf8").split(/\r?\n/)[0]) || 0;
      } catch {}
    }
    if (!port) throw new Error("Edge didn't open its DevTools port");
    const page = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find((t) => t.type === "page");
    const ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      ws.onopen = resolve;
      ws.onerror = reject;
    });
    let nextId = 0;
    const pending = new Map();
    ws.onmessage = (e) => {
      const m = JSON.parse(e.data);
      const p = m.id ? pending.get(m.id) : null;
      if (!p) return;
      pending.delete(m.id);
      if (m.error) p.reject(new Error(m.error.message));
      else p.resolve(m.result);
    };
    const send = (method, params = {}) => new Promise((resolve, reject) => {
      const id = ++nextId;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });
    await send("Emulation.setDefaultBackgroundColorOverride", { color: { r: 0, g: 0, b: 0, a: 0 } });
    const src = `data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}`;
    const images = [];
    for (const size of SIZES) {
      await send("Emulation.setDeviceMetricsOverride", { width: size, height: size, deviceScaleFactor: 1, mobile: false });
      const html = `<!doctype html><html style="background:transparent"><body style="margin:0;background:transparent"><img src="${src}" width="${size}" height="${size}" style="display:block"></body></html>`;
      await send("Page.navigate", { url: `data:text/html;base64,${Buffer.from(html).toString("base64")}` });
      await sleep(300);
      const shot = await send("Page.captureScreenshot", { format: "png", clip: { x: 0, y: 0, width: size, height: size, scale: 1 } });
      images.push({ size, png: Buffer.from(shot.data, "base64") });
    }
    ws.close();
    return images;
  } finally {
    proc.kill();
    await sleep(300);
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const edge = [process.env.EDGE_PATH, "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe", "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe"]
    .find((p) => p && fs.existsSync(p));
  if (!edge) {
    console.error("Microsoft Edge isn't installed here: set EDGE_PATH to msedge.exe.");
    process.exit(1);
  }
  const images = await render(edge, fs.readFileSync(path.join(root, "hub", "public", "favicon.svg"), "utf8"));
  const out = path.join(root, "app", "agent-hub.ico");
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, icoOf(images));
  console.log(`Wrote ${path.relative(root, out)}: ${images.map((x) => `${x.size}px`).join(", ")}`);
}
