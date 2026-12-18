import { expect, test } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { fixtureTimes, makeFixture } from '../test/fixtures.js';

test('edits checked proxy ranges, diagnoses relink drift, and downloads a verified conform', async ({ page }, info) => {
  const native = info.outputPath('Controlled VFR.mp4');
  const shifted = info.outputPath('Different timing.mp4');
  await makeFixture(native);
  await makeFixture(shifted, fixtureTimes.map((pts, index) => index === 2 ? pts + 3000 : pts));
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Source monitor' })).toBeVisible();
  const forbidden = await page.request.post('/api/render');
  expect(forbidden.status()).toBe(403);
  await page.locator('#import-file').setInputFiles(native);
  await expect(page.getByRole('button', { name: /Controlled VFR/ })).toBeVisible();
  await expect.poll(() => page.locator('#preview').evaluate(video => video.readyState)).toBeGreaterThan(0);
  const range = await page.request.get('/media/source-1/proxy.mp4', { headers: { range: 'bytes=0-7' } });
  expect(range.status()).toBe(206);
  expect((await range.body()).length).toBe(8);

  await page.getByRole('slider', { name: 'Preview frame' }).focus();
  await page.getByRole('slider', { name: 'Preview frame' }).press('End');
  await expect(page.locator('#frame-label')).toHaveText('Frame 6 of 6');
  await page.locator('#range-in').fill('4');
  await page.locator('#range-out').fill('7');
  await page.getByRole('button', { name: 'Add cut' }).click();
  await expect(page.locator('#cut-list .edit-row')).toHaveCount(1);
  await page.locator('#range-in').fill('1');
  await page.locator('#range-out').fill('3');
  await page.getByRole('button', { name: 'Add cut' }).click();
  await expect(page.locator('#cut-list .edit-row')).toHaveCount(2);
  await page.locator('#range-in').fill('0');
  await page.locator('#range-out').fill('6');
  await page.getByLabel('Caption for this range').fill('Harbor approach');
  await page.getByRole('button', { name: 'Add caption' }).click();
  await expect(page.locator('#caption-track .caption-block')).toHaveCount(2);

  const saved = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Save portable EDL' }).click();
  const edl = JSON.parse(await readFile(await (await saved).path(), 'utf8'));
  expect(edl.version).toBe(2);
  expect(edl.sources).toEqual([expect.stringMatching(/^[a-f0-9]{64}$/)]);
  expect(edl.clips.map(clip => clip.asset)).toEqual([0, 0]);
  expect(edl.captions[0].asset).toBe(0);
  const load = async edit => {
    const choosing = page.waitForEvent('filechooser');
    await page.getByRole('button', { name: 'Load EDL' }).click();
    await (await choosing).setFiles({ name: 'edit.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(edit)) });
  };
  await load({ ...edl, sources: ['0'.repeat(64)] });
  await expect(page.locator('#notice')).toContainText('missing');
  await expect(page.locator('#cut-list .edit-row')).toHaveCount(2);
  await expect(page.locator('#caption-track .caption-block')).toHaveCount(2);
  await load({ version: 1, clips: [{ asset: 'source-1', start: 1, end: 2 }], captions: [] });
  await expect(page.locator('#cut-list .edit-row')).toHaveCount(1);
  await expect(page.locator('#caption-track .caption-block')).toHaveCount(0);

  page.once('dialog', dialog => dialog.accept());
  await page.getByRole('button', { name: 'Unlink copy' }).click();
  await expect(page.getByText('Proxy only')).toBeVisible();
  await load(edl);
  await expect(page.locator('#cut-list .edit-row')).toHaveCount(2);
  await expect(page.locator('#caption-track .caption-block')).toHaveCount(2);
  await expect(page.getByText('Proxy only')).toBeVisible();
  await page.locator('#relink-file').setInputFiles(shifted);
  await expect(page.locator('#notice')).toContainText('frame-time at frame 2');
  await expect(page.getByText('Proxy only')).toBeVisible();
  await page.locator('#relink-file').setInputFiles(native);
  await expect(page.getByRole('button', { name: 'Replace original' })).toBeVisible();
  await page.getByRole('button', { name: 'Verify and export' }).click();
  await expect(page.getByRole('heading', { name: 'Verified export' })).toBeVisible();
  await expect(page.locator('#delivery-summary')).toHaveText('5 decoded frames · 00:00.241 · 2 caption cues');
  const deliveryLinks = page.locator('#delivery a');
  const previous = await deliveryLinks.evaluateAll(links => links.map(link => link.getAttribute('href')));
  expect(new Set(previous.map(href => href.split('/')[2])).size).toBe(1);
  const written = page.waitForEvent('download');
  await page.getByRole('link', { name: 'Verification report' }).click();
  const report = JSON.parse(await readFile(await (await written).path(), 'utf8'));
  expect(report.outputPTS).toEqual([0, 70000, 100000, 160000, 221000]);
  expect(report.verified).toEqual(true);
  expect(String(report.exportRevision)).toBe(previous[0].split('/')[2]);

  await page.getByRole('button', { name: 'Verify and export' }).click();
  await expect(deliveryLinks.first()).not.toHaveAttribute('href', previous[0]);
  for (const href of previous) {
    const stale = await page.request.get(href);
    expect(stale.status()).toBe(410);
    expect((await stale.json()).details.kind).toBe('stale-export');
  }
  const active = await deliveryLinks.evaluateAll(links => links.map(link => link.getAttribute('href')));
  for (const href of active) {
    const current = await page.request.head(href);
    expect(current.ok()).toBe(true);
    expect(current.headers()['x-framesill-export-revision']).toBe(active[0].split('/')[2]);
  }

  await page.screenshot({ path: info.outputPath('framesill-desktop.png'), animations: 'disabled', fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
  await page.screenshot({ path: info.outputPath('framesill-narrow.png'), animations: 'disabled', fullPage: true });
});
