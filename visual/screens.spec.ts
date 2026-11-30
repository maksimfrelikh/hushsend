import { test, expect, type Page } from '@playwright/test';
import {
  SCENES,
  ZOOM_SCENES,
  THEMES,
  viewportsFor,
  viewportsOf,
  open,
  settle,
  type Device,
} from './scenes';

/* ============================================================
   Baselines for every screen state. See playwright.config.ts for
   how to run; visual/scenes.ts for how each state is reached.

   Three groups by device (scenes.ts): the touch home and the
   Invite screen at 375 and 680 with a touch pointer; the desktop
   home at 1440, 1024 and folded at 800; the screens after the
   home at 375 / 680 / 1440 as before. Core scenes run every width
   of their group, state variants the first one; both themes each.
   The three 200 % text-zoom boards run at 375 with the root font
   doubled.
   ============================================================ */

async function capture(page: Page, name: string, touch: boolean): Promise<void> {
  if (!touch) {
    await expect(page).toHaveScreenshot(name, { fullPage: true });
    return;
  }
  const size = page.viewportSize()!;
  const height = await page.evaluate(() => document.documentElement.scrollHeight);
  await page.setViewportSize({ width: size.width, height: Math.max(size.height, height) });
  await settle(page);
  await expect(page).toHaveScreenshot(name);
}

const GROUPS: { label: string; device: Device | undefined }[] = [
  { label: 'touch', device: 'touch' },
  { label: 'desktop', device: 'desktop' },
  { label: 'screen', device: undefined },
];

for (const group of GROUPS) {
  for (const vp of viewportsFor(group.device)) {
    for (const theme of THEMES) {
      // The screens after the home keep the titles they always had ("w375 light").
      const title = group.device ? `${group.label} ${vp.name} ${theme}` : `${vp.name} ${theme}`;
      test.describe(title, () => {
        test.use({
          viewport: { width: vp.width, height: vp.height },
          hasTouch: group.device === 'touch',
        });

        for (const scene of SCENES) {
          if (scene.device !== group.device) continue;
          if (!viewportsOf(scene).some((v) => v.name === vp.name)) continue;
          test(scene.name, async ({ page }) => {
            await open(page, theme, scene);
            await capture(page, `${scene.name}-${vp.name}-${theme}.png`, scene.device === 'touch');
          });
        }
      });
    }
  }
}

/* ---------- 200 % text zoom ----------
   Browser text-only zoom scales the root font size; the kit's type roles are rem-based clamps, so
   doubling the root doubles every text size while the three display caps (min(132px, 35vw) …) hold.
   Checked at the base phone width, where the caps bind. */
for (const scene of ZOOM_SCENES) {
  test.describe('w375 zoom200', () => {
    test.use({ viewport: { width: 375, height: 812 }, hasTouch: scene.device === 'touch' });
    for (const theme of THEMES) {
      test(`${scene.name} ${theme}`, async ({ page }) => {
        await open(page, theme, scene);
        await page.addStyleTag({ content: 'html { font-size: 200%; }' });
        await settle(page);
        await capture(page, `${scene.name}-w375-zoom200-${theme}.png`, scene.device === 'touch');
      });
    }
  });
}
