import { test, expect, type Page } from '@playwright/test';
import { openInvite } from './helpers';

/**
 * The home screen's own behaviour (README § UI — the screen set): the join block in its order, the
 * word fields and the viewfinder that replace their buttons in place, messages in reserved lines,
 * Reconnect only with a paired device, and the hold that an entry starts — every part quiet except
 * that entry's Cancel, which cancels the attempt back to this screen as it was.
 *
 * This project is a computer, so the home is the desktop one (the codes on it — desktop.spec.ts); the
 * phone's order, with "Invite someone" last, is forced with the DEV `?pointer=coarse`.
 */

const SIGNALING_PORT = process.env.E2E_SIGNALING_PORT ?? '8080';

/** Keep the held screen up (DEV knob), and give the signaling socket a server that never answers:
 *  the entry then stays in `joining` for as long as the test needs. */
async function holdEntries(page: Page): Promise<void> {
  await page.evaluate(() => {
    (window as unknown as { __HUSHSEND_SCREEN_HOLD_MS__: number }).__HUSHSEND_SCREEN_HOLD_MS__ = 1e9;
  });
  await page.routeWebSocket(new RegExp(`:${SIGNALING_PORT}(/|\\?|$)`), () => {
    /* mocked: open, and silent */
  });
}

/** The element's place on the PAGE (not the viewport, which scrolls as fields take the focus). */
const placeOf = (page: Page, testId: string): Promise<{ x: number; y: number; w: number; h: number }> =>
  page.getByTestId(testId).evaluate((el) => {
    const r = el.getBoundingClientRect();
    return { x: r.left + window.scrollX, y: r.top + window.scrollY, w: r.width, h: r.height };
  });

/** Whether the element can be reached at all — false inside an `inert` part. */
const reachable = (page: Page, testId: string): Promise<boolean> =>
  page.getByTestId(testId).evaluate((el) => !el.closest('[inert]'));

test('the join block is in order: room code, link, code words, scanner — then Invite someone (a phone)', async ({ page }) => {
  await page.goto('/?pointer=coarse');
  const order = ['room-sas-input', 'link-input', 'enter-words-btn', 'scan-qr-btn', 'invite-btn'];
  const tops = await Promise.all(
    order.map(async (id) => (await page.getByTestId(id).boundingBox())!.y),
  );
  expect([...tops].sort((x, y) => x - y)).toEqual(tops);
  await expect(page.getByText('Room code', { exact: true })).toBeVisible();
  await expect(page.getByTestId('link-input')).toHaveAttribute('placeholder', 'Invite link');
});

test('Reconnect does not exist without a paired device — no title, no empty state', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByTestId('room-sas-input')).toBeVisible();
  await expect(page.getByTestId('reconnect-section')).toHaveCount(0);
  await expect(page.getByTestId('reconnect-btn')).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Reconnect' })).toHaveCount(0);
});

test('words: the fields replace their button, the line names the bad ones, Cancel collapses them; the scanner and the words exclude each other', async ({
  page,
}) => {
  await page.goto('/');
  const below = await placeOf(page, 'scan-qr-btn');
  await page.getByTestId('enter-words-btn').click();
  await expect(page.getByTestId('enter-words-btn')).toHaveCount(0);
  await expect(page.getByTestId('word-input-0')).toBeFocused();
  await expect(page.getByTestId('words-error')).toHaveText('');
  // A line that changes as the person types waits its turn with a screen reader.
  await expect(page.getByTestId('words-error')).toHaveAttribute('role', 'status');

  const scanBefore = await placeOf(page, 'scan-qr-btn');
  await page.getByTestId('word-input-2').fill('spx');
  await expect(page.getByTestId('words-error')).toHaveText('Word 3: no matching word');
  await expect(page.getByTestId('word-input-2')).toHaveAttribute('aria-invalid', 'true');
  await page.getByTestId('word-input-1').fill('qqq');
  await expect(page.getByTestId('words-error')).toHaveText('Words 2 and 3: no matching word');
  await page.getByTestId('word-input-4').fill('zzz');
  await expect(page.getByTestId('words-error')).toHaveText('Words 2, 3 and 5: no matching word');
  // The message line was there all along: nothing under it moved when it filled.
  expect(await placeOf(page, 'scan-qr-btn')).toEqual(scanBefore);
  await page.getByTestId('word-input-2').fill('spi');
  await expect(page.getByTestId('words-error')).toHaveText('Words 2 and 5: no matching word');
  await expect(page.getByTestId('word-input-2')).not.toHaveAttribute('aria-invalid', /.*/);

  // The scanner opens in its own place and closes the words.
  await page.getByTestId('scan-qr-btn').click();
  await expect(page.getByTestId('word-input-0')).toHaveCount(0);
  await expect(page.getByTestId('enter-words-btn')).toBeVisible();
  await expect(page.getByTestId('scan-viewfinder')).toBeVisible();
  await page.getByTestId('enter-words-btn').click();
  await expect(page.getByTestId('scan-viewfinder')).toHaveCount(0);

  await page.getByTestId('words-cancel-btn').click();
  await expect(page.getByTestId('word-input-0')).toHaveCount(0);
  await expect(page.getByTestId('enter-words-btn')).toBeVisible();
  expect(await placeOf(page, 'scan-qr-btn')).toEqual(below);
  await expect(page.getByTestId('status')).toHaveText('idle');
});

test('the scanner asks for the camera only when it opens; without one it says so inside its box', async ({
  page,
}) => {
  await page.addInitScript(() => {
    (window as unknown as { __gum: number }).__gum = 0;
    const md = navigator.mediaDevices;
    if (md) {
      md.getUserMedia = async () => {
        (window as unknown as { __gum: number }).__gum += 1;
        throw new DOMException('denied', 'NotAllowedError');
      };
    }
  });
  await page.goto('/');
  await page.waitForTimeout(300);
  expect(await page.evaluate(() => (window as unknown as { __gum: number }).__gum)).toBe(0);
  await page.getByTestId('scan-qr-btn').click();
  await expect(page.getByTestId('scan-camera-error')).toHaveText('Camera unavailable — paste the link above instead.');
  // Asked now (the DEV build's StrictMode mounts effects twice, so "once" is not the claim here).
  expect(await page.evaluate(() => (window as unknown as { __gum: number }).__gum)).toBeGreaterThan(0);
  const box = await page.getByTestId('scan-viewfinder').boundingBox();
  expect(box!.width).toBeGreaterThan(200);
  expect(Math.abs(box!.width - box!.height)).toBeLessThan(2); // the same square box, error or not
  await page.getByTestId('scan-cancel-btn').click();
  await expect(page.getByTestId('scan-qr-btn')).toBeVisible();
});

test('a code entry holds the home; its Cancel stays live and brings the home back as it was', async ({ page }) => {
  await page.goto('/');
  await holdEntries(page);
  await page.getByTestId('room-sas-input').fill('4827');
  const fieldBefore = await placeOf(page, 'room-sas-input');
  await page.getByTestId('join-room-sas-btn').click();
  await expect(page.getByTestId('status')).toHaveText('joining');
  // Cancel takes Join's slot without moving the field's edge.
  expect(await placeOf(page, 'room-sas-input')).toEqual(fieldBefore);
  // Every held control looks held — the link field's edge too.
  await expect(page.locator('.hs-linkfield')).toHaveClass(/hs-linkfield--held/);

  // Held: nothing on the home can be reached — except the code's Cancel, in Join's place.
  await expect(page.getByTestId('code-cancel-btn')).toBeFocused();
  expect(await reachable(page, 'code-cancel-btn')).toBe(true);
  for (const id of ['room-sas-input', 'link-input', 'enter-words-btn', 'scan-qr-btn', 'privacy-toggle']) {
    expect(await reachable(page, id), id).toBe(false);
  }
  await expect(page.getByTestId('join-room-sas-btn')).toBeHidden();

  await page.getByTestId('code-cancel-btn').click();
  await expect(page.getByTestId('status')).toHaveText('idle');
  await expect(page.getByTestId('room-sas-input')).toHaveValue('');
  expect(await reachable(page, 'privacy-toggle')).toBe(true);
  await expect(page.getByTestId('code-cancel-btn')).toBeHidden();
  expect(await reachable(page, 'code-cancel-btn')).toBe(false);
  await expect(page.locator('.hs-linkfield')).not.toHaveClass(/hs-linkfield--held/);
});

test('a words entry holds the home with the words; their Cancel ends the attempt and collapses them', async ({
  page,
}) => {
  await page.goto('/');
  await holdEntries(page);
  await page.getByTestId('enter-words-btn').click();
  for (const [i, w] of ['bathrobe', 'gadget', 'spider', 'ladder', 'digit'].entries()) {
    await page.getByTestId(`word-input-${i}`).fill(w);
  }
  await expect(page.getByTestId('status')).toHaveText('joining'); // no Connect: the fifth word did it
  expect(await reachable(page, 'words-cancel-btn')).toBe(true);
  expect(await reachable(page, 'word-input-0')).toBe(false);
  expect(await reachable(page, 'link-input')).toBe(false);

  await page.getByTestId('words-cancel-btn').click();
  await expect(page.getByTestId('status')).toHaveText('idle');
  await expect(page.getByTestId('word-input-0')).toHaveCount(0);
  await expect(page.getByTestId('enter-words-btn')).toBeVisible();
});

test('a link entry holds the home; Cancel sits in the field in place of Paste, and the field keeps no link', async ({
  page,
  context,
}) => {
  const inviter = await context.newPage();
  await inviter.goto('/');
  const { link } = await openInvite(inviter);

  await page.goto('/');
  await holdEntries(page);
  await page.getByTestId('link-input').fill(link);
  await page.getByTestId('link-join-btn').click();
  await expect(page.getByTestId('status')).toHaveText('joining');
  await expect(page.getByTestId('link-input')).toHaveValue(''); // the secret left the field at once
  await expect(page.getByTestId('link-cancel-btn')).toBeFocused();
  expect(await reachable(page, 'link-join-btn')).toBe(false);

  await page.getByTestId('link-cancel-btn').click();
  await expect(page.getByTestId('status')).toHaveText('idle');
  await expect(page.getByTestId('link-cancel-btn')).toHaveCount(0);
  expect(await reachable(page, 'link-input')).toBe(true);
});

test('the scanner lets the camera go while the tab is hidden and takes it again when it is back', async ({
  page,
}) => {
  await page.addInitScript(() => {
    const w = window as unknown as { __gum: number; __stopped: number; __hidden: boolean };
    w.__gum = 0;
    w.__stopped = 0;
    w.__hidden = false;
    Object.defineProperty(document, 'visibilityState', { get: () => (w.__hidden ? 'hidden' : 'visible') });
    const md = navigator.mediaDevices;
    if (md) {
      md.getUserMedia = async () => {
        w.__gum += 1;
        const canvas = document.createElement('canvas');
        canvas.width = 64;
        canvas.height = 64;
        canvas.getContext('2d')!.fillRect(0, 0, 64, 64);
        const stream = canvas.captureStream(5);
        for (const track of stream.getTracks()) {
          const stop = track.stop.bind(track);
          track.stop = () => {
            w.__stopped += 1;
            stop();
          };
        }
        return stream;
      };
    }
  });
  await page.goto('/');
  await page.getByTestId('scan-qr-btn').click();
  const counts = (): Promise<{ gum: number; stopped: number }> =>
    page.evaluate(() => {
      const w = window as unknown as { __gum: number; __stopped: number };
      return { gum: w.__gum, stopped: w.__stopped };
    });
  await expect.poll(async () => (await counts()).gum).toBeGreaterThan(0);
  await page.waitForTimeout(300);
  const opened = await counts();
  const live = opened.gum - opened.stopped; // StrictMode in DEV opens and closes once more

  await page.evaluate(() => {
    (window as unknown as { __hidden: boolean }).__hidden = true;
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await expect.poll(async () => (await counts()).stopped).toBe(opened.stopped + live);

  await page.evaluate(() => {
    (window as unknown as { __hidden: boolean }).__hidden = false;
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await expect.poll(async () => (await counts()).gum).toBeGreaterThan(opened.gum);
  await expect(page.getByTestId('scan-camera-error')).toHaveCount(0);
});

test('once the scanner says "Camera unavailable", a tab hidden and shown again does not turn a camera on', async ({
  page,
}) => {
  await page.addInitScript(() => {
    const w = window as unknown as { __gum: number; __hidden: boolean };
    w.__gum = 0;
    w.__hidden = false;
    Object.defineProperty(document, 'visibilityState', { get: () => (w.__hidden ? 'hidden' : 'visible') });
    if (navigator.mediaDevices) {
      navigator.mediaDevices.getUserMedia = async () => {
        w.__gum += 1;
        throw new DOMException('denied', 'NotAllowedError');
      };
    }
  });
  await page.goto('/');
  await page.getByTestId('scan-qr-btn').click();
  await expect(page.getByTestId('scan-camera-error')).toBeVisible();
  await page.waitForTimeout(300);
  const asked = await page.evaluate(() => (window as unknown as { __gum: number }).__gum);
  for (const hidden of [true, false]) {
    await page.evaluate((h) => {
      (window as unknown as { __hidden: boolean }).__hidden = h;
      document.dispatchEvent(new Event('visibilitychange'));
    }, hidden);
  }
  await page.waitForTimeout(500);
  expect(await page.evaluate(() => (window as unknown as { __gum: number }).__gum)).toBe(asked);
  await expect(page.getByTestId('scan-camera-error')).toBeVisible();
});

test('the room code and the link fields end on one edge, at rest and while held', async ({ page }) => {
  await page.goto('/');
  const edges = async (): Promise<[number, number]> => [
    (await placeOf(page, 'room-sas-input')).x + (await placeOf(page, 'room-sas-input')).w,
    await page.locator('.hs-linkfield').evaluate((el) => el.getBoundingClientRect().right + window.scrollX),
  ];
  const [code, link] = await edges();
  expect(Math.abs(code - link)).toBeLessThan(1);
  await holdEntries(page);
  await page.getByTestId('room-sas-input').fill('4827');
  await page.getByTestId('join-room-sas-btn').click();
  await expect(page.getByTestId('code-cancel-btn')).toBeVisible();
  const [heldCode, heldLink] = await edges();
  expect(Math.abs(heldCode - heldLink)).toBeLessThan(1);
  expect(Math.abs(heldCode - code)).toBeLessThan(1);
});
