import { test, expect, type Page } from '@playwright/test';
import { LINK, WORDS, dispatch, open, pinTheme, scene, settle, type Theme } from './scenes';

/* ============================================================
   Exact token gate — the companion to screens.spec.ts (modelled
   on frelikh/visual/tokens.spec.ts).

   The pixel gate cannot see small value drift: a hairline moving
   from #e6e6e6 to #e5e5e5 stays under the per-pixel threshold.
   So this snapshots the RESOLVED value of every custom property on
   the live document, per theme and contrast preference. The palette
   comes from stark-ui-kit/theme-mono.css through the pin, so a pin
   bump that moves a value shows up here as a readable diff; a
   token that is ADDED or REMOVED shows up too.

   The second half snapshots the geometry of the controls (radius,
   padding, border, type) — the numbers a screenshot budget lets
   through when only a few dozen pixels change.
   ============================================================ */

async function tokensFor(page: Page, theme: Theme, contrast: 'no-preference' | 'more') {
  await page.emulateMedia({ contrast });
  await pinTheme(page, theme);
  await page.goto('/', { waitUntil: 'load' });
  await settle(page);
  return page.evaluate(() => {
    const cs = getComputedStyle(document.documentElement);
    const out: Record<string, string> = {};
    for (const name of Array.from(cs)) {
      if (name.startsWith('--')) out[name] = cs.getPropertyValue(name).trim();
    }
    // the app scope carries its own derived properties (the wash, the inversion set)
    const app = getComputedStyle(document.querySelector('.hs-app')!);
    for (const name of Array.from(app)) {
      if (name.startsWith('--hs-')) out[`.hs-app ${name}`] = app.getPropertyValue(name).trim();
    }
    return Object.fromEntries(Object.entries(out).sort(([a], [b]) => a.localeCompare(b)));
  });
}

for (const theme of ['light', 'dark'] as const) {
  for (const contrast of ['no-preference', 'more'] as const) {
    test(`tokens ${theme} ${contrast}`, async ({ page }) => {
      const tokens = await tokensFor(page, theme, contrast);
      // Guard against the enumeration silently returning nothing, which would make an empty
      // snapshot look like a pass forever after.
      expect(Object.keys(tokens).length).toBeGreaterThan(20);
      expect(JSON.stringify(tokens, null, 2)).toMatchSnapshot(`tokens-${theme}-${contrast}.json`);
    });
  }
}

/* ---------- computed geometry ---------- */

const PROPS = [
  'borderRadius',
  'padding',
  'borderTopWidth',
  'borderLeftWidth',
  'fontSize',
  'lineHeight',
  'letterSpacing',
  'minHeight',
  'fontFamily',
] as const;

async function geometry(page: Page, selectors: string[]) {
  return page.evaluate(
    ({ selectors, props }) => {
      const out: Record<string, Record<string, string> | string> = {};
      for (const sel of selectors) {
        const el = document.querySelector(sel);
        if (!el) {
          // Recorded rather than skipped: a selector that stops matching is itself a regression.
          out[sel] = 'MISSING';
          continue;
        }
        const cs = getComputedStyle(el);
        out[sel] = Object.fromEntries(props.map((p) => [p, cs[p as never] as string]));
      }
      return out;
    },
    { selectors, props: PROPS as unknown as string[] },
  );
}

type Box = { x: number; y: number; w: number; h: number; right: number };

async function boxOf(page: Page, selector: string): Promise<Box> {
  return page
    .locator(selector)
    .first()
    .evaluate((el) => {
      const r = el.getBoundingClientRect();
      const x = r.left + window.scrollX;
      const y = r.top + window.scrollY;
      return { x, y, w: r.width, h: r.height, right: x + r.width };
    });
}

async function places(page: Page, selectors: string[]): Promise<Record<string, Box>> {
  const out: Record<string, Box> = {};
  for (const sel of selectors) out[sel] = await boxOf(page, sel);
  return out;
}

async function joinBlock(page: Page): Promise<void> {
  const code = await boxOf(page, '.hs-input--code');
  const link = await boxOf(page, '.hs-linkfield');
  expect(Math.abs(code.right - link.right)).toBeLessThan(0.5);
  const slots = page.locator('.hs-slot');
  await expect(slots).toHaveCount(2);
  const [a, b] = [await boxOf(page, '.hs-slot >> nth=0'), await boxOf(page, '.hs-slot >> nth=1')];
  expect(Math.abs(a.w - b.w)).toBeLessThan(0.5);
  expect(Math.abs(a.right - b.right)).toBeLessThan(0.5);
  expect((await boxOf(page, '[data-testid="link-error"]')).h).toBe(20);
}

async function sameOrigin(page: Page): Promise<string> {
  const origin = await page.evaluate(() => window.location.origin);
  return LINK.replace('https://hushsend.frelikh.dev', origin);
}

const BELOW_JOIN = [
  '[data-testid="enter-words-btn"]',
  '[data-testid="scan-qr-btn"]',
  '.hs-fold__summary',
];

async function messagesStill(page: Page): Promise<void> {
  const before = await places(page, BELOW_JOIN);
  await page.getByTestId('link-input').fill('https://hushsend.frelikh.dev/room/4827');
  await page.getByTestId('link-input').press('Enter');
  await expect(page.getByTestId('link-error')).not.toBeEmpty();
  expect(await places(page, BELOW_JOIN)).toEqual(before);
  expect((await boxOf(page, '[data-testid="link-error"]')).h).toBe(20);

  await page.getByTestId('enter-words-btn').click();
  const words = ['[data-testid="scan-qr-btn"]', '.hs-fold__summary'];
  const open = await places(page, words);
  const line = await boxOf(page, '[data-testid="words-error"]');
  expect(line.h).toBe(20);
  await page.getByTestId('word-input-0').fill('zzq');
  await page.getByTestId('word-input-2').fill('qqx');
  await expect(page.getByTestId('words-error')).toHaveText(/Words 1 and 3/);
  expect(await places(page, words)).toEqual(open);
  expect((await boxOf(page, '[data-testid="words-error"]')).h).toBe(20);
}

const HOME_SELECTORS = [
  '.hs-topbar',
  '.theme-toggle',
  '.hs-h1',
  '.hs-mode__radio[aria-checked="true"]',
  '.hs-mode__radio[aria-checked="false"]',
  '.hs-input--code',
  '.hs-linkfield',
  '.hs-fieldbtn',
  '.hs-slot .hs-pill',
  '.hs-pill:not(.hs-pill--primary)',
  '.hs-msg',
  '.hs-h3',
  '.hs-fold__summary',
  '.hs-fold__title',
];

test.describe('touch', () => {
  test.use({ hasTouch: true, viewport: { width: 375, height: 812 } });

  test('home controls at 375 (touch)', async ({ page }) => {
    await open(page, 'light', scene('touch-home'));
    const g = await geometry(page, [...HOME_SELECTORS, '.hs-pill--primary']);
    expect(JSON.stringify(g, null, 2)).toMatchSnapshot('geometry-home-touch-w375.json');
    await joinBlock(page);
    await messagesStill(page);
  });

  test('Invite at 375 and 680 (touch): the QR, and nothing moves when the codes arrive', async ({
    page,
  }) => {
    await open(page, 'light', scene('invite-creating'));
    const kept = ['.hs-qr', '[data-testid="invite-back-btn"]', '.hs-words'];
    const reserved = await places(page, kept);
    await dispatch(
      page,
      {
        type: 'invite/pairReady',
        payload: {
          link: await sameOrigin(page),
          words: WORDS,
        },
      },
      { type: 'invite/roomReady', payload: { code: '4827' } },
    );
    await expect(page.getByTestId('qr-svg')).toBeVisible();
    expect(await places(page, kept)).toEqual(reserved);
    const back = await boxOf(page, '[data-testid="invite-back-btn"]');
    await dispatch(page, { type: 'invite/attemptsSet', payload: { count: 3, max: 10 } });
    await dispatch(page, {
      type: 'invite/natChecked',
      payload: { verdict: 'symmetric', ipv6: false },
    });
    await expect(page.getByTestId('nat-warning')).toBeVisible();
    expect(await boxOf(page, '[data-testid="invite-back-btn"]')).toEqual(back);
    const g = await geometry(page, [
      '.hs-qr',
      '.hs-words__word',
      '.hs-room__code',
      '.hs-info__btn',
    ]);
    expect(JSON.stringify(g, null, 2)).toMatchSnapshot('geometry-invite-touch-w375.json');
    expect((await boxOf(page, '.hs-qr')).w).toBeLessThanOrEqual(220);

    await page.setViewportSize({ width: 680, height: 900 });
    await settle(page);
    expect((await boxOf(page, '.hs-qr')).w).toBeGreaterThan(0);
    const wide = await geometry(page, ['.hs-qr', '.hs-words__word', '.hs-room__code']);
    expect(JSON.stringify(wide, null, 2)).toMatchSnapshot('geometry-invite-touch-w680.json');
  });
});

for (const width of [1440, 1024] as const) {
  test(`home controls at ${width} (desktop)`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await open(page, 'light', scene('desk-home-creating'));
    const kept = [
      '.hs-qr',
      '.hs-words',
      '.hs-droom',
      '[data-testid="home-join"]',
      '[data-testid="home-about"]',
    ];
    const reserved = await places(page, kept);
    await dispatch(
      page,
      {
        type: 'invite/pairReady',
        payload: {
          link: await sameOrigin(page),
          words: WORDS,
        },
      },
      { type: 'invite/roomReady', payload: { code: '4827' } },
    );
    await expect(page.getByTestId('qr-svg')).toBeVisible();
    expect(await places(page, kept)).toEqual(reserved);
    const g = await geometry(page, [
      ...HOME_SELECTORS,
      '.hs-main',
      '.hs-home__cols',
      '.hs-qr',
      '.hs-words__word',
      '.hs-room__code',
    ]);
    const boxes = await places(page, ['.hs-qr', '.hs-home__invite', '[data-testid="home-join"]']);
    expect(JSON.stringify({ g, boxes }, null, 2)).toMatchSnapshot(
      `geometry-home-desktop-w${width}.json`,
    );
    await joinBlock(page);
    await messagesStill(page);
  });
}

test('theme switch is a cut, not a cross-fade', async ({ page }) => {
  await pinTheme(page, 'light');
  await page.goto('/', { waitUntil: 'load' });
  await settle(page);
  // With the attribute off, themed controls animate their colour as usual…
  const before = await page.evaluate(
    () => getComputedStyle(document.querySelector('.theme-toggle')!).transitionDuration,
  );
  expect(before).not.toBe('0s');
  // …and with it on, nothing does (the kit's data-theme-switching cut, which prefs.tsx uses).
  const during = await page.evaluate(() => {
    document.documentElement.setAttribute('data-theme-switching', '');
    const d = getComputedStyle(document.querySelector('.theme-toggle')!).transitionDuration;
    document.documentElement.removeAttribute('data-theme-switching');
    return d;
  });
  expect(during).toBe('0s');
});
