import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { type Page, expect, test } from '@playwright/test';
import { decodePng } from '../src/engine/png';

const root = join(import.meta.dirname, '..');
const inputs = join(root, 'fixtures', 'inputs');
const goldens = join(root, 'fixtures', 'golden-release');

function pixels(png: Uint8Array): number[] {
  const img = decodePng(png);
  if (img.kind !== 'NRGBA') throw new Error(`unexpected PNG type ${img.kind}`);
  return Array.from(img.pix);
}

async function upload(page: Page, name: string) {
  await page.locator('#file-input').setInputFiles(join(inputs, name));
}

async function download(page: Page, title: RegExp) {
  const [dl] = await Promise.all([page.waitForEvent('download'), page.getByRole('link', { name: title }).click()]);
  const path = await dl.path();
  return { name: dl.suggestedFilename(), bytes: new Uint8Array(readFileSync(path!)) };
}

test.beforeEach(async ({ page }) => {
  await page.goto('/');
});

test('starts empty, then generates both crops automatically', async ({ page }) => {
  await expect(page.locator('#results')).toBeHidden();
  await expect(page.locator('#source')).toBeHidden();
  await upload(page, 'triangle-1200x800.png');
  await expect(page.locator('.result')).toHaveCount(2);
  await expect(page.locator('#source-name')).toHaveText('triangle-1200x800.png');
  await expect(page.locator('#source-dims')).toHaveText('1200 × 800 px');
  await expect(page.getByRole('heading', { name: 'Center aligned' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Left aligned' })).toBeVisible();
});

for (const name of ['triangle-1200x800.png', 'jpeg420-odd-301x157.jpg', 'alpha-400x240.png', 'small-15x9.png']) {
  test(`downloads match the legacy release output exactly: ${name}`, async ({ page }) => {
    await upload(page, name);
    const stem = name.replace(/\.[^.]+$/, '');
    for (const align of ['center', 'left'] as const) {
      const dl = await download(page, new RegExp(`Download ${align}`, 'i'));
      expect(dl.name).toBe(`${stem}-${align}.png`);
      const golden = new Uint8Array(readFileSync(join(goldens, `${stem}-${align}.png`)));
      expect(pixels(dl.bytes)).toEqual(pixels(golden));
    }
  });
}

test('square images show a single result', async ({ page }) => {
  await upload(page, 'square-256.png');
  await expect(page.locator('.result')).toHaveCount(1);
  const dl = await download(page, /Download icon/i);
  expect(dl.name).toBe('square-256-center.png');
});

test('drag and drop works', async ({ page }) => {
  const bytes = readFileSync(join(inputs, 'emblem-left-640x427.png')).toString('base64');
  await page.evaluate(async (b64) => {
    const bin = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const dt = new DataTransfer();
    dt.items.add(new File([bin], 'dropped flag.png', { type: 'image/png' }));
    const zone = document.getElementById('dropzone')!;
    for (const type of ['dragenter', 'dragover', 'drop']) {
      zone.dispatchEvent(new DragEvent(type, { dataTransfer: dt, bubbles: true, cancelable: true }));
    }
  }, bytes);
  await expect(page.locator('.result')).toHaveCount(2);
  await expect(page.locator('#source-name')).toHaveText('dropped flag.png');
  // Check the attribute: Playwright's WebKit build reports spaces in suggestedFilename as underscores.
  await expect(page.getByRole('link', { name: /Download left/i })).toHaveAttribute('download', 'dropped flag-left.png');
  const dl = await download(page, /Download left/i);
  expect(dl.name.replace(/_/g, ' ')).toBe('dropped flag-left.png');
});

test('invalid files show an inline error and no stale results', async ({ page }) => {
  await upload(page, 'triangle-1200x800.png');
  await expect(page.locator('.result')).toHaveCount(2);
  await page.locator('#file-input').setInputFiles({ name: 'broken.png', mimeType: 'image/png', buffer: Buffer.from('not really a png') });
  await expect(page.getByRole('alert')).toContainText('broken.png');
  await expect(page.locator('#results')).toBeHidden();
  await expect(page.locator('#source')).toBeHidden();
  await page.locator('#file-input').setInputFiles({ name: 'flag.gif', mimeType: 'image/gif', buffer: Buffer.from('GIF89a') });
  await expect(page.getByRole('alert')).toContainText('isn’t a PNG or JPEG');
});

test('replacing and clearing the image', async ({ page }) => {
  await upload(page, 'triangle-1200x800.png');
  await expect(page.locator('#source-name')).toHaveText('triangle-1200x800.png');
  await upload(page, 'portrait-300x500.png');
  await expect(page.locator('#source-name')).toHaveText('portrait-300x500.png');
  await expect(page.locator('#source-dims')).toHaveText('300 × 500 px');
  await page.getByRole('button', { name: 'Remove image' }).click();
  await expect(page.locator('#results')).toBeHidden();
  await expect(page.locator('#source')).toBeHidden();
  await expect(page.locator('#dropzone')).toBeFocused();
});

test('keyboard: the upload area is focusable and opens the file picker', async ({ page, isMobile, browserName }) => {
  test.skip(isMobile, 'no keyboard on mobile');
  // Turning on file-chooser interception is asynchronous in Chromium; listening only at the
  // keypress races it (about 1 in 5 runs under load), so start listening before navigating.
  const chooserPromise = page.waitForEvent('filechooser');
  await page.goto('/');
  // Safari on macOS only tabs to buttons with Option+Tab unless the user turns on full keyboard access.
  await page.keyboard.press(browserName === 'webkit' && process.platform === 'darwin' ? 'Alt+Tab' : 'Tab');
  await expect(page.locator('#dropzone')).toBeFocused(); // first stop in the tab order
  await page.keyboard.press('Enter');
  const chooser = await chooserPromise;
  await chooser.setFiles(join(inputs, 'triangle-1200x800.png'));
  await expect(page.locator('.result')).toHaveCount(2);
  await page.getByRole('link', { name: /Download center/i }).focus();
  await expect(page.getByRole('link', { name: /Download center/i })).toBeFocused();
});

test('result cards stack on narrow screens', async ({ page }) => {
  await page.setViewportSize({ width: 380, height: 800 });
  await upload(page, 'triangle-1200x800.png');
  await expect(page.locator('.result')).toHaveCount(2);
  const [a, b] = await page.locator('.result').all();
  const ba = (await a.boundingBox())!;
  const bb = (await b.boundingBox())!;
  expect(bb.y).toBeGreaterThan(ba.y + ba.height - 1);
});

test('follows the dark color scheme', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'dark' });
  const bg = await page.evaluate(() => getComputedStyle(document.documentElement).backgroundColor);
  expect(bg).toBe('rgb(29, 29, 27)');
  await page.emulateMedia({ colorScheme: 'light' });
  const bg2 = await page.evaluate(() => getComputedStyle(document.documentElement).backgroundColor);
  expect(bg2).toBe('rgb(249, 247, 243)');
});

test('no image bytes leave the device', async ({ page }) => {
  const offsite: string[] = [];
  page.on('request', (req) => {
    const url = new URL(req.url());
    const local = url.hostname === 'localhost' || url.protocol === 'blob:' || url.protocol === 'data:';
    const fonts = url.hostname === 'fonts.googleapis.com' || url.hostname === 'fonts.gstatic.com';
    if (req.method() !== 'GET' || (!local && !fonts)) offsite.push(`${req.method()} ${req.url()}`);
  });
  await upload(page, 'jpeg444-640x427.jpg');
  await expect(page.locator('.result')).toHaveCount(2);
  await download(page, /Download center/i);
  expect(offsite).toEqual([]);
});
