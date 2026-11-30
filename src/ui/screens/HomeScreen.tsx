import {
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactElement,
} from 'react';
import { useSession } from '../SessionProvider';
import { usePrefs, useT } from '../prefs';
import {
  Screen,
  ScreenBusy,
  Space,
  Pill,
  TextLink,
  IconButton,
  Collapsible,
  Glyph,
  Held,
} from '../ui';
import { WordPicker } from '../components/WordPicker';
import { LinkField } from '../components/LinkField';
import { Scanner } from '../components/Scanner';
import { loadRecentDevices, deviceLabel, forgetDevice } from '../recentDevices';
import { useAppDispatch } from '../../store/hooks';
import { historyActions } from '../../store/historySlice';
import type { PinEntry } from '../../core/keystore';
import type { ParsedLink } from '../../core/link/link';

/** What started the entry the screen is held for — where its Cancel sits. */
type Entry = 'code' | 'link' | 'words' | 'scan' | 'reconnect';

/**
 * The idle home: the title, Max privacy / Reliable, the block that joins somebody else's invite — in
 * this order: the room code, the link, the code words, the scanner — then "Invite someone" (the
 * Invite screen: screens/InviteScreen.tsx), Reconnect (only with a paired device) and About. Every
 * action calls the coordinator (`useSession()`), which moves the FSM off `idle` and hands the screen
 * to the router.
 *
 * "Enter code words" and "Scan a QR code" each REPLACE their own button in place — five word fields,
 * or the viewfinder — and collapse with Cancel; opening one closes the other. The camera is asked
 * for only when the viewfinder opens. Messages sit in reserved lines (under the link field, under the
 * word fields, inside the viewfinder), so nothing moves but what a person opened.
 *
 * Starting an entry holds the screen as every screen is held (screens/pacing.ts: `inert`, the
 * disabled look) — EXCEPT the Cancel of that entry, which stays live and cancels the attempt
 * (`cancelAttempt`) back to this screen as it was. `inert` is inherited, so this screen holds its parts
 * itself (Screen `holdSelf`, <Held>) and leaves that one Cancel outside them: in the link field in
 * place of Paste (also for a link opened from the address bar), under the word fields, under the
 * viewfinder, and in place of the room code's Join.
 */
export function HomeScreen(): ReactElement {
  const session = useSession();
  const t = useT();
  const busy = useContext(ScreenBusy);
  const [panel, setPanel] = useState<'none' | 'words' | 'scan'>('none');
  const [entry, setEntry] = useState<Entry | null>(null);
  // Remounting the entry parts is how "back as it was" empties them (the code, the link, the words).
  const [generation, setGeneration] = useState(0);

  // An entry ends (the screen is no longer held): forget which one it was.
  useEffect(() => {
    if (!busy) setEntry(null);
  }, [busy]);

  // The one live Cancel while held: the entry's own, or the link field's for a link that came from
  // the address bar (no entry of ours). Reconnect has none: its wait screen has Back.
  const live: Entry | null = busy ? (entry ?? 'link') : null;

  const cancel = (): void => {
    session.cancelAttempt();
    setPanel('none');
    setEntry(null);
    setGeneration((g) => g + 1);
  };

  const joinLink = (link: ParsedLink, method: 'link' | 'qr'): void => {
    setEntry(method === 'qr' ? 'scan' : 'link');
    void session.joinLinkSession(link.rendezvous, link.secret, method);
  };

  return (
    <Screen holdSelf>
      <Held>
        <h1 className="hs-h1">{t('homeTitle')}</h1>
        <Space h={32} />
        <ModeControl />
      </Held>
      <Space h={10} />

      <div key={`code-${generation}`}>
        <CodeEntry
          cancelLive={live === 'code'}
          onJoin={(code) => {
            setEntry('code');
            void session.joinRoomSession(code);
          }}
          onCancel={cancel}
        />
      </div>
      <Space h={10} />
      <div key={`link-${generation}`}>
        <LinkField
          cancelLive={live === 'link'}
          onCancel={cancel}
          onJoin={(link) => joinLink(link, 'link')}
        />
      </div>
      <Space h={6} />

      {panel === 'words' ? (
        <div key={`words-${generation}`}>
          <WordPicker
            onComplete={(words) => {
              setEntry('words');
              void session.joinWordsSession(words);
            }}
          />
          <PanelCancel live={live === 'words'} onClick={live === 'words' ? cancel : () => setPanel('none')} testId="words-cancel-btn" />
        </div>
      ) : (
        <Held>
          <Pill block testId="enter-words-btn" onClick={() => setPanel('words')}>
            {t('orWords')}
          </Pill>
        </Held>
      )}
      <Space h={10} />
      {panel === 'scan' ? (
        <div>
          <Held>
            <Scanner onLink={(link) => joinLink(link, 'qr')} />
          </Held>
          <PanelCancel live={live === 'scan'} onClick={live === 'scan' ? cancel : () => setPanel('none')} testId="scan-cancel-btn" />
        </div>
      ) : (
        <Held>
          <Pill block testId="scan-qr-btn" onClick={() => setPanel('scan')}>
            <Glyph name="scan" size={18} />
            {t('scanQr')}
          </Pill>
        </Held>
      )}

      <Held>
        <Space h={32} />
        <Pill variant="primary" block testId="invite-btn" onClick={() => session.startInvite()}>
          {t('inviteBtn')}
        </Pill>
        <PairedDevices
          onReconnect={(id) => {
            setEntry('reconnect');
            void session.reconnectTo(id);
          }}
        />
        <About />
      </Held>
    </Screen>
  );
}

/** The Cancel under the word fields / the viewfinder: collapses the panel, or — the one live control
 *  while the screen is held for this entry — cancels the attempt. Held like the rest otherwise. */
function PanelCancel({
  live,
  onClick,
  testId,
}: {
  live: boolean;
  onClick: () => void;
  testId: string;
}): ReactElement {
  const t = useT();
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (live) ref.current?.querySelector('button')?.focus();
  }, [live]);
  const link = (
    <TextLink testId={testId} onClick={onClick}>
      {t('cancel')}
    </TextLink>
  );
  return <div ref={ref}>{live ? link : <Held>{link}</Held>}</div>;
}

/** "Room code" over the four digits and Join. While the join is held, Join's place is Cancel. */
function CodeEntry({
  onJoin,
  cancelLive,
  onCancel,
}: {
  onJoin: (code: string) => void;
  cancelLive: boolean;
  onCancel: () => void;
}): ReactElement {
  const t = useT();
  const [code, setCode] = useState('');
  const cancelRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (cancelLive) cancelRef.current?.focus();
  }, [cancelLive]);
  const digits = (v: string): string => v.replace(/\D/g, '').slice(0, 4);
  const ok = /^\d{4}$/.test(code);
  const join = (): void => {
    if (ok) onJoin(code);
  };
  return (
    <>
      <Held>
        <label className="hs-label hs-field-label" htmlFor="hs-room-code">
          {t('roomCodeLabel')}
        </label>
      </Held>
      <form
        className="hs-form-row"
        onSubmit={(e) => {
          e.preventDefault();
          join();
        }}
      >
        <Held grow>
          <input
            id="hs-room-code"
            className="hs-input hs-input--code"
            value={code}
            onChange={(e) => setCode(digits(e.target.value))}
            placeholder="————"
            inputMode="numeric"
            pattern="[0-9]*"
            maxLength={4}
            aria-label={t('roomCodeAria')}
            data-testid="room-sas-input"
            autoComplete="off"
          />
        </Held>
        {/* Join and Cancel share one slot as wide as the wider of the two, so the field keeps its
            width when Cancel takes Join's place; the one not in use is hidden and unreachable. */}
        <div className="hs-slot">
          <div className={cancelLive ? 'hs-slot__off' : undefined} aria-hidden={cancelLive || undefined}>
            <Held inline on={cancelLive}>
              <Pill
                type="submit"
                variant={ok ? 'primary' : 'secondary'}
                testId="join-room-sas-btn"
                disabled={!ok}
              >
                {t('joinBtn')}
              </Pill>
            </Held>
          </div>
          <div
            className={cancelLive ? undefined : 'hs-slot__off'}
            aria-hidden={!cancelLive || undefined}
            inert={!cancelLive}
          >
            <Pill ref={cancelRef} testId="code-cancel-btn" onClick={onCancel}>
              {t('cancel')}
            </Pill>
          </div>
        </div>
      </form>
    </>
  );
}

/**
 * Reconnect is SYMMETRIC and codeless: each side taps Reconnect on the other's row, both derive the
 * same rendezvous from the pairing secret and meet there. Nothing to type. The section exists only
 * once a device has been pinned — no title and no empty state without one.
 */
function PairedDevices({ onReconnect }: { onReconnect: (pairingId: string) => void }): ReactElement | null {
  const session = useSession();
  const t = useT();
  const dispatch = useAppDispatch();
  // Paired devices are read from the keystore (the source of pins), not from localStorage.
  const [devices, setDevices] = useState<PinEntry[]>([]);
  const [confirmForget, setConfirmForget] = useState(false);
  const refreshDevices = useCallback(() => {
    let alive = true;
    void loadRecentDevices().then((d) => {
      if (alive) setDevices(d);
    });
    return () => {
      alive = false;
    };
  }, []);
  useEffect(refreshDevices, [refreshDevices]);

  const onForgetAll = (): void => {
    void session.resetIdentity(); // wipes keystore pins (+ regenerates identity)
    dispatch(historyActions.forgotten()); // and the in-memory (session-only) transfer history
    setDevices([]);
  };
  const onForgetOne = (d: PinEntry): void => {
    setDevices((list) => list.filter((x) => x.peerPublicKey !== d.peerPublicKey));
    void forgetDevice(d.peerPublicKey).then(refreshDevices);
  };

  if (devices.length === 0) return null;
  return (
    <div data-testid="reconnect-section">
      <Space h={40} />
      <h3 className="hs-h3">{t('reconnectSection')}</h3>
      <Space h={8} />
      {devices.map((d, i) => {
        const label = deviceLabel(d);
        return (
          <div key={d.pairingId} className="hs-device">
            <div className="hs-device__body">
              <div className="hs-device__label">{label}</div>
              <span className="hs-device__fp">{d.peerPublicKey.slice(0, 16)}…</span>
            </div>
            <Pill
              size="sm"
              testId={i === 0 ? 'reconnect-btn' : undefined}
              onClick={() => onReconnect(d.pairingId)}
            >
              {t('reconnectAction')}
            </Pill>
            <IconButton
              glyph="x"
              label={`${t('forgetDevice')} ${label}`}
              className="hs-iconbtn--edge"
              onClick={() => onForgetOne(d)}
            />
          </div>
        );
      })}
      <Space h={4} />
      {/* One tap used to wipe every pin at once (and a stray one did, on the iPhone simulator):
          the row now asks first, in place — no dialog. Cancel takes the focus, the safe default. */}
      {confirmForget ? (
        <div className="hs-confirm" role="group" aria-label={t('forgetPins')} data-testid="forget-confirm">
          <p className="hs-p">{t('forgetConfirm')}</p>
          <div className="hs-confirm__actions">
            <Pill
              size="sm"
              variant="primary"
              testId="forget-confirm-btn"
              onClick={() => {
                setConfirmForget(false);
                onForgetAll();
              }}
            >
              {t('forgetConfirmBtn')}
            </Pill>
            <Pill size="sm" autoFocus testId="forget-cancel-btn" onClick={() => setConfirmForget(false)}>
              {t('cancel')}
            </Pill>
          </div>
        </div>
      ) : (
        <TextLink align="start" testId="reset-identity-btn" onClick={() => setConfirmForget(true)}>
          {t('forgetPins')}
        </TextLink>
      )}
    </div>
  );
}

function About(): ReactElement {
  const t = useT();
  return (
    <>
      <Space h={40} />
      <h3 className="hs-h3">{t('aboutTitle')}</h3>
      <Space h={8} />
      <Collapsible title={t('aboutMaxTitle')}>
        <p>{t('privacyDesc')}</p>
        <p>{t('privacyDescReliable')}</p>
        <p>{t('aboutMaxBoth')}</p>
      </Collapsible>
      {/*
        What the NETWORK can see — the two exposures cryptography inside the app cannot remove
        (README § Risk 3b and § Risk 4), stated where someone decides whether to use this at all. A
        collapsed item on purpose: both facts are PERMANENT properties, not events, and an always-open
        warning would train people to dismiss the rows that DO signal events (the transfer path rows).
      */}
      <Collapsible title={t('netTitle')} testId="network-exposure">
        <p>{t('netSummary')}</p>
        <p>{t('netSni')}</p>
        <p>{t('netDirect')}</p>
        <p>{t('netAdvice')}</p>
      </Collapsible>
      <Collapsible title={t('aboutReconnectTitle')}>
        <p>{t('aboutReconnectBody')}</p>
      </Collapsible>
    </>
  );
}

/**
 * Max privacy / Reliable as a two-word radio group with a one-line description (step 6d, functional).
 * Max privacy: connections stay direct, never relayed — a direct path that cannot come up fails
 * terminally. Reliable: if a direct path fails the connection may fall back through a TURN relay,
 * which carries only end-to-end-encrypted traffic. Neither hides your IP from the PEER; the long
 * texts live in "About privacy and security" below. The state is a persisted pref (prefs.tsx,
 * default Max) read at pairing start, so a flip affects the NEXT connection.
 *
 * Keyboard: the checked radio is the tab stop, arrows move the selection (WAI-ARIA radio group).
 */
function ModeControl(): ReactElement {
  const t = useT();
  const { privacyMode, setPrivacyMode } = usePrefs();
  const max = privacyMode === 'max';
  const onKey = (e: KeyboardEvent<HTMLButtonElement>): void => {
    if (['ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight'].includes(e.key)) {
      e.preventDefault();
      const next = max ? 'reliable' : 'max';
      setPrivacyMode(next);
      const el = e.currentTarget.parentElement?.querySelector<HTMLButtonElement>(
        `[data-mode="${next}"]`,
      );
      el?.focus();
    }
  };
  return (
    <div className="hs-mode">
      <div role="radiogroup" aria-label={t('modeGroup')} className="hs-mode__group">
        <button
          type="button"
          role="radio"
          aria-checked={max}
          tabIndex={max ? 0 : -1}
          className="hs-mode__radio"
          data-mode="max"
          data-testid="privacy-toggle"
          onClick={() => setPrivacyMode('max')}
          onKeyDown={onKey}
        >
          {t('modeMax')}
        </button>
        <button
          type="button"
          role="radio"
          aria-checked={!max}
          tabIndex={max ? -1 : 0}
          className="hs-mode__radio"
          data-mode="reliable"
          data-testid="privacy-reliable"
          onClick={() => setPrivacyMode('reliable')}
          onKeyDown={onKey}
        >
          {t('modeReliable')}
        </button>
      </div>
      <p className="hs-mode__desc" data-testid="privacy-desc">
        {max ? t('modeMaxDesc') : t('modeReliableDesc')}
      </p>
    </div>
  );
}
