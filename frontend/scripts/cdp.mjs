// Minimal Chrome DevTools Protocol driver (no dependencies): launch headless Chrome on a
// throwaway profile, subscribe to console/exceptions, evaluate, screenshot, emulate viewports.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

export const CHROME_CANDIDATES = [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
];

export function findChrome() {
  for (const p of CHROME_CANDIDATES) if (fs.existsSync(p)) return p;
  throw new Error('No Chrome/Edge binary found');
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function launch({ width = 1280, height = 900 } = {}) {
  const exe = findChrome();
  const profile = path.join(os.tmpdir(), `vb-gate-${process.pid}-${Date.now()}`);
  fs.mkdirSync(profile, { recursive: true });
  const args = [
    '--headless=new',
    '--remote-debugging-port=0',
    `--user-data-dir=${profile}`,
    '--remote-allow-origins=*',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    '--disable-background-networking',
    '--disable-sync',
    '--mute-audio',
    `--window-size=${width},${height}`,
    'about:blank',
  ];
  const child = spawn(exe, args, { stdio: 'ignore' });
  let port = null;
  for (let i = 0; i < 120; i++) {
    const f = path.join(profile, 'DevToolsActivePort');
    if (fs.existsSync(f)) {
      try {
        const lines = fs.readFileSync(f, 'utf8').trim().split(/\r?\n/);
        if (lines[0] && Number(lines[0]) > 0) {
          port = Number(lines[0]);
          break;
        }
      } catch {
        /* Chrome is still writing the file — retry on the next tick */
      }
    }
    await sleep(150);
  }
  if (!port) {
    try { child.kill(); } catch {}
    throw new Error('Chrome did not expose a DevTools port');
  }
  // find the page target
  let wsUrl = null;
  for (let i = 0; i < 40; i++) {
    const list = await fetch(`http://127.0.0.1:${port}/json/list`).then((r) => r.json()).catch(() => []);
    const page = list.find((t) => t.type === 'page');
    if (page?.webSocketDebuggerUrl) {
      wsUrl = page.webSocketDebuggerUrl;
      break;
    }
    await sleep(150);
  }
  if (!wsUrl) {
    try { child.kill(); } catch {}
    throw new Error('No page target found');
  }
  const cdp = new Cdp(wsUrl);
  await cdp.open();
  await cdp.send('Runtime.enable');
  await cdp.send('Log.enable');
  await cdp.send('Page.enable');
  await cdp.send('Network.enable');
  cdp.errors = [];
  cdp.consoleErrors = [];
  cdp.consoleAll = [];
  cdp.on('Runtime.exceptionThrown', (p) => {
    const d = p.exceptionDetails;
    cdp.errors.push(`${d?.exception?.description ?? d?.text ?? 'exception'} @${d?.url ?? ''}:${d?.lineNumber ?? ''}`);
  });
  cdp.on('Log.entryAdded', (p) => {
    const e = p.entry;
    if (!e) return;
    if (e.level === 'error') cdp.consoleErrors.push(`${e.text} ${e.url ?? ''}`.trim());
    cdp.consoleAll.push(`[${e.level}] ${e.text}`);
  });
  cdp.on('Runtime.consoleAPICalled', (p) => {
    const text = (p.args ?? []).map((a) => a.value ?? a.description ?? '').join(' ');
    if (p.type === 'error') cdp.consoleErrors.push(text);
    cdp.consoleAll.push(`[console.${p.type}] ${text}`);
  });
  cdp.child = child;
  cdp.profile = profile;
  cdp.port = port;
  return cdp;
}

export class Cdp {
  constructor(url) {
    this.url = url;
    this.nextId = 1;
    this.pending = new Map();
    this.handlers = new Map();
    this.ws = null;
  }
  open() {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(this.url);
      this.ws = ws;
      const timer = setTimeout(() => reject(new Error('WS connect timeout')), 15000);
      ws.addEventListener('open', () => {
        clearTimeout(timer);
        resolve();
      });
      ws.addEventListener('error', (e) => {
        clearTimeout(timer);
        reject(new Error(`WS error: ${e?.message ?? 'unknown'}`));
      });
      ws.addEventListener('message', (ev) => {
        let msg;
        try { msg = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString('utf8')); } catch { return; }
        if (msg.id && this.pending.has(msg.id)) {
          const { resolve, reject } = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          if (msg.error) reject(new Error(`${msg.error.message} (${JSON.stringify(msg.error.data ?? '')})`));
          else resolve(msg.result);
        } else if (msg.method) {
          for (const fn of this.handlers.get(msg.method) ?? []) {
            try { fn(msg.params); } catch {}
          }
        }
      });
    });
  }
  on(method, fn) {
    if (!this.handlers.has(method)) this.handlers.set(method, []);
    this.handlers.get(method).push(fn);
  }
  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
      setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`CDP timeout: ${method}`));
        }
      }, 60000);
    });
  }
  async eval(expression, awaitPromise = true) {
    const r = await this.send('Runtime.evaluate', { expression, awaitPromise, returnByValue: true, userGesture: true });
    if (r.exceptionDetails) {
      throw new Error(`eval threw: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`);
    }
    return r.result?.value;
  }
  async json(expression) {
    const code = `Promise.resolve(${expression}).then(v => JSON.stringify(v === undefined ? null : v))`;
    const s = await this.eval(code, true);
    return s === undefined ? undefined : JSON.parse(s);
  }
  async navigate(url, timeoutMs = 45000) {
    await this.send('Page.navigate', { url });
    const t0 = Date.now();
    for (;;) {
      const ready = await this.eval('document.readyState', false).catch(() => null);
      const href = await this.eval('location.href', false).catch(() => '');
      if (ready === 'complete' && href && href !== 'about:blank') return;
      if (Date.now() - t0 > timeoutMs) throw new Error(`navigate timeout: ${url}`);
      await sleep(150);
    }
  }
  async waitFor(expr, timeoutMs = 30000, label = '') {
    const t0 = Date.now();
    for (;;) {
      let v;
      try { v = await this.eval(`(() => { try { return !!(${expr}); } catch (e) { return false; } })()`, false); } catch { v = false; }
      if (v) return true;
      if (Date.now() - t0 > timeoutMs) throw new Error(`waitFor timeout (${timeoutMs}ms) ${label}: ${expr}`);
      await sleep(200);
    }
  }
  async viewport(width, height, mobile = false) {
    await this.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile });
    const w = await this.eval('window.innerWidth', false);
    if (w !== width) throw new Error(`viewport override failed: asked ${width}, got ${w}`);
  }
  async screenshot(outPath, opts = {}) {
    const r = await this.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: !!opts.full, ...(opts.clip ? { clip: { ...opts.clip, scale: 1 } } : {}) });
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, Buffer.from(r.data, 'base64'));
    return outPath;
  }
  async click(selector) {
    const ok = await this.eval(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return false; el.scrollIntoView({block:'center'}); el.click(); return true; })()`, false);
    if (!ok) throw new Error(`click: selector not found ${selector}`);
  }
  async close() {
    try { this.ws?.close(); } catch {}
    try { this.child?.kill(); } catch {}
    await sleep(300);
    try { fs.rmSync(this.profile, { recursive: true, force: true }); } catch {}
  }
}
