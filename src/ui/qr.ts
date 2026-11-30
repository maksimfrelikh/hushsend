import * as QRCode from 'qrcode';

/**
 * Render a link as a self-contained SVG QR code (string). The QR encodes EXACTLY the link URL
 * (`<origin>/#<token>.<S>`, the rendezvous being the 128-bit token); a scanner reads the same
 * string back, which `parseLink` turns into { rendezvous, secret } — see the round-trip unit test.
 * Dark-on-light so it scans regardless of the app theme; the light card the caller places it on is
 * the quiet zone (QR_OPTIONS). Generation is fully local — nothing about the QR (or the
 * secret it carries) ever reaches the server.
 */
export async function linkToQrSvg(url: string): Promise<string> {
  return QRCode.toString(url, { type: 'svg', ...QR_OPTIONS, color: { dark: '#000000ff', light: '#ffffffff' } });
}

/**
 * No quiet zone drawn by the library: the white tile around the code (app.css `.hs-qr`, its padding —
 * 10px around a 198px code at 375, 16px from 680) IS the quiet zone, so the modules fill the tile as the
 * Invite boards draw it. zxingWasm.test.ts decodes a code drawn with exactly this margin.
 */
export const QR_OPTIONS = { errorCorrectionLevel: 'M', margin: 0 } as const;
