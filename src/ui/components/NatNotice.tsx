import { useContext, useEffect, useId, useRef, useState, type ReactElement } from 'react';
import { useFocusTrap } from 'stark-ui-kit/react';
import type { NatCheckResult } from '../../core/natCheck';
import { useT } from '../prefs';
import { Glyph, ScreenBusy } from '../ui';

/**
 * The network check's verdict on the Invite screen (core/natCheck.ts): this network is behind a
 * symmetric NAT, so Max privacy will very likely not reach a device on another network from here. The
 * reserved line under the title says it short, with an info button; the full text opens in a popover
 * over the page — inverted (`--ink` on `--ink-fg`), a 1px edge of the page colour, a small tip at the
 * button, no shadow and no timer. It closes on its ×, a tap outside it, Esc, or the button again; the
 * focus goes into it and comes back to the button (the kit's `useFocusTrap` holds Tab inside).
 *
 * Nothing for `direct`, `unknown` or no answer yet — the line stays, empty. Advisory: it changes
 * nothing by itself.
 *
 * Where the popover sits is a layout the CSS cannot reach from the button alone: on a phone it spans
 * the screen less 8px each side (`wide` false — positioned in the title block, which is the column), and
 * from 680px it is 360px wide starting at the button (positioned at the button). The tip is always at
 * the button.
 */
export function NatNotice({ nat, wide }: { nat: NatCheckResult | null; wide: boolean }): ReactElement {
  const t = useT();
  const [open, setOpen] = useState(false);
  const btn = useRef<HTMLButtonElement>(null);
  const pop = useRef<HTMLDivElement>(null);
  const id = useId();
  const symmetric = nat?.verdict === 'symmetric';
  useFocusTrap(pop, open);

  const close = (refocus: boolean): void => {
    setOpen(false);
    if (refocus) btn.current?.focus();
  };

  useEffect(() => {
    if (!open) return;
    pop.current?.querySelector<HTMLButtonElement>('button')?.focus();
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        e.preventDefault();
        close(true);
      }
    };
    const onDown = (e: PointerEvent): void => {
      const target = e.target as Node;
      if (pop.current?.contains(target) || btn.current?.contains(target)) return;
      close(false);
    };
    document.addEventListener('keydown', onKey);
    document.addEventListener('pointerdown', onDown);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('pointerdown', onDown);
    };
  }, [open]);

  useEffect(() => {
    if (!symmetric) setOpen(false);
  }, [symmetric]);

  // The screen is held (an attempt began): the popover closes rather than stay open inside `inert`
  // with the focus lost in it.
  const busy = useContext(ScreenBusy);
  useEffect(() => {
    if (busy) setOpen(false);
  }, [busy]);

  const full = nat?.ipv6 ? `${t('natWarning')} ${t('natWarningIpv6')}` : t('natWarning');
  const popover = open ? (
    <div
      ref={pop}
      id={id}
      role="dialog"
      aria-label={t('natInfoAria')}
      className={`hs-popover${wide ? ' hs-popover--at' : ' hs-popover--span'}`}
      data-testid="nat-popover"
    >
      {wide && <i className="hs-popover__tip" aria-hidden="true" />}
      <span className="hs-popover__text">{full}</span>
      <button
        type="button"
        className="hs-popover__close"
        aria-label={t('close')}
        data-testid="nat-popover-close"
        onClick={() => close(true)}
      >
        <Glyph name="x" size={20} />
      </button>
    </div>
  ) : null;

  return (
    <>
      <div className="hs-msg">
        {symmetric && (
          <span className="hs-msg__nat" data-testid="nat-warning">
            <span role="alert">{t('natShort')}</span>
            <span className="hs-info">
              <button
                ref={btn}
                type="button"
                className="hs-info__btn"
                aria-label={t('natInfoAria')}
                aria-expanded={open}
                aria-controls={open ? id : undefined}
                data-testid="nat-info-btn"
                onClick={() => (open ? close(true) : setOpen(true))}
              >
                <span className="hs-info__circle">
                  <Glyph name="info" size={18} />
                </span>
              </button>
              {open && !wide && <i className="hs-popover__tip hs-popover__tip--btn" aria-hidden="true" />}
              {wide && popover}
            </span>
          </span>
        )}
      </div>
      {!wide && popover}
    </>
  );
}
