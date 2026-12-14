// Renders every docs/diagrams/src/*.mmd to docs/diagrams/{svg,png}/ with a pinned Mermaid in local headless Chromium.
// No diagram web service is used. Usage (from this folder): npm ci && npm run render [-- D01 D07 ...]
// Chromium: STRATA_CHROMIUM=<path to chrome executable>, else the newest Playwright-managed Chromium found locally.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const require = createRequire(import.meta.url);
const mermaidJs = require.resolve('mermaid/dist/mermaid.min.js');
const mermaidVersion = JSON.parse(readFileSync(join(dirname(mermaidJs), '..', 'package.json'), 'utf8')).version;

function findChromium() {
  if (process.env.STRATA_CHROMIUM) return process.env.STRATA_CHROMIUM;
  const caches = [
    process.env.PLAYWRIGHT_BROWSERS_PATH,
    process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'ms-playwright'),
    join(homedir(), '.cache', 'ms-playwright'),
    join(homedir(), 'Library', 'Caches', 'ms-playwright'),
  ].filter(Boolean);
  for (const cache of caches) {
    if (!existsSync(cache)) continue;
    const dirs = readdirSync(cache).filter((d) => /^chromium-\d+$/.test(d)).sort((a, b) => Number(b.split('-')[1]) - Number(a.split('-')[1]));
    for (const d of dirs) {
      for (const exe of ['chrome-win64/chrome.exe', 'chrome-win/chrome.exe', 'chrome-linux/chrome', 'chrome-linux64/chrome', 'chrome-mac/Chromium.app/Contents/MacOS/Chromium']) {
        const p = join(cache, d, exe);
        if (existsSync(p)) return p;
      }
    }
  }
  throw new Error('No Chromium found. Set STRATA_CHROMIUM to a Chrome/Chromium executable.');
}

const only = new Set(process.argv.slice(2));
const sources = readdirSync(join(root, 'src')).filter((f) => f.endsWith('.mmd')).sort()
  .filter((f) => only.size === 0 || only.has(f.split('-')[0]));
for (const d of ['svg', 'png']) mkdirSync(join(root, d), { recursive: true });

const browser = await chromium.launch({ executablePath: findChromium(), headless: true });
async function freshPage() {
  // One page per diagram: Mermaid keeps render state between calls, which changed ids and layout.
  const page = await browser.newPage({ viewport: { width: 1600, height: 1200 }, deviceScaleFactor: 2 });
  await page.setContent('<!doctype html><html><body style="margin:0;background:#fff"><div id="out"></div></body></html>');
  await page.addScriptTag({ path: mermaidJs });
  await page.evaluate(() => {
    // @ts-ignore mermaid is a page global
    mermaid.initialize({
      startOnLoad: false,
      theme: 'neutral',
      securityLevel: 'loose',
      handDrawnSeed: 1, // fixed seed: shape paths are otherwise randomized on every render
      fontFamily: 'Arial, Helvetica, sans-serif',
      htmlLabels: false,
      flowchart: { htmlLabels: false, curve: 'basis', padding: 12 },
      sequence: { mirrorActors: false, showSequenceNumbers: false, wrap: true },
      er: { layoutDirection: 'TB' },
    });
  });
  return page;
}

let failed = 0;
for (const file of sources) {
  const name = file.replace(/\.mmd$/, '');
  const text = readFileSync(join(root, 'src', file), 'utf8');
  const page = await freshPage();
  try {
    const svg = await page.evaluate(async ({ id, text }) => {
      // @ts-ignore mermaid is a page global
      const { svg } = await mermaid.render(id, text);
      document.getElementById('out').innerHTML = svg;
      return svg;
    }, { id: `d${name.replace(/[^a-zA-Z0-9]/g, '')}`, text });
    writeFileSync(join(root, 'svg', `${name}.svg`), `<!-- Generated from src/${file} by render/render.mjs (Mermaid ${mermaidVersion}). Do not edit. -->\n${svg}\n`);
    const el = await page.$('#out svg');
    const box = await el.boundingBox();
    await page.setViewportSize({ width: Math.max(800, Math.ceil(box.width) + 40), height: Math.max(600, Math.ceil(box.height) + 40) });
    await el.screenshot({ path: join(root, 'png', `${name}.png`), omitBackground: false });
    await page.close();
    console.log(`ok   ${name}  ${Math.round(box.width)}x${Math.round(box.height)} px`);
  } catch (err) {
    failed++;
    console.log(`FAIL ${name}: ${err.message.split("\n").slice(0, 4).join(" | ")}`);
  }
}
await browser.close();
console.log(`# rendered ${sources.length - failed}/${sources.length} with Mermaid ${mermaidVersion}`);
process.exit(failed ? 1 : 0);
