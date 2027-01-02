#!/usr/bin/env node
// Takes a full-page picture of a web page with a headless Chromium, for the
// butler-site panel (Herdr mods cannot embed a web view). Zero dependencies:
// talks to the browser over the DevTools protocol with Node's own WebSocket.
//
//   node shot.mjs <url> <out-prefix> [width] [light|dark] [scale]
//
// Writes <out-prefix>-<time>-<pid>-0.png, -1.png … (strips, top to bottom) and
// <out-prefix>.json, and prints that JSON ({layout, width, height, title, tiles, links}):
// layout is the width asked for, width the picture's, which is larger when a table does
// not fit; links are the page's anchors with their position, so the panel can make them
// clickable.
import { spawn, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';

const [url, out, widthArg, schemeArg, scaleArg] = process.argv.slice(2);
const scheme = schemeArg === 'dark' ? 'dark' : 'light';
if (!url || !out) {
  console.error('usage: shot.mjs <url> <out-prefix> [width] [light|dark] [scale]');
  process.exit(2);
}
const width = Math.max(480, Math.min(1600, Number(widthArg) || 1000));
// Pixels per page pixel: 2 keeps text sharp on dense screens and zoomed windows.
const scale = Math.max(1, Math.min(3, Number(scaleArg) || 2));
const MAX_HEIGHT = 16000;
const MAX_WIDTH = 2400;
const TILE = 2000;
// Two tabs can show, or be taking, a picture of the same page: strips are removed
// only once no tab can still need them (the panel takes a new one every 30 minutes).
const KEEP_MS = 2 * 60 * 60 * 1000;

function findBrowser() {
  const names = process.env.BUTLER_SITE_BROWSER ? [process.env.BUTLER_SITE_BROWSER]
    : ['chromium', 'chromium-browser', 'google-chrome', 'google-chrome-stable',
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome']; // macOS puts no command on PATH
  for (const name of names) {
    try {
      return execFileSync('sh', ['-c', 'command -v "$1"', 'sh', name], { encoding: 'utf8' }).trim();
    } catch { /* try the next one */ }
  }
  throw new Error('no Chromium or Chrome found (set BUTLER_SITE_BROWSER)');
}

// A snap-packaged Chromium cannot write to /tmp or hidden folders, only to its own.
function profileDir(browser) {
  let real = browser;
  try { real = realpathSync(browser); } catch { /* keep the name */ }
  const snap = browser.startsWith('/snap/') || real.includes('snap');
  const base = snap ? join(homedir(), 'snap', 'chromium', 'common') : tmpdir();
  mkdirSync(base, { recursive: true });
  // Profiles left by captures that were killed outright; a live one is under a minute old.
  for (const name of readdirSync(base)) {
    if (!/^butler-site-\w{6}$/.test(name)) continue;
    try {
      if (Date.now() - statSync(join(base, name)).mtimeMs > KEEP_MS) rmSync(join(base, name), { recursive: true, force: true });
    } catch { /* someone else's, or already gone */ }
  }
  return mkdtempSync(join(base, 'butler-site-'));
}

const browser = findBrowser();
const profile = profileDir(browser);
// The unused debugging pipe ties the browser to this script: it closes when the script
// ends, however it ends, and the browser quits with it.
const child = spawn(browser, ['--headless=new', '--remote-debugging-port=0', '--remote-debugging-pipe', `--user-data-dir=${profile}`,
  '--hide-scrollbars', '--no-first-run', '--disable-extensions', 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'], detached: true });

// Stops the browser and its helpers (they share its process group), then removes
// the throwaway profile once they have stopped writing to it.
const gone = new Promise((resolve) => child.on('exit', resolve));
let finishing = null;
// Once only: stopping the browser also fails whatever was waiting on it, which ends here too.
const finish = (code) => (finishing ??= stop(code));
async function stop(code) {
  try { process.kill(-child.pid, 'SIGTERM'); } catch { /* already gone */ }
  await Promise.race([gone, new Promise((r) => setTimeout(r, 2000))]);
  try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ }
  for (let i = 0; i < 10; i++) {
    await new Promise((r) => setTimeout(r, 150));
    try { rmSync(profile, { recursive: true, force: true }); } catch { continue; }
    if (!existsSync(profile)) break;
  }
  process.exit(code);
}
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => finish(1));
const timer = setTimeout(() => { console.error('timed out'); finish(1); }, 45000);

const endpoint = await new Promise((resolve, reject) => {
  let text = '';
  child.stderr.on('data', (chunk) => {
    text += chunk;
    const m = text.match(/DevTools listening on (ws:\/\/\S+)/);
    if (m) resolve(m[1]);
  });
  child.on('exit', (code) => reject(new Error(`browser exited (${code})`)));
  child.on('error', reject);
}).catch((e) => { console.error(String(e.message || e)); return finish(1); });

try {
  const port = new URL(endpoint).port;
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  const page = targets.find((t) => t.type === 'page');
  if (!page) throw new Error('no page target');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = () => reject(new Error('devtools socket failed')); });

  let next = 0;
  const waiting = new Map();
  const events = new Map();
  ws.onmessage = (m) => {
    const msg = JSON.parse(m.data);
    if (msg.id && waiting.has(msg.id)) {
      const { resolve, reject } = waiting.get(msg.id);
      waiting.delete(msg.id);
      if (msg.error) reject(new Error(msg.error.message)); else resolve(msg.result);
    } else if (msg.method && events.has(msg.method)) {
      events.get(msg.method)(msg.params);
      events.delete(msg.method);
    }
  };
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++next;
    waiting.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
  const once = (method) => new Promise((resolve) => events.set(method, resolve));

  await send('Page.enable');
  await send('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: scale, mobile: false });
  // The site follows the system's light or dark preference: give it the app's.
  await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: scheme }] });
  const loaded = once('Page.loadEventFired');
  const nav = await send('Page.navigate', { url });
  if (nav.errorText) throw new Error(nav.errorText);
  await loaded;

  // Open every collapsed section and let wide tables out of their sideways scrollers
  // (a picture can be neither clicked open nor scrolled), let fonts and charts settle,
  // then list the links.
  const info = await send('Runtime.evaluate', {
    awaitPromise: true,
    returnByValue: true,
    expression: `(async () => {
      document.querySelectorAll('details').forEach((d) => { d.open = true; });
      document.querySelectorAll('body *').forEach((e) => {
        if (e.scrollWidth > e.clientWidth && /auto|scroll/.test(getComputedStyle(e).overflowX)) e.style.overflow = 'visible';
      });
      try { await document.fonts.ready; } catch {}
      await new Promise((r) => setTimeout(r, 700));
      const links = [...document.querySelectorAll('a[href]')].map((a) => {
        const b = a.getBoundingClientRect();
        return { href: a.href, text: (a.textContent || '').trim().slice(0, 60),
          x: Math.round(b.left + scrollX), y: Math.round(b.top + scrollY), w: Math.round(b.width), h: Math.round(b.height) };
      }).filter((l) => l.w > 0 && l.h > 0 && /^https?:/.test(l.href));
      return { title: document.title, width: Math.ceil(document.documentElement.scrollWidth),
        height: Math.ceil(document.documentElement.scrollHeight), links };
    })()`,
  });
  if (info.exceptionDetails) throw new Error(info.exceptionDetails.text || 'page script failed');
  const { title, links } = info.result.value;
  const full = Math.max(width, Math.min(MAX_WIDTH, info.result.value.width));
  const height = Math.max(200, Math.min(MAX_HEIGHT, info.result.value.height));

  // In strips, so no single picture is taller than a graphics card accepts.
  mkdirSync(dirname(out), { recursive: true });
  const tiles = [];
  const stamp = Date.now();
  const own = `${stamp}-${process.pid}`;
  for (let y = 0; y < height; y += TILE) {
    const h = Math.min(TILE, height - y);
    const shot = await send('Page.captureScreenshot', {
      format: 'png', captureBeyondViewport: true, clip: { x: 0, y, width: full, height: h, scale: 1 },
    });
    const file = `${out}-${own}-${tiles.length}.png`;
    // Written aside and renamed, so the panel never loads half a picture.
    writeFileSync(`${file}.tmp`, Buffer.from(shot.data, 'base64'));
    renameSync(`${file}.tmp`, file);
    tiles.push({ file, y, h });
  }
  const record = JSON.stringify({ url, at: stamp, scheme, layout: width, width: full, height, title, tiles, links: links.filter((l) => l.y < height && l.x < full) });
  // Kept beside the strips so the panel can show the last picture at once next time.
  writeFileSync(`${out}-${own}.json.tmp`, record);
  renameSync(`${out}-${own}.json.tmp`, `${out}.json`);
  for (const name of readdirSync(dirname(out))) {
    if (!name.startsWith(`${basename(out)}-`)) continue;
    const taken = name.slice(basename(out).length + 1).match(/^(\d+)(?:-\d+)+(?:\.png|\.png\.tmp|\.json\.tmp)$/)?.[1];
    if (taken && stamp - Number(taken) > KEEP_MS) rmSync(join(dirname(out), name), { force: true });
  }
  console.log(record);
  clearTimeout(timer);
  await finish(0);
} catch (e) {
  console.error(String(e.message || e));
  clearTimeout(timer);
  await finish(1);
}
