import { test } from '@e2e-dev/web';
import type { Browser } from '@e2e-dev/web';
import { expect } from 'e2e';
import { readFile, readdir, stat } from 'node:fs/promises';
import JSZip from 'jszip';
import sharp from 'sharp';

const slide = (id: string, extra: Record<string, any> = {}) => ({ id, layout: 'no-device', screenshot: '', label: { en: 'FEATURE' }, headline: { en: id }, ...extra });
const project = (extra: Record<string, any> = {}) => ({ schemaVersion: 2, appName: 'Fork Sync', themeId: 'clean-light', connectedCanvas: true, locales: ['en'], locale: 'en', device: 'iphone', orientation: 'portrait', slidesByDevice: { iphone: [slide('One')] }, ...extra });
async function mock(browser: Browser, initial: any) {
  const store = { state: initial };
  await browser.route('**/api/project', async route => {
    if (route.request.method === 'POST') store.state = JSON.parse(route.request.postData!);
    await route.fulfill({ json: { ok: true, state: store.state }, headers: { etag: '"mock"' } });
  });
  return store;
}
async function eventually(check: () => unknown | Promise<unknown>) {
  const deadline = Date.now() + 10000;
  for (;;) { try { await check(); return; } catch(e) { if (Date.now() > deadline) throw e; await new Promise(r => setTimeout(r, 100)); } }
}
async function zipFrom(path: string) {
  const files = (await readdir('.e2e/artifacts', { recursive: true })).filter(f => f.endsWith(path));
  const matches = await Promise.all(files.map(async f => ({ f, at: (await stat(`.e2e/artifacts/${f}`)).mtimeMs })));
  matches.sort((a,b) => b.at-a.at);
  return JSZip.loadAsync(await readFile(`.e2e/artifacts/${matches[0].f}`));
}
test('fork palette edits survive schema v3 autosave and reload', async ({ app, browser, screen }) => {
  const store = await mock(browser, project({ themeColors: { 'clean-light': { bg: '#123456', accent: '#abcdef' } } }));
  await app.open('/');
  await screen.getByRole('button', 'Theme colors', { exact: true }).tap();
  await expect(screen.getByRole('textbox', 'Background hex color', { exact: true })).toHaveValue('#123456');
  await screen.getByRole('textbox', 'Background hex color', { exact: true }).fill('#654321');
  await eventually(() => expect(store.state.themeColors['clean-light'].bg).toBe('#654321'));
  await browser.reload();
  await screen.getByRole('button', 'Theme colors', { exact: true }).tap();
  await expect(screen.getByRole('textbox', 'Background hex color', { exact: true })).toHaveValue('#654321');
  await expect(store.state.schemaVersion).toBe(3);
});
test('legacy per-screen Duo faces retain separate export dimensions and reload', async ({ app, browser, screen }) => {
  const store = await mock(browser, project({ device: 'iphone-duo', slidesByDevice: { 'iphone-duo': [slide('Open', { duoFace: 'inner' }), slide('Closed', { duoFace: 'outer' })] } }));
  await app.open('/');
  const download = await browser.waitForDownload(() => screen.getByRole('button', 'Export bundle', { exact: true }).tap(), { timeout: 120000 });
  const zip = await zipFrom(download.path);
  await expect(Object.keys(zip.files).filter(f => f.endsWith('.png')).sort()).toEqual([
    'ios/iphone-duo/1398x2034/en/02-no-device.png', 'ios/iphone-duo/2007x2853/en/01-no-device.png',
  ]);
  await browser.reload();
  await expect(screen.getByRole('combobox', 'iPhone Duo display', { exact: true })).toContainText('Open');
  await expect(store.state.slidesByDevice['iphone-duo'].map((s: any) => s.duoFace)).toEqual(['inner', 'outer']);
});
test('multi-device export uses each deck and preserves exact target sizes', async ({ app, browser, screen }) => {
  const icon = 'data:image/png;base64,' + (await sharp({ create: { width: 64, height: 64, channels: 3, background: '#ff5500' } }).png().toBuffer()).toString('base64');
  await mock(browser, project({ appIcon: icon, slidesByDevice: { iphone: [slide('Phone')], 'feature-graphic': [slide('Banner', { layout: 'feature-graphic' })] } }));
  await app.open('/');
  await screen.getByRole('button', 'Choose devices to export', { exact: true }).tap();
  await screen.getByRole('menuitemcheckbox', 'Feature Graphic', { exact: true }).tap();
  const download = await browser.waitForDownload(() => screen.getByRole('menuitem', 'Export 2 devices', { exact: true }).tap(), { timeout: 120000 });
  const zip = await zipFrom(download.path);
  const pngs = Object.values(zip.files).filter(f => f.name.endsWith('.png'));
  await expect(pngs.length).toBe(5);
  await expect(pngs.filter(f => f.name.startsWith('ios/iphone/'))).toHaveLength(4);
  const banner = pngs.find(f => f.name.startsWith('android/feature-graphic/'))!;
  const bytes = await banner.async('nodebuffer');
  await expect([bytes.readUInt32BE(16), bytes.readUInt32BE(20)]).toEqual([1024, 500]);
});


test('legacy device geometry and Duo face swaps preserve existing placements', async () => {
  const { getSlideGeometry, withDuoFace } = await import('../src/lib/layouts');
  const { canvasSize } = await import('../src/lib/devices');
  for (const device of ['header', 'search', 'universal'] as const) {
    const { cW, cH } = canvasSize(device, 'portrait');
    const geometry = getSlideGeometry(slide('Legacy', { layout: 'hero' }) as any, device, 'portrait');
    const width = Math.min(.84, .72 * cH / cW * (1022 / 2082)) * cW;
    await expect(Math.abs(geometry.defaults.device!.width - width) < .001).toBe(true);
  }
  const geometry = getSlideGeometry(slide('Duo', { layout: 'hero', duoFace: 'outer' }) as any, 'iphone-duo', 'portrait');
  const expected = Math.min(.78, .72 * 2853 / 2007 * (734 / 1024)) * 2007;
  await expect(Math.abs(geometry.defaults.device!.width - expected) < .001).toBe(true);
  const box = { x: 150, y: 600, width: 1000, height: 1400, rotation: 9 };
  const patch = withDuoFace(slide('Duo', { transforms: { device: box } }) as any, 'portrait', 'outer');
  await expect(patch.transforms!.device!.width).toBe(1000);
  await expect(patch.transforms!.device!.y + patch.transforms!.device!.height / 2).toBe(1300);
  await expect(patch.transforms!.device!.rotation).toBe(9);
});


test('in-place migration retains legacy and upstream target decks', async () => {
  const { mkdtemp, writeFile, readFile, rm } = await import('node:fs/promises');
  const { execFileSync } = await import('node:child_process');
  const { tmpdir } = await import('node:os');
  const { resolve, join } = await import('node:path');
  const dir = await mkdtemp(join(tmpdir(), 'sync-migration-'));
  const keys = ['iphone', 'iphone-duo', 'header', 'search', 'universal', 'duo-outer', 'duo-inner', 'duo-outer-landscape', 'duo-inner-landscape', 'creative-universal', 'creative-header', 'creative-search'];
  try {
    const initial = project({ schemaVersion: 3, device: 'duo-inner', slidesByDevice: Object.fromEntries(keys.map(k => [k, [slide(k)]])) });
    await writeFile(join(dir, 'app-store-screenshots.json'), JSON.stringify(initial));
    execFileSync(process.execPath, [resolve('../migrate-project.cjs')], { cwd: dir });
    const migrated = JSON.parse(await readFile(join(dir, 'app-store-screenshots.json'), 'utf8'));
    await expect(migrated.schemaVersion).toBe(3);
    await expect(migrated.device).toBe('duo-inner');
    await expect(Object.keys(migrated.slidesByDevice).sort()).toEqual(keys.sort());
    for (const k of keys) await expect(migrated.slidesByDevice[k][0].headline.en).toBe(k);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
