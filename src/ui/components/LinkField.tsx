import { useContext, useEffect, useRef, useState, type ReactElement } from 'react';
import { useT } from '../prefs';
import { Glyph, Held, MessageLine, Pill, ScreenBusy } from '../ui';
import { parseLink, type ParsedLink } from '../../core/link/link';

/** Whether this browser lets a page read the clipboard on a tap (`navigator.clipboard.readText`).
 *  Without it there is no Paste button: the person pastes from the keyboard and taps Join. */
function canReadClipboard(): boolean {
  return typeof navigator !== 'undefined' && typeof navigator.clipboard?.readText === 'function';
}

/**
 * The invite-link field of the home screen: the field with a text button inside it, Join beside it,
 * and the reserved line under it.
 *
 *  - Paste reads the clipboard; a VALID hushsend link joins at once. Anything else stays in the field
 *    as the person's own text, the line says it is not a link, and Paste becomes Clear (×).
 *  - Typed or pasted from the keyboard, a link waits for Join (or Enter); an invalid one is answered
 *    the same way. Editing the field takes the message away again.
 *  - While the join it started is held, the text button is Cancel — live, outside the held parts,
 *    because `inert` is inherited (`cancelLive`).
 *
 * The link's secret is never kept: the field is emptied BEFORE the join is called, so the value is in
 * no state of this component once the entry begins — and nothing here reaches the store or a log.
 * `onJoin` gets the parsed link, never the text.
 */
export function LinkField({
  onJoin,
  cancelLive,
  onCancel,
}: {
  onJoin: (link: ParsedLink) => void;
  cancelLive: boolean;
  onCancel: () => void;
}): ReactElement {
  const t = useT();
  const [value, setValue] = useState('');
  const [invalid, setInvalid] = useState(false);
  const [paste] = useState(canReadClipboard);
  const input = useRef<HTMLInputElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const busy = useContext(ScreenBusy);

  useEffect(() => {
    if (cancelLive) cancelRef.current?.focus();
  }, [cancelLive]);

  const take = (text: string): void => {
    const parsed = parseLink(text.trim());
    if (!parsed) {
      setValue(text);
      setInvalid(true);
      return;
    }
    setValue('');
    setInvalid(false);
    onJoin(parsed);
  };

  const onPaste = async (): Promise<void> => {
    let text: string;
    try {
      text = await navigator.clipboard.readText();
    } catch {
      input.current?.focus(); // refused: the keyboard's paste still works
      return;
    }
    if (text.trim()) take(text);
  };

  const onClear = (): void => {
    setValue('');
    setInvalid(false);
    input.current?.focus();
  };

  return (
    <>
      {/* noValidate: the browser's own check of a url field would answer instead of our line */}
      <form
        className="hs-form-row"
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          if (value.trim()) take(value);
        }}
      >
        <div className={`hs-linkfield${busy ? ' hs-linkfield--held' : ''}`}>
          <Held grow>
            <input
              ref={input}
              className="hs-input hs-linkfield__input"
              type="url"
              value={value}
              onChange={(e) => {
                setValue(e.target.value);
                setInvalid(false);
              }}
              placeholder={t('linkPlaceholder')}
              aria-label={t('linkAria')}
              aria-invalid={invalid || undefined}
              aria-describedby={invalid ? 'hs-link-error' : undefined}
              data-testid="link-input"
              autoComplete="off"
              autoCapitalize="off"
              spellCheck={false}
            />
          </Held>
          {cancelLive ? (
            <button
              ref={cancelRef}
              type="button"
              className="hs-fieldbtn"
              data-testid="link-cancel-btn"
              onClick={onCancel}
            >
              {t('cancel')}
            </button>
          ) : invalid ? (
            <Held inline>
              <button
                type="button"
                className="hs-fieldbtn"
                aria-label={t('clear')}
                data-testid="link-clear-btn"
                onClick={onClear}
              >
                <Glyph name="x" size={20} />
              </button>
            </Held>
          ) : paste ? (
            <Held inline>
              <button
                type="button"
                className="hs-fieldbtn"
                data-testid="link-paste-btn"
                onClick={() => void onPaste()}
              >
                {t('paste')}
              </button>
            </Held>
          ) : null}
        </div>
        {/* The same slot as the room code's Join / Cancel, so both fields end on one edge. */}
        <div className="hs-slot">
          <div>
            <Held inline>
              <Pill
                type="submit"
                variant={value.trim() ? 'primary' : 'secondary'}
                testId="link-join-btn"
                disabled={!value.trim()}
              >
                {t('joinBtn')}
              </Pill>
            </Held>
          </div>
          <div className="hs-slot__off" aria-hidden="true" inert>
            <Pill tabIndex={-1}>{t('cancel')}</Pill>
          </div>
        </div>
      </form>
      <div className="hs-space" style={{ height: 6 }} aria-hidden="true" />
      <MessageLine id="hs-link-error" testId="link-error">
        {invalid ? t('linkInvalid') : ''}
      </MessageLine>
    </>
  );
}
