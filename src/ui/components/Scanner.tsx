import { useEffect, useRef, useState, type ReactElement } from 'react';
import { useT } from '../prefs';
import { parseLink, type ParsedLink } from '../../core/link/link';
import { createQrDetector } from '../zxingWasm';

/**
 * A detector that throws on this many frames IN A ROW is broken, not unlucky: the scanner then says
 * the camera is unavailable instead of showing a live picture that will never read anything. An empty
 * frame is not a throw (the detector returns no codes); the native detector's first throw already
 * switched to the ponyfill (`withZxingFallback`), so a run this long means the ponyfill throws too —
 * the 2026-10-01 ABI mismatch was exactly this, on every frame, behind a picture that looked alive.
 * About half a second of frames.
 */
export const SCAN_ERRORS_IN_A_ROW = 30;

/**
 * The QR scanner of the home screen: the viewfinder that replaces "Scan a QR code" in place. The camera
 * is asked for only now — when this mounts — and released when it unmounts (Cancel, the words opened
 * instead, or the join under way) and while the tab is hidden. It reads QR codes from a `getUserMedia` stream with the decoder of
 * `createQrDetector` (`zxingWasm.ts`: the browser's own `BarcodeDetector` where it decodes QR codes, the
 * self-hosted zxing-wasm ponyfill elsewhere, loaded lazily) and hands the FIRST valid hushsend link to
 * `onLink`, once; anything else in front of the camera is ignored.
 *
 * No camera, a refusal, a decoder that cannot load, or one that throws on every frame: the box keeps its
 * size and says so, pointing at the link field above. Cancel lives beside this component (HomeScreen),
 * because it must stay live while the screen is held.
 */
export function Scanner({ onLink }: { onLink: (link: ParsedLink) => void }): ReactElement {
  const t = useT();
  const videoRef = useRef<HTMLVideoElement>(null);
  const [unavailable, setUnavailable] = useState(false);
  const [streaming, setStreaming] = useState(false);
  const onLinkRef = useRef(onLink);
  const found = useRef(false); // one link, once — across a camera reopened after the tab was hidden
  useEffect(() => {
    onLinkRef.current = onLink;
  }, [onLink]);

  // A hidden tab lets the camera go (its light off, nothing read); back in view it opens again.
  const [visible, setVisible] = useState(
    () => typeof document === 'undefined' || document.visibilityState !== 'hidden',
  );
  useEffect(() => {
    const on = (): void => setVisible(document.visibilityState !== 'hidden');
    document.addEventListener('visibilitychange', on);
    return () => document.removeEventListener('visibilitychange', on);
  }, []);

  useEffect(() => {
    // Unavailable stays unavailable: a tab shown again does not turn on a camera nothing can read.
    if (!visible || found.current || unavailable) return;
    let stream: MediaStream | null = null;
    let raf = 0;
    let detector: Awaited<ReturnType<typeof createQrDetector>> | null = null;
    let cancelled = false;
    let errorsInARow = 0;

    const stop = (): void => {
      cancelled = true;
      if (raf) cancelAnimationFrame(raf);
      stream?.getTracks().forEach((tr) => tr.stop());
    };

    const tick = async (): Promise<void> => {
      const video = videoRef.current;
      if (cancelled || !detector || !video) return;
      try {
        const codes = await detector.detect(video);
        errorsInARow = 0;
        for (const c of codes) {
          const parsed = parseLink(c.rawValue);
          if (parsed && !found.current) {
            found.current = true;
            stop(); // the camera is not needed once the link is read
            onLinkRef.current(parsed);
            return;
          }
        }
      } catch {
        errorsInARow += 1;
        if (errorsInARow >= SCAN_ERRORS_IN_A_ROW) {
          stop();
          setUnavailable(true);
          return;
        }
      }
      if (!cancelled) raf = requestAnimationFrame(() => void tick());
    };

    const start = async (): Promise<void> => {
      // Undefined on insecure (non-HTTPS, non-localhost) contexts and some browsers: say so at once
      // rather than throwing on the property access.
      if (!navigator.mediaDevices?.getUserMedia) {
        if (!cancelled) setUnavailable(true);
        return;
      }
      try {
        stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
      } catch {
        if (!cancelled) setUnavailable(true); // refused, or no camera
        return;
      }
      if (cancelled) {
        stream.getTracks().forEach((tr) => tr.stop());
        return;
      }
      const video = videoRef.current;
      if (!video) return;
      video.srcObject = stream;
      try {
        await video.play();
        if (!cancelled) setStreaming(true);
      } catch {
        /* autoplay race — the stream is attached, detection still runs */
      }
      try {
        detector = await createQrDetector();
      } catch {
        if (!cancelled) {
          stop();
          setUnavailable(true);
        }
        return;
      }
      if (!cancelled) raf = requestAnimationFrame(() => void tick());
    };

    void start();
    return () => {
      stop();
      setStreaming(false);
    };
  }, [visible, unavailable]);

  return (
    <div
      className={`hs-viewfinder${unavailable ? ' hs-viewfinder--off' : ''}`}
      data-testid="scan-viewfinder"
    >
      {!unavailable && (
        <video
          ref={videoRef}
          className="hs-viewfinder__video"
          muted
          playsInline
          aria-label={t('scanViewfinderAria')}
          data-testid="scan-video"
        />
      )}
      {unavailable ? (
        <p className="hs-viewfinder__hint hs-viewfinder__hint--alert" role="alert" data-testid="scan-camera-error">
          {t('scanCameraError')}
        </p>
      ) : (
        !streaming && <p className="hs-viewfinder__hint">{t('scanViewfinder')}</p>
      )}
    </div>
  );
}
