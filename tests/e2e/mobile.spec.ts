import { test, expect, type BrowserContext, type Page } from '@playwright/test';
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createLink, createWords, fragmentOf, joinByLinkField, pickWords } from './helpers';

/**
 * The PHONE profile (step 6e, the closest thing to a handset without one): WebKit driven with an
 * iPhone device descriptor — iOS User-Agent, phone viewport, touch.
 *
 * What this genuinely covers: the phone's real receive path (site storage — OPFS — on this engine,
 * the RAM fallback where a build lacks it) end to end, the RAM fallback's 200 MB cap (the owner's rule
 * since 2026-09-27: one cap for every device, the disk paths carry the big files — so the User-Agent
 * no longer decides anything), the layout at 390 px, the scanner with no usable camera (it says so and
 * points at the link field above it), joining by typing the link (WebKit grants no clipboard read to a
 * page, so Paste is not driven here) and by the five word fields on touch.
 *
 * What it does NOT cover, and must not be read as covering: real iOS memory pressure, background-tab
 * suspension mid-transfer, camera permissions, or cellular NAT. Playwright's WebKit is WebKitGTK on
 * Linux wearing an iPhone's UA — the same engine family, not the same device. README § Phase B / F1 stay
 * open until a real handset runs them.
 *
 * WebKit needs a STUN server on a host with no mDNS responder (see playwright.config.ts):
 *   E2E_STUN_URLS=stun:127.0.0.1:3478 npx playwright test --project=mobile-webkit
 */

const TMP = join(process.cwd(), 'e2e-tmp-mobile');
/** Just over MAX_BYTES_BLOB (200 MB): what the RAM-only path must refuse before any byte. */
const OVER_RAM_CAP = 210 * 1024 * 1024;

function sha256(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

/** Pair two tabs of this (phone) profile over the link method and return both pages. `receiverQuery`
 *  (e.g. `?forceBlob=1`, DEV-only) steers the receiver onto a specific path. */
async function connectPair(
  context: BrowserContext,
  receiverQuery = '',
): Promise<{ sender: Page; receiver: Page }> {
  const sender = await context.newPage();
  await sender.goto('/');
  const link = await createLink(sender, 'link');
  const receiver = await context.newPage();
  await receiver.goto(`/${receiverQuery}${fragmentOf(link)}`);
  await expect(sender.getByTestId('status')).toHaveText('connected', { timeout: 90_000 });
  await expect(receiver.getByTestId('status')).toHaveText('connected', { timeout: 90_000 });
  return { sender, receiver };
}

test.beforeAll(() => {
  rmSync(TMP, { recursive: true, force: true });
  mkdirSync(TMP, { recursive: true });
});

test('phone · the RAM-only path refuses a file over 200 MB before any byte', async ({ context }) => {
  // A SPARSE file: the receiver refuses on the offer's declared size, so not one byte is ever read
  // from it. Writing 210 MB of real data would only slow the test down to prove the same thing.
  const big = join(TMP, 'over-ram-cap.bin');
  writeFileSync(big, '');
  truncateSync(big, OVER_RAM_CAP);

  const { sender, receiver } = await connectPair(context, '?forceBlob=1');
  await sender.getByTestId('file-input').setInputFiles(big);
  await sender.getByTestId('send-btn').click();

  // Refused, and the reason quotes the RAM cap.
  await expect(receiver.getByTestId('transfer-phase')).toContainText('rejected', { timeout: 30_000 });
  await expect(receiver.getByTestId('transfer-reason')).toContainText('200 MB');
  await expect(receiver.getByTestId('accept-btn')).toHaveCount(0);

  // And the sender never started sending: no bytes counter, same reason shown.
  await expect(sender.getByTestId('transfer-phase')).toContainText('rejected', { timeout: 30_000 });
  await expect(sender.getByTestId('transfer-bytes')).toHaveCount(0);
});

test('phone · a normal transfer completes over the phone\'s real receive path', async ({ context }) => {
  const src = join(TMP, 'note.bin');
  const payload = randomBytes(2 * 1024 * 1024);
  writeFileSync(src, payload);

  const { sender, receiver } = await connectPair(context);
  await sender.getByTestId('file-input').setInputFiles(src);
  await sender.getByTestId('send-btn').click();
  await expect(receiver.getByTestId('transfer-phase')).toContainText('offered', { timeout: 30_000 });

  const downloadPromise = receiver.waitForEvent('download', { timeout: 60_000 });
  await receiver.getByTestId('accept-btn').click();
  const download = await downloadPromise;
  const out = join(TMP, 'note.out');
  await download.saveAs(out);

  await expect(sender.getByTestId('transfer-phase')).toContainText('done', { timeout: 30_000 });
  expect(sha256(readFileSync(out)), 'received bytes match what was sent').toBe(sha256(payload));

  // iOS Safari asks before it saves a download, while the screen already says "Received" — the
  // finished row says so (ui/platform.ts downloadPromptFor; this project carries an iPhone Safari UA).
  await expect(receiver.getByTestId('transfer-phase')).toContainText('done', { timeout: 30_000 });
  await expect(receiver.getByTestId('download-prompt-hint')).toContainText('tap Download');
});

test('phone · nothing overflows a 390 px screen', async ({ page }) => {
  await page.goto('/');
  const overflow = async (where: string): Promise<void> => {
    const [scrollW, clientW] = await page.evaluate(() => [
      document.documentElement.scrollWidth,
      document.documentElement.clientWidth,
    ]);
    // A 1 px slack for sub-pixel rounding; anything more is a real horizontal scrollbar on a phone.
    expect(scrollW, `${where}: horizontal overflow (${scrollW} > ${clientW})`).toBeLessThanOrEqual(clientW + 1);
  };
  await overflow('home');
  await page.getByTestId('enter-words-btn').click();
  await overflow('home, the word fields open');
  await page.getByTestId('scan-qr-btn').click();
  await overflow('home, the viewfinder open');

  await page.getByTestId('invite-btn').click();
  await expect(page.getByTestId('invite-words')).toHaveCount(1, { timeout: 30_000 });
  await overflow('Invite'); // the QR beside the room and the words in two columns are the widest
});

test('phone · the scanner without a camera says so in its box; the link typed into the field joins', async ({
  context,
}) => {
  const sender = await context.newPage();
  await sender.goto('/');
  const link = await createLink(sender, 'qr');

  // A headless profile has no camera, which is also what a real phone gives us when permission is
  // denied: the viewfinder keeps its size and points at the link field above it.
  const receiver = await context.newPage();
  await receiver.goto('/');
  await receiver.getByTestId('scan-qr-btn').click();
  await expect(receiver.getByTestId('scan-camera-error')).toContainText('paste the link above');
  await receiver.getByTestId('scan-cancel-btn').click();
  await expect(receiver.getByTestId('scan-qr-btn')).toBeVisible();
  await joinByLinkField(receiver, link, 'type');

  await expect(sender.getByTestId('status')).toHaveText('connected', { timeout: 90_000 });
  await expect(receiver.getByTestId('status')).toHaveText('connected', { timeout: 90_000 });
  await expect(receiver.getByTestId('auth-state')).toContainText('authenticated');
});

test('phone · the five word fields on touch: the join starts with the fifth word', async ({ context }) => {
  const sender = await context.newPage();
  await sender.goto('/');
  const words = await createWords(sender);
  const receiver = await context.newPage();
  await receiver.goto('/');
  await pickWords(receiver, words);
  await expect(sender.getByTestId('status')).toHaveText('connected', { timeout: 90_000 });
  await expect(receiver.getByTestId('status')).toHaveText('connected', { timeout: 90_000 });
});
