// check-sites.mjs - the PRE-PUBLISH site check (TJ 2026-12-02: "before we publish we should test all of the recommended
// sites ... the testing harness should be wired for it so all publishes can do so").
//
// Runs against the debug Chrome from launch-chrome.ps1 (CDP 9224) with the build to publish loaded:
//   powershell -ExecutionPolicy Bypass -File _tools\launch-chrome.ps1 -Build Release -Url about:blank
//   node _tools/check-sites.mjs [--only youtube,bing] [--wait 25]
//   powershell -ExecutionPolicy Bypass -File _tools\stop-chrome.ps1
// Exit code 0 = every site passed; 1 = a site failed (the publish must not go out); 2 = harness error.
//
// The sites come from Anaglyphohol/Services/RecommendedSite.cs (the list the toolbar shows; their images and videos are
// 3D by default), so the check cannot drift from the product.
//
// Per site, two loads of the same URL:
//   OFF: Anaglyphohol disabled (chrome.developerPrivate via chrome://extensions) - the page's own layout.
//   ON:  Anaglyphohol enabled.
// Checks (each one a way a release has broken or could break a site):
//   - layout: visible media (img / video >= 100 x 100 px in the viewport-wide page) with the extension ON must not fall
//     below 80% of OFF. Store 4.0.0 forced position:relative on YouTube's absolutely positioned thumbnail box: every
//     thumbnail collapsed to 0 px and vanished (fixed 4.0.1). Counted, not matched element-by-element: these pages
//     serve different ads / recommendations on every load.
//   - 3D ran: at least one media element reached anaglyphohol-state="anaglyph" (sites with 3D off would show 0), and at
//     least 80% of the converted elements are still visible (>= 100 x 100): with the 4.0.0 bug EVERY converted thumbnail
//     collapsed, while the page-wide count above only dropped 26 -> 19 (red-check 2026-12-02).
//   - overlays: every overlay canvas sits on its media element (max edge delta <= 1 px) and is not collapsed (> 2 px).
//   - leaks: no request to the PAGE's origin for an Anaglyphohol asset name (a relative src resolved against the host
//     page tells the site the extension is installed, and 404s).
//   - errors: no uncaught exception from the extension's content script.
// Screenshots: _tools/_shots/sites-<name>-<off|on>.png. Results: _tools/_shots/sites-<timestamp>.json.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const tools = path.dirname(fileURLToPath(import.meta.url));
const port = process.env.CDP_PORT || 9224;
const args = process.argv.slice(2);
const opt = (name, def) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : def; };
const only = opt('--only', '').toLowerCase().split(',').filter(Boolean);
const waitSec = Number(opt('--wait', '25'));
const shots = path.join(tools, '_shots');
fs.mkdirSync(shots, { recursive: true });

// ---- the recommended sites, from the product source
const siteSrc = fs.readFileSync(path.join(tools, '..', 'Anaglyphohol', 'Services', 'RecommendedSite.cs'), 'utf8');
let sites = [...siteSrc.matchAll(/new RecommendedSite\("([^"]+)",\s*"([^"]+)",\s*"([^"]+)"\)/g)].map(m => ({ title: m[1], key: path.basename(m[2], '.png'), url: m[3] }));
// A recommended URL that shows no media to a fresh, signed-out profile cannot test anything: YouTube's home page now shows
// only "Try searching to get started" without a watch history (MEASURED 2026-12-12: 0 media with the extension OFF too).
// Such a site is checked on a page of the same site that always has its media (the extension's own link is unchanged).
const testUrl = { youtube: 'https://www.youtube.com/results?search_query=3d+anaglyph' };
for (const s of sites) if (testUrl[s.key]) s.url = testUrl[s.key];
if (only.length) sites = sites.filter(s => only.includes(s.key));
if (!sites.length) { console.error('no sites parsed from RecommendedSite.cs'); process.exit(2); }
const assetNames = fs.readdirSync(path.join(tools, '..', 'Anaglyphohol', 'wwwroot')).filter(f => /\.(png|jpg|svg)$/i.test(f))
    .concat(fs.readdirSync(path.join(tools, '..', 'Anaglyphohol', 'wwwroot', 'sites')).map(f => 'sites/' + f));

// ---- CDP plumbing
async function connect(wsUrl) {
    const ws = new WebSocket(wsUrl);
    await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
    let id = 0; const pending = new Map(); const listeners = [];
    ws.onmessage = e => {
        const m = JSON.parse(e.data);
        if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
        else for (const l of listeners) l(m);
    };
    return {
        call: (method, params = {}, sessionId) => new Promise(r => { const i = ++id; pending.set(i, r); ws.send(JSON.stringify({ id: i, method, params, sessionId })); }),
        on: f => listeners.push(f),
        close: () => ws.close(),
    };
}
const browser = await connect((await (await fetch(`http://localhost:${port}/json/version`)).json()).webSocketDebuggerUrl);

async function withExtensionsPage(fn) {
    const { result: { targetId } } = await browser.call('Target.createTarget', { url: 'chrome://extensions' });
    const { result: { sessionId } } = await browser.call('Target.attachToTarget', { targetId, flatten: true });
    await new Promise(r => setTimeout(r, 800));
    const ev = async expr => (await browser.call('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }, sessionId)).result?.result?.value;
    try { return await fn(ev); } finally { await browser.call('Target.closeTarget', { targetId }); }
}
// the Anaglyphohol copy that is enabled now = the build under test (launch-chrome.ps1 loads it; disable any other copy)
const ext = await withExtensionsPage(ev => ev(`new Promise(res => chrome.developerPrivate.getExtensionsInfo({ includeDisabled: true }, l => res(l.filter(e => /anaglyphohol/i.test(e.name)).map(e => ({ id: e.id, version: e.version, state: e.state, path: e.prettifiedPath })))))`));
const active = ext.filter(e => e.state === 'ENABLED');
if (active.length !== 1) { console.error('need exactly ONE enabled Anaglyphohol in the debug profile, found: ' + JSON.stringify(ext)); process.exit(2); }
const target = active[0];
console.log(`testing Anaglyphohol ${target.version} (${target.path}) on ${sites.length} site(s)`);
const setEnabled = on => withExtensionsPage(ev => ev(`new Promise(res => chrome.management.setEnabled(${JSON.stringify(target.id)}, ${on}, () => res(chrome.runtime.lastError?.message || 'ok')))`));

// ---- one load of one site
const MEASURE = `(() => {
  const vis = e => { const r = e.getBoundingClientRect(); return r.width >= 100 && r.height >= 100; };
  const media = [...document.querySelectorAll('img, video')];
  const visible = media.filter(vis);
  const converted = media.filter(m => { const c = m.nextElementSibling; return c && c.classList.contains('custom-media-overlay-canvas') && getComputedStyle(c).display !== 'none' && (m.tagName === 'VIDEO' || m.getAttribute('anaglyphohol-state') === 'anaglyph'); });
  const overlays = [...document.querySelectorAll('canvas.custom-media-overlay-canvas')].map(c => {
    const m = c.previousElementSibling, a = m ? m.getBoundingClientRect() : null, b = c.getBoundingClientRect();
    const shown = getComputedStyle(c).display !== 'none';
    // an overlay on media the PAGE keeps at 0 x 0 (YouTube's idle hover-preview player) is correctly 0 x 0: only an
    // overlay on VISIBLE media counts as collapsed (media we collapse shows up in the visible-media count instead)
    return { shown, h: a && a.width >= 100 && a.height >= 100 ? b.height : Infinity, delta: a ? Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y), Math.abs(a.width - b.width), Math.abs(a.height - b.height)) : null };
  }).filter(o => o.shown);
  return {
    visibleMedia: visible.length,
    visibleImages: visible.filter(e => e.tagName === 'IMG').length,
    visibleVideos: visible.filter(e => e.tagName === 'VIDEO').length,
    // converted = media with a SHOWN overlay next to it (images also get state "anaglyph"; videos do not carry that state:
    // Tubi's live video rendered 3D with state null, 2026-12-02)
    anaglyph: converted.length,
    // converted media the page still shows: a converted element we collapse drops out of this
    anaglyphVisible: converted.filter(vis).length,
    failed: document.querySelectorAll('[anaglyphohol-state="failed"]').length,
    overlays: overlays.length,
    misplaced: overlays.filter(o => o.delta === null || o.delta > 1).length,
    collapsed: overlays.filter(o => o.h <= 2).length,
    toolbar: !!document.querySelector('[anaglyphohol-ui]'),
  };
})()`;

async function load(site, mode) {
    const { result: { targetId } } = await browser.call('Target.createTarget', { url: 'about:blank' });
    const { result: { sessionId } } = await browser.call('Target.attachToTarget', { targetId, flatten: true });
    const pageOrigin = new URL(site.url).origin;
    const leaks = [], exceptions = [];
    browser.on(m => {
        if (m.sessionId !== sessionId) return;
        if (m.method === 'Network.requestWillBeSent') {
            const u = m.params.request.url;
            if ((u.startsWith(pageOrigin) || u.startsWith('chrome-extension://invalid')) && assetNames.some(a => u.split('?')[0].endsWith('/' + a))) leaks.push(u);
        }
        if (m.method === 'Runtime.exceptionThrown') {
            const d = m.params.exceptionDetails; const text = (d.exception?.description || d.text || '');
            if (/anaglyphohol|chrome-extension:\/\//i.test(text + (d.url || ''))) exceptions.push(text.slice(0, 300));
        }
    });
    await browser.call('Network.enable', {}, sessionId);
    await browser.call('Runtime.enable', {}, sessionId);
    await browser.call('Emulation.setDeviceMetricsOverride', { width: 1600, height: 1000, deviceScaleFactor: 1, mobile: false }, sessionId);
    await browser.call('Page.navigate', { url: site.url }, sessionId);
    await new Promise(r => setTimeout(r, waitSec * 1000));
    const ev = async expr => (await browser.call('Runtime.evaluate', { expression: expr, returnByValue: true }, sessionId)).result?.result?.value;
    const measure = await ev(MEASURE);
    const shot = await browser.call('Page.captureScreenshot', { format: 'png' }, sessionId);
    const file = path.join(shots, `sites-${site.key}-${mode}.png`);
    if (shot.result?.data) fs.writeFileSync(file, Buffer.from(shot.result.data, 'base64'));
    await browser.call('Target.closeTarget', { targetId });
    return { ...measure, leaks, exceptions, shot: file };
}

// ---- run
const results = [];
let failedSites = 0;
for (const site of sites) {
    await setEnabled(false);
    const off = await load(site, 'off');
    await setEnabled(true);
    const on = await load(site, 'on');
    const problems = [];
    if (off.visibleMedia >= 3 && on.visibleMedia < Math.ceil(off.visibleMedia * 0.8)) problems.push(`layout: visible media ${on.visibleMedia} with 3D vs ${off.visibleMedia} without`);
    if (on.anaglyph === 0) problems.push('3D did not run (no image reached state "anaglyph", no video has an overlay)');
    else if (on.anaglyphVisible < Math.ceil(on.anaglyph * 0.8)) problems.push(`converted media hidden: ${on.anaglyph - on.anaglyphVisible} of ${on.anaglyph} converted elements are no longer visible`);
    if (on.misplaced) problems.push(`${on.misplaced} overlay(s) not on their media`);
    if (on.collapsed) problems.push(`${on.collapsed} collapsed overlay(s)`);
    if (on.leaks.length) problems.push(`page-origin asset requests: ${[...new Set(on.leaks)].slice(0, 3).join(', ')}`);
    if (on.exceptions.length) problems.push(`exceptions: ${on.exceptions.slice(0, 2).join(' | ')}`);
    if (!on.toolbar) problems.push('no toolbar');
    const pass = problems.length === 0;
    if (!pass) failedSites++;
    results.push({ site: site.title, url: site.url, pass, problems, off, on });
    console.log(`${pass ? 'PASS' : 'FAIL'} ${site.title}: media off/on ${off.visibleMedia}/${on.visibleMedia}, 3D ${on.anaglyph} (visible ${on.anaglyphVisible}, failed ${on.failed}), overlays ${on.overlays}` + (pass ? '' : `\n     ${problems.join('\n     ')}`));
}
await setEnabled(true);
const out = path.join(shots, `sites-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
fs.writeFileSync(out, JSON.stringify({ extension: target, sites: results }, null, 1));
console.log(`RESULT: ${failedSites === 0 ? 'PASS' : `FAIL (${failedSites} of ${sites.length} sites)`}  ${out}`);
browser.close();
process.exit(failedSites === 0 ? 0 : 1);
