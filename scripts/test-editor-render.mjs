/**
 * Headless-browser checks for the editor preview SVG mount (issue #26).
 *
 * Asserts that the preview never assigns the render string to innerHTML, that
 * a model whose labels contain an <img onerror> payload renders inert, and
 * that a parse failure keeps the last good SVG for Export.
 *
 * Uses the system Chrome/Edge DevTools Protocol so we do not add Playwright
 * or Puppeteer. Set CHROME_PATH to override the browser binary.
 *
 *   node scripts/test-editor-render.mjs
 */
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const EDITOR_DIR = path.join(ROOT, "editor");
const EDITOR_HTML = path.join(EDITOR_DIR, "netscript-editor.html");
const SRC_HTML = path.join(EDITOR_DIR, "index.html");
const SHOT_DIR = process.env.RENDER_SHOT_DIR
  ? path.resolve(process.env.RENDER_SHOT_DIR)
  : path.join(ROOT, "docs", "images");

const PAYLOAD = "<img src=x onerror=window.__pwn=1>";
const ID_PAYLOAD = "<img/src=x/onerror=__pwn=1>";

const XSS_SRC = "" +
  "---\n" +
  "title: " + PAYLOAD + "\n" +
  "theme: blueprint\n" +
  "---\n\n" +
  "rack R1 \"" + PAYLOAD + "\" {\n" +
  "  " + ID_PAYLOAD + " server \"" + PAYLOAD + "\" {\n" +
  "    port eth0 \"" + PAYLOAD + "\"\n" +
  "  }\n" +
  "  b server \"other\" {\n" +
  "    port eth0 \"eth0\"\n" +
  "  }\n" +
  "}\n\n" +
  ID_PAYLOAD + ".eth0 -> b.eth0 : 10G\n\n" +
  "vlan 10 \"" + PAYLOAD + "\" {\n" +
  "  member " + ID_PAYLOAD + ".eth0\n" +
  "  member b.eth0\n" +
  "}\n\n" +
  "flow " + ID_PAYLOAD + " -> b : tcp/80 \"" + PAYLOAD + "\"\n";

let passed = 0;
let failed = 0;

function fail(msg) {
  console.error("FAIL: " + msg);
  failed++;
}

function ok(msg) {
  console.log("PASS: " + msg);
  passed++;
}

function findBrowser() {
  if (process.env.CHROME_PATH && existsSync(process.env.CHROME_PATH)) {
    return process.env.CHROME_PATH;
  }
  const candidates = [
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium-browser",
    "/usr/bin/chromium",
    "/usr/bin/microsoft-edge",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
  ];
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  throw new Error("No Chrome/Edge found. Set CHROME_PATH to a Chromium-based browser.");
}

function startServer(root) {
  return new Promise((resolve, reject) => {
    const server = createServer((req, res) => {
      const url = new URL(req.url || "/", "http://127.0.0.1");
      let rel = decodeURIComponent(url.pathname);
      if (rel === "/") rel = "/netscript-editor.html";
      const fp = path.normalize(path.join(root, rel));
      const rootN = path.normalize(root + path.sep);
      if (fp !== path.normalize(root) && !fp.startsWith(rootN)) {
        res.writeHead(403);
        res.end();
        return;
      }
      if (!existsSync(fp)) {
        res.writeHead(404);
        res.end("not found");
        return;
      }
      const ext = path.extname(fp);
      const types = {
        ".html": "text/html; charset=utf-8",
        ".js": "text/javascript; charset=utf-8",
        ".css": "text/css",
        ".svg": "image/svg+xml",
        ".png": "image/png",
      };
      res.writeHead(200, { "content-type": types[ext] || "application/octet-stream" });
      res.end(readFileSync(fp));
    });
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({ server, port: addr.port, url: "http://127.0.0.1:" + addr.port });
    });
    server.on("error", reject);
  });
}

async function freePort() {
  const net = await import("node:net");
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
    s.on("error", reject);
  });
}

async function waitForJson(url, timeoutMs) {
  const start = Date.now();
  let last = "";
  while (Date.now() - start < timeoutMs) {
    try {
      const r = await fetch(url);
      if (r.ok) return await r.json();
      last = String(r.status);
    } catch (e) {
      last = e && e.message ? e.message : String(e);
    }
    await delay(50);
  }
  throw new Error("timeout waiting for " + url + " (" + last + ")");
}

class Cdp {
  constructor(ws) {
    this.ws = ws;
    this.next = 1;
    this.pending = new Map();
    this.events = new Map();
    ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(typeof ev.data === "string" ? ev.data : ev.data.toString());
      if (msg.id) {
        const p = this.pending.get(msg.id);
        if (p) {
          this.pending.delete(msg.id);
          if (msg.error) p.reject(new Error(JSON.stringify(msg.error)));
          else p.resolve(msg.result);
        }
      } else if (msg.method) {
        const list = this.events.get(msg.method) || [];
        for (const fn of list) fn(msg.params);
      }
    });
  }
  send(method, params = {}, timeoutMs = 15000) {
    const id = this.next++;
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error("CDP timeout: " + method));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(t); resolve(v); },
        reject: (e) => { clearTimeout(t); reject(e); },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  on(method, fn) {
    const list = this.events.get(method) || [];
    list.push(fn);
    this.events.set(method, list);
  }
  async evaluate(expression) {
    const r = await this.send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true,
    });
    if (r.exceptionDetails) {
      throw new Error("evaluate exception: " + JSON.stringify(r.exceptionDetails.exception || r.exceptionDetails));
    }
    return r.result ? r.result.value : undefined;
  }
  async waitFor(expression, timeoutMs, msg) {
    const start = Date.now();
    let last;
    while (Date.now() - start < timeoutMs) {
      last = await this.evaluate(expression);
      if (last) return last;
      await delay(50);
    }
    throw new Error((msg || "waitFor timeout") + " last=" + JSON.stringify(last));
  }
}

function killTree(pid) {
  if (!pid) return;
  try {
    if (process.platform === "win32") {
      spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore" });
    } else {
      process.kill(pid, "SIGTERM");
    }
  } catch {}
}

function hashFor(src) {
  return Buffer.from(src, "utf8").toString("base64");
}

function inspectSinks(file) {
  if (!existsSync(file)) throw new Error("missing " + file);
  const text = readFileSync(file, "utf8");
  const lines = text.split(/\r?\n/);
  const assignInner = [];
  const assignOut = [];
  const otherWrite = [];
  lines.forEach((line, i) => {
    const loc = (i + 1) + ":" + line.trim();
    if (/out\.innerHTML\s*=/.test(line)) assignOut.push(loc);
    if (/\.innerHTML\s*=/.test(line)) assignInner.push(loc);
    if (/\.outerHTML\s*=/.test(line) || /\.insertAdjacentHTML\s*\(/.test(line)) otherWrite.push(loc);
  });
  return { file, assignOut, assignInner, otherWrite };
}

async function navigate(cdp, url) {
  const loaded = new Promise((resolve) => {
    const fn = () => resolve();
    cdp.on("Page.loadEventFired", fn);
  });
  await cdp.send("Page.navigate", { url });
  await Promise.race([loaded, delay(10000).then(() => { throw new Error("navigate timeout: " + url); })]);
  await delay(150);
  await cdp.waitFor("document.getElementById('src') && document.getElementById('out') && document.getElementById('status')", 5000, "editor DOM not ready");
}

async function hookExport(cdp) {
  await cdp.evaluate(`(function () {
    if (window.__nsExportHooked) return true;
    window.__nsExportHooked = true;
    window.__nsExports = [];
    var orig = URL.createObjectURL;
    URL.createObjectURL = function (b) {
      try { window.__nsExports.push(b); } catch (e) {}
      return orig.call(URL, b);
    };
    return true;
  })()`);
}

async function exportSvg(cdp) {
  await hookExport(cdp);
  await cdp.evaluate(`(function () { window.__nsExports = []; document.getElementById('export').click(); })()`);
  const result = await cdp.waitFor(
    `(async function () {
      var blobs = window.__nsExports || [];
      if (!blobs.length) return null;
      var text = await blobs[blobs.length - 1].text();
      var doc = new DOMParser().parseFromString(text, "image/svg+xml");
      var err = doc.getElementsByTagName("parsererror")[0];
      var root = doc.documentElement;
      return {
        text: text,
        wellFormed: !err && !!root && (root.localName || "").toLowerCase() === "svg",
        length: text.length
      };
    })()`,
    4000,
    "Export did not produce a blob",
  );
  return result;
}

async function previewState(cdp) {
  return cdp.evaluate(`(function () {
    var out = document.getElementById('out');
    var status = document.getElementById('status');
    var svg = out.querySelector('svg');
    var imgs = out.querySelectorAll('img');
    var scripts = out.querySelectorAll('script');
    var fo = out.querySelectorAll('foreignObject, foreignobject');
    return {
      pwn: window.__pwn,
      pwnType: typeof window.__pwn,
      statusClass: status.className,
      statusText: status.textContent,
      hasSvg: !!svg,
      imgCount: imgs.length,
      scriptCount: scripts.length,
      foreignObjectCount: fo.length,
      text: out.textContent || "",
      markup: out.innerHTML || ""
    };
  })()`);
}

async function main() {
  if (!existsSync(EDITOR_HTML)) {
    throw new Error("missing editor/netscript-editor.html; run npm run build:editor");
  }

  const srcInspect = inspectSinks(SRC_HTML);
  const builtInspect = inspectSinks(EDITOR_HTML);
  for (const ins of [srcInspect, builtInspect]) {
    const short = path.relative(ROOT, ins.file);
    if (ins.assignOut.length) {
      fail("static: " + short + " still assigns out.innerHTML =\n  " + ins.assignOut.join("\n  "));
    } else {
      ok("static: no out.innerHTML = in " + short);
    }
    if (ins.otherWrite.length) {
      fail("static: " + short + " writes outerHTML or insertAdjacentHTML\n  " + ins.otherWrite.join("\n  "));
    } else {
      ok("static: no outerHTML/insertAdjacentHTML writes in " + short);
    }
  }

  const browser = findBrowser();
  console.log("browser: " + browser);
  const profile = mkdtempSync(path.join(tmpdir(), "ns-render-"));
  const dbgPort = await freePort();
  let closing = false;
  const child = spawn(browser, [
    "--headless=new",
    "--disable-gpu",
    "--no-sandbox",
    "--disable-dev-shm-usage",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-extensions",
    "--disable-background-networking",
    "--disable-popup-blocking",
    "--disable-features=Translate,MediaRouter",
    "--remote-debugging-port=" + dbgPort,
    "--remote-allow-origins=*",
    "--user-data-dir=" + profile,
    "--window-size=1400,900",
    "about:blank",
  ], { stdio: ["ignore", "pipe", "pipe"] });

  let stderr = "";
  child.stderr.on("data", (d) => { stderr += d.toString(); if (stderr.length > 8000) stderr = stderr.slice(-4000); });
  child.on("exit", (code, sig) => {
    if (closing) return;
    if (code && code !== 0) console.error("browser exited " + code + " " + (sig || "") + " stderr: " + stderr.slice(-500));
  });

  let serverWrap;
  let ws;
  try {
    await waitForJson("http://127.0.0.1:" + dbgPort + "/json/version", 20000);
    serverWrap = await startServer(EDITOR_DIR);
    const pages = await waitForJson("http://127.0.0.1:" + dbgPort + "/json/list", 5000);
    const target = pages.find((p) => p.type === "page") || pages[0];
    if (!target || !target.webSocketDebuggerUrl) throw new Error("no CDP page target");
    ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      ws.addEventListener("open", resolve);
      ws.addEventListener("error", () => reject(new Error("ws error")));
      setTimeout(() => reject(new Error("ws open timeout")), 10000);
    });
    const cdp = new Cdp(ws);
    await cdp.send("Runtime.enable");
    await cdp.send("Page.enable");
    await cdp.send("Input.enable").catch(() => {});

    // --- inert <img onerror> labels ---
    const xssUrl = serverWrap.url + "/netscript-editor.html?case=render-xss&t=" + Date.now() + "#n=" + hashFor(XSS_SRC);
    await navigate(cdp, xssUrl);
    try {
      await cdp.waitFor(
        `(function () {
          var s = document.getElementById('status');
          return s && s.className.indexOf('ok') !== -1 && document.querySelector('#out svg');
        })()`,
        5000,
        "XSS model did not render",
      );
    } catch (e) {
      const st = await previewState(cdp);
      throw new Error((e && e.message ? e.message : String(e)) + " status=" + JSON.stringify(st));
    }
    const xss = await previewState(cdp);
    if (xss.pwn !== undefined && xss.pwnType !== "undefined") {
      fail("xss: window.__pwn was set (" + JSON.stringify(xss.pwn) + ")");
    } else {
      ok("xss: window.__pwn is undefined");
    }
    if (xss.imgCount !== 0) {
      fail("xss: preview contains " + xss.imgCount + " img element(s)");
    } else {
      ok("xss: preview contains no img element");
    }
    // Callout text is not ellipsized, so the exact payload must appear as text.
    // Rack role and title are uppercased by the renderer.
    const upper = PAYLOAD.toUpperCase();
    if (!xss.text.includes(PAYLOAD)) {
      fail("xss: payload does not appear as literal preview text. text=" + JSON.stringify(xss.text).slice(0, 400));
    } else {
      ok("xss: payload appears as literal preview text (callout)");
    }
    if (!xss.text.includes(upper)) {
      fail("xss: uppercased payload does not appear as literal text (rack/title). text=" + JSON.stringify(xss.text).slice(0, 400));
    } else {
      ok("xss: uppercased payload appears as literal text (rack/title)");
    }
    if (/<[a-zA-Z!?/]/.test(xss.markup) && /<img\b/i.test(xss.markup)) {
      fail("xss: preview markup contains an img start tag");
    }
    const xssExport = await exportSvg(cdp);
    if (!xssExport.wellFormed) {
      fail("xss: Export SVG was not well-formed");
    } else {
      ok("xss: Export SVG is a well-formed SVG document");
    }
    const escaped = "&lt;img src=x onerror=window.__pwn=1&gt;";
    if (!xssExport.text.includes(escaped)) {
      fail("xss: Export SVG is missing the escaped payload");
    } else {
      ok("xss: Export SVG contains the escaped payload as text");
    }

    // --- parse failure keeps last good ---
    const beforeFail = await previewState(cdp);
    await hookExport(cdp);
    await cdp.evaluate(`(function () {
      var NS = window.NetScript;
      window.__nsOrigRender = NS.renderModel;
      NS.renderModel = function () { return "<svg xmlns='http://www.w3.org/2000/svg'><not-closed"; };
      var theme = document.getElementById('theme');
      theme.dispatchEvent(new Event('change'));
    })()`);
    try {
      await cdp.waitFor(
        `(function () {
          var s = document.getElementById('status');
          return s && s.className.indexOf('err') !== -1;
        })()`,
        2500,
        "parse failure did not show error status",
      );
    } catch (e) {
      // On main the innerHTML assignment swallows ill-formed SVG; keep going so later checks still run.
    }
    const afterFail = await previewState(cdp);
    if (afterFail.statusClass.indexOf("err") === -1) {
      fail("parsefail: status was not err (" + afterFail.statusClass + " " + JSON.stringify(afterFail.statusText) + ")");
    } else {
      ok("parsefail: status shows the error (" + afterFail.statusText + ")");
    }
    if (!afterFail.hasSvg) {
      fail("parsefail: previous preview svg was cleared");
    } else if (afterFail.markup !== beforeFail.markup) {
      fail("parsefail: preview markup changed after a failed parse");
    } else {
      ok("parsefail: previous good preview stayed in place");
    }
    const failExport = await exportSvg(cdp);
    if (!failExport.wellFormed) {
      fail("parsefail: Export after failed parse was not well-formed");
    } else if (failExport.text !== xssExport.text) {
      fail("parsefail: Export after failed parse was not the last good SVG");
    } else {
      ok("parsefail: Export still yields the last good well-formed SVG");
    }
    await cdp.evaluate(`(function () {
      if (window.__nsOrigRender) window.NetScript.renderModel = window.__nsOrigRender;
    })()`);

    // --- normal render screenshot (live check); written outside the repo by default via RENDER_SHOT_DIR ---
    const normalUrl = serverWrap.url + "/netscript-editor.html?case=normal&t=" + Date.now();
    await navigate(cdp, normalUrl);
    await cdp.waitFor(
      `(function () {
        var s = document.getElementById('status');
        return s && s.className.indexOf('ok') !== -1 && document.querySelector('#out svg');
      })()`,
      5000,
      "normal three-rack sample did not render",
    );
    await cdp.evaluate(`(function () { var b = document.getElementById('zfit'); if (b) b.click(); })()`);
    await delay(200);
    const shot = await cdp.send("Page.captureScreenshot", { format: "png", fromSurface: true });
    mkdirSync(SHOT_DIR, { recursive: true });
    const shotPath = path.join(SHOT_DIR, "editor-render-normal.png");
    writeFileSync(shotPath, Buffer.from(shot.data, "base64"));
    console.log("wrote " + shotPath);
    ok("live: normal three-rack sample rendered and was photographed");
  } finally {
    try { if (ws) ws.close(); } catch {}
    try { if (serverWrap) serverWrap.server.close(); } catch {}
    closing = true;
    killTree(child.pid);
    await delay(200);
    try { rmSync(profile, { recursive: true, force: true }); } catch {}
  }

  if (!failed) console.log("PASS: all headless editor render checks passed");
  console.log("test-editor-render: " + passed + " pass / " + failed + " fail / 0 skip");
  if (failed) process.exit(1);
}

main().catch((e) => {
  console.error(e && e.stack ? e.stack : e);
  console.log("test-editor-render: " + passed + " pass / " + failed + " fail / 0 skip");
  process.exit(1);
});
