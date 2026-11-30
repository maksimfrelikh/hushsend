import { test, expect, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import {
  SCENES,
  THEMES,
  open,
  dispatch,
  scene,
  viewportsOf,
  type Scene,
} from '../../visual/scenes';

/**
 * Automated accessibility checks.
 *
 * Two halves, on purpose. axe-core catches the machine-checkable part — names, roles, contrast,
 * duplicate ids — which is maybe a third of what actually breaks for a keyboard or screen-reader
 * user. The behavioural tests below cover the rest: the focus and keyboard contracts no static rule
 * can see, and which are exactly what regresses when someone refactors a control.
 */

// Normative only. `best-practice` is useful to read but not to gate on.
const WCAG = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

async function scan(page: Page) {
  return new AxeBuilder({ page }).withTags([...WCAG]).analyze();
}

/** Failure output that names the rule and the node, instead of "expected 0". */
function report(results: Awaited<ReturnType<typeof scan>>) {
  return results.violations
    .map(
      (v) =>
        `${v.id} (${v.impact}) — ${v.help}\n` +
        v.nodes.map((n) => `    ${n.target.join(' ')}`).join('\n'),
    )
    .join('\n\n');
}

/* ------------------------------------------------------------------
   axe over every screen state, both themes. The screens after the home run on the desktop project
   (they are the same on both); the touch home and Invite on the phone project, the desktop home on
   the desktop one — each at every width of its device that the screenshot gate records.
   ------------------------------------------------------------------ */

const projectOf = (scene: Scene): string => (scene.device === 'touch' ? 'phone' : 'desktop');

for (const theme of THEMES) {
  for (const scene of SCENES) {
    const widths = scene.device ? viewportsOf(scene) : [null];
    for (const vp of widths) {
      const at = vp && !(scene.device === 'touch' && vp.name === 'w375') ? ` · ${vp.name}` : '';
      test(`axe: ${scene.name}${at} · ${theme}`, async ({ page }, testInfo) => {
        test.skip(testInfo.project.name !== projectOf(scene), `${projectOf(scene)} project`);
        if (vp && at) await page.setViewportSize({ width: vp.width, height: vp.height });
        await open(page, theme, scene);
        const results = await scan(page);
        expect(report(results), report(results)).toBe('');
      });
    }
  }
}

/* ------------------------------------------------------------------
   Keyboard contracts — the part axe cannot see.
   ------------------------------------------------------------------ */

async function tabOrder(page: Page): Promise<string[]> {
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  const order: string[] = [];
  for (let i = 0; i < 40; i++) {
    await page.keyboard.press('Tab');
    const id = await page.evaluate(() => {
      const el = document.activeElement as HTMLElement | null;
      if (!el || el === document.body || !el.matches('button, input, a, summary, [tabindex]'))
        return null;
      return el.dataset.testid ?? el.getAttribute('aria-label') ?? el.textContent?.trim() ?? '';
    });
    if (id === null || order.includes(id)) break;
    order.push(id);
  }
  return order;
}

const ABOUT = [
  'What Max privacy changes',
  'What your network can still see',
  'How reconnect works',
];
const DEVICES = [
  'reconnect-btn',
  'Forget Firefox · macOS',
  'Reconnect',
  'Forget Safari · iPhone',
  'reset-identity-btn',
];

test('tab order · touch home: mode, the join block in its order, Invite someone, Reconnect, About', async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name !== 'phone', 'touch path');
  await open(page, 'light', scene('touch-home-paired'));
  expect(await tabOrder(page)).toEqual([
    'Switch theme',
    'privacy-toggle',
    'room-sas-input',
    'link-input',
    'link-paste-btn',
    'enter-words-btn',
    'scan-qr-btn',
    'invite-btn',
    ...DEVICES,
    ...ABOUT,
  ]);
});

test('tab order · desktop home: mode, the codes, then the join block, Reconnect, About', async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop', 'desktop path');
  await open(page, 'light', scene('desk-home-paired'));
  await dispatch(page, {
    type: 'invite/natChecked',
    payload: { verdict: 'symmetric', ipv6: false },
  });
  expect(await tabOrder(page)).toEqual([
    'Switch theme',
    'privacy-toggle',
    'nat-info-btn',
    'copy-link-btn',
    'copy-code-btn',
    'room-sas-input',
    'link-input',
    'link-paste-btn',
    'enter-words-btn',
    'scan-qr-btn',
    ...DEVICES,
    ...ABOUT,
  ]);
});

test('word fields · pointer: inline completion, Enter accepts and moves on, Tab accepts', async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name === 'phone', 'pointer path');
  await open(page, 'light', scene('desk-home'));
  await page.getByTestId('enter-words-btn').click();
  const first = page.getByTestId('word-input-0');
  await expect(first).toBeFocused();
  await first.fill('bat');
  // "bat" → bathrobe is the unique 3-letter prefix; Enter takes it and focuses word 2.
  await first.press('Enter');
  await expect(first).toHaveValue('bathrobe');
  await expect(page.getByTestId('word-input-1')).toBeFocused();
  // Tab accepts too, and lets focus move on by itself.
  await page.getByTestId('word-input-1').fill('gad');
  await page.getByTestId('word-input-1').press('Tab');
  await expect(page.getByTestId('word-input-1')).toHaveValue('gadget');
  await expect(page.getByTestId('word-input-2')).toBeFocused();
  // No listbox on a pointer device — the completion is inline.
  await expect(page.getByRole('listbox')).toHaveCount(0);
});

test('word fields · touch: a listbox of up to three matches, arrows move, Enter accepts', async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name !== 'phone', 'touch path');
  await open(page, 'light', scene('touch-home'));
  await page.getByTestId('enter-words-btn').click();
  const field = page.getByTestId('word-input-2');
  await field.focus();
  await field.fill('sp');
  const list = page.getByRole('listbox');
  await expect(list).toBeVisible();
  const options = list.getByRole('option');
  await expect(options).toHaveCount(3);
  await expect(field).toHaveAttribute('aria-expanded', 'true');
  // aria-activedescendant follows the arrows; the field keeps DOM focus (a combobox contract).
  await expect(options.nth(0)).toHaveAttribute('aria-selected', 'true');
  await field.press('ArrowDown');
  await expect(options.nth(1)).toHaveAttribute('aria-selected', 'true');
  await expect(field).toBeFocused();
  const second = (await options.nth(1).textContent())!.trim();
  await field.press('Enter');
  await expect(field).toHaveValue(second);
  await expect(page.getByRole('listbox')).toHaveCount(0);
  // A tap on an option accepts it as well.
  const other = page.getByTestId('word-input-3');
  await other.focus();
  await other.fill('la');
  await page.getByRole('option').first().dispatchEvent('mousedown');
  await expect(other).not.toHaveValue('la');
});

for (const device of ['touch', 'desktop'] as const) {
  test(`word fields · ${device}: errors are aria-invalid and named in one status line`, async ({
    page,
  }, testInfo) => {
    test.skip(testInfo.project.name !== (device === 'touch' ? 'phone' : 'desktop'), device);
    await open(page, 'light', scene(device === 'touch' ? 'touch-home' : 'desk-home'));
    await page.getByTestId('enter-words-btn').click();
    const line = page.getByTestId('words-error');
    await expect(line).toHaveAttribute('role', 'status');
    await expect(line).toBeEmpty();
    await page.getByTestId('word-input-2').fill('spx');
    await expect(page.getByTestId('word-input-2')).toHaveAttribute('aria-invalid', 'true');
    await expect(line).toHaveText('Word 3: no matching word');
    const id = await line.getAttribute('id');
    await expect(page.getByTestId('word-input-2')).toHaveAttribute('aria-describedby', id!);
    await page.getByTestId('word-input-4').fill('qqz');
    await expect(line).toHaveText('Words 3 and 5: no matching word');
    await expect(page.getByTestId('word-input-4')).toHaveAttribute('aria-invalid', 'true');
    await expect(page.getByTestId('word-input-0')).not.toHaveAttribute('aria-invalid', /.*/);
  });

  test(`word fields · ${device}: five list words join by themselves; Cancel gives the focus back`, async ({
    page,
  }, testInfo) => {
    test.skip(testInfo.project.name !== (device === 'touch' ? 'phone' : 'desktop'), device);
    await open(page, 'light', scene(device === 'touch' ? 'touch-home' : 'desk-home'));
    await page.getByTestId('enter-words-btn').click();
    await expect(page.getByTestId('word-input-0')).toBeFocused();
    await page.getByTestId('words-cancel-btn').click();
    await expect(page.getByTestId('enter-words-btn')).toBeFocused();
    await page.getByTestId('scan-qr-btn').click();
    await page.getByTestId('scan-cancel-btn').click();
    await expect(page.getByTestId('scan-qr-btn')).toBeFocused();

    await page.getByTestId('enter-words-btn').click();
    await expect(page.getByRole('button', { name: /connect/i })).toHaveCount(0);
    const words = ['bathrobe', 'gadget', 'spider', 'ladder', 'digit'];
    for (let i = 0; i < 5; i++) await page.getByTestId(`word-input-${i}`).fill(words[i]);
    await expect(page.getByTestId('status')).toHaveText('joining');
    await expect(page.getByTestId('words-cancel-btn')).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('status')).toHaveText('idle');
    await expect(page.getByTestId('enter-words-btn')).toBeFocused();
  });
}

test.describe('reduced motion', () => {
  test.use({ reducedMotion: 'reduce' });
  test('a held entry: the focus is on its Cancel, the one live control', async ({
    page,
  }, testInfo) => {
    test.skip(testInfo.project.name !== 'phone', 'touch path');
    await open(page, 'light', scene('touch-home-held'));
    await expect(page.getByTestId('code-cancel-btn')).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('status')).toHaveText('idle');
  });
});

for (const device of ['touch', 'desktop'] as const) {
  test(`network popover · ${device}: the focus goes in, Esc and × bring it back, a tap outside closes`, async ({
    page,
  }, testInfo) => {
    test.skip(testInfo.project.name !== (device === 'touch' ? 'phone' : 'desktop'), device);
    await open(page, 'light', scene(device === 'touch' ? 'invite-nat' : 'desk-home-nat'));
    const info = page.getByTestId('nat-info-btn');
    const box = (await info.boundingBox())!;
    expect(box.width).toBeGreaterThanOrEqual(44);
    expect(box.height).toBeGreaterThanOrEqual(44);
    await expect(info).toHaveAttribute('aria-expanded', 'false');

    await info.focus();
    await page.keyboard.press('Enter');
    const pop = page.getByTestId('nat-popover');
    await expect(pop).toHaveAttribute('role', 'dialog');
    await expect(page.getByTestId('nat-popover-close')).toBeFocused();
    await expect(info).toHaveAttribute('aria-expanded', 'true');
    await page.keyboard.press('Tab');
    await expect(page.getByTestId('nat-popover-close')).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(pop).toHaveCount(0);
    await expect(info).toBeFocused();

    await page.keyboard.press('Enter');
    await expect(page.getByTestId('nat-popover-close')).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(pop).toHaveCount(0);
    await expect(info).toBeFocused();

    await info.click();
    await expect(pop).toBeVisible();
    await page.mouse.click(5, 300);
    await expect(pop).toHaveCount(0);
  });
}

test('link field: Paste joins a link at once; anything else stays, is named, and Paste becomes Clear', async ({
  page,
  context,
}, testInfo) => {
  test.skip(testInfo.project.name !== 'phone', 'touch path');
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await open(page, 'light', scene('touch-home'));
  const field = page.getByTestId('link-input');
  await page.evaluate(() => navigator.clipboard.writeText('not a link'));
  await page.getByTestId('link-paste-btn').click();
  await expect(field).toHaveValue('not a link');
  await expect(field).toHaveAttribute('aria-invalid', 'true');
  await expect(page.getByTestId('link-error')).toHaveAttribute('role', 'alert');
  await expect(page.getByTestId('link-error')).toHaveText(/valid hushsend link/);
  await expect(field).toHaveAttribute('aria-describedby', 'hs-link-error');
  await expect(page.getByTestId('link-paste-btn')).toHaveCount(0);
  const clear = page.getByTestId('link-clear-btn');
  await expect(clear).toHaveAccessibleName('Clear');
  await clear.focus();
  await page.keyboard.press('Enter');
  await expect(field).toHaveValue('');
  await expect(field).toBeFocused();
  await expect(page.getByTestId('link-error')).toBeEmpty();
  await expect(page.getByTestId('link-paste-btn')).toBeVisible();

  await page.evaluate(
    (l) => navigator.clipboard.writeText(l),
    `${new URL(page.url()).origin}/#${'A'.repeat(22)}.${'B'.repeat(22)}`,
  );
  await page.getByTestId('link-paste-btn').click();
  await expect(page.getByTestId('status')).toHaveText('joining');
  await expect(field).toHaveValue('');
  await expect(page.getByTestId('link-cancel-btn')).toBeFocused();
});

test('phrase cards: buttons with aria-pressed, one selected at a time, Space toggles', async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name === 'phone', 'desktop project');
  await open(page, 'light', scene('sas-picker'));
  const cards = page.getByRole('group', { name: 'Phrases' }).getByRole('button');
  await expect(cards).toHaveCount(3);
  for (let i = 0; i < 3; i++) await expect(cards.nth(i)).toHaveAttribute('aria-pressed', 'false');
  await expect(page.getByTestId('sas-confirm-btn')).toBeDisabled();

  await cards.nth(1).focus();
  await page.keyboard.press('Space');
  await expect(cards.nth(1)).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId('sas-confirm-btn')).toBeEnabled();

  await cards.nth(2).focus();
  await page.keyboard.press('Enter');
  await expect(cards.nth(2)).toHaveAttribute('aria-pressed', 'true');
  await expect(cards.nth(1)).toHaveAttribute('aria-pressed', 'false');
});

test('mode radios: one tab stop, arrows move the selection, the description follows', async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name === 'phone', 'desktop project');
  await open(page, 'light', scene('desk-home'));
  const max = page.getByTestId('privacy-toggle');
  const reliable = page.getByTestId('privacy-reliable');
  await expect(max).toHaveAttribute('aria-checked', 'true');
  await expect(reliable).toHaveAttribute('tabindex', '-1');
  await max.focus();
  await page.keyboard.press('ArrowDown');
  await expect(reliable).toHaveAttribute('aria-checked', 'true');
  await expect(reliable).toBeFocused();
  await expect(page.getByTestId('privacy-desc')).toContainText('relayed');
  await page.keyboard.press('ArrowUp');
  await expect(max).toHaveAttribute('aria-checked', 'true');
  await expect(max).toBeFocused();
});

test('forget pinned devices: the row asks first, Cancel is focused and keeps them, Forget all wipes them', async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name === 'phone', 'desktop project');
  await open(page, 'light', scene('desk-home-paired'));
  await expect(page.getByTestId('reconnect-btn')).toBeVisible();

  await page.getByTestId('reset-identity-btn').click();
  await expect(page.getByTestId('forget-confirm')).toBeVisible();
  // The safe answer takes the focus, so Enter on a stray double-tap cannot wipe anything.
  await expect(page.getByTestId('forget-cancel-btn')).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('forget-confirm')).toHaveCount(0);
  await expect(page.getByTestId('reconnect-btn')).toBeVisible(); // nothing was forgotten

  await page.getByTestId('reset-identity-btn').click();
  await page.getByTestId('forget-confirm-btn').click();
  await expect(page.getByTestId('reconnect-btn')).toHaveCount(0); // the Reconnect section is gone
});

test('theme toggle: aria-pressed mirrors "light is active" and the flip is a cut', async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name === 'phone', 'desktop project');
  await open(page, 'light', scene('desk-home'));
  const toggle = page.getByRole('button', { name: 'Switch theme' });
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
  await toggle.click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await expect(toggle).toHaveAttribute('aria-pressed', 'false');
  await toggle.click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
});

test('path rows: aria-expanded disclosure, the hint is hidden until opened', async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name === 'phone', 'desktop project');
  await open(page, 'light', scene('transfer-path-disagree'));
  const row = page.getByTestId('path-state');
  await expect(row).toHaveAttribute('aria-expanded', 'false');
  await expect(page.getByTestId('path-hint')).toBeHidden();
  await row.focus();
  await page.keyboard.press('Enter');
  await expect(row).toHaveAttribute('aria-expanded', 'true');
  await expect(page.getByTestId('path-hint')).toBeVisible();
  // the second row is independent
  await expect(page.getByTestId('stun-state')).toHaveAttribute('aria-expanded', 'false');
});

test('busy notice and word errors are live regions', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name === 'phone', 'desktop project');
  await open(page, 'light', scene('lobby'));
  await dispatch(page, {
    type: 'connection/lobbyNotice',
    payload: { kind: 'busy', peerId: 'brave-otter' },
  });
  const notice = page.getByTestId('lobby-busy');
  await expect(notice).toHaveAttribute('role', 'alert');
  await expect(notice).toContainText('brave-otter');
});

test('the room code is one accessible object and never overflows the phone at 200 %', async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name === 'phone', 'desktop project');
  await page.setViewportSize({ width: 375, height: 812 });
  await open(page, 'light', scene('lobby'));
  const code = page.getByTestId('room-code');
  await expect(code).toHaveAccessibleName('Room code 4827');
  await page.addStyleTag({ content: 'html { font-size: 200%; }' });
  // The digits are capped at min(132px, 35vw) and sit in a wrapping row: whatever the zoom, the
  // page never scrolls sideways (SC 1.4.10).
  // (scrollWidth can come in UNDER clientWidth: the kit reserves a stable scrollbar gutter.)
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow).toBeLessThanOrEqual(0);
});
