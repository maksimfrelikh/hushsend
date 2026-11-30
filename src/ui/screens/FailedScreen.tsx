import { type ReactElement, type ReactNode } from 'react';
import { useSession } from '../SessionProvider';
import { useAppSelector } from '../../store/hooks';
import { formatBytes } from '../../core/transfer/fileTransfer';
import { usePrefs, useT } from '../prefs';
import { Screen, Space, Pill, TextLink, Glyph } from '../ui';
import { onMacDesktop } from '../platform';

/**
 * ONE terminal failure screen with variants, classified from the error text and the method:
 * compromised (SAS / key-confirmation mismatch — the description names the cause THIS side saw),
 * our own code expired while we waited in its room, room not found or code expired, lost the connection
 * to the server (a signaling drop that is not a room answer), nobody came (reconnect), direct path
 * failed (Max privacy — with "Retry with relay"), no path even through the relay (Reliable, most often
 * a peer in Max privacy — "Try again" while the pairing can continue), nobody came to the retry, the
 * missing-relay hint in Reliable, connection lost (an AUTHENTICATED channel died — with the last
 * file's outcome), generic, and the words method, which additionally offers fresh words. "Retry with
 * relay" continues the same pairing once both users tap it, and "Try again" is its name on a side
 * already in Reliable; no other variant offers a retry, because nothing about it would have changed.
 *
 * NOTHING IS SAID TWICE (owner's rule, 2026-09-27): a title, and a description only where it tells the
 * user something the title does not. The mono eyebrows that paraphrased every title are gone, and the
 * raw reason is shown only where it is the one specific fact on the screen (the generic variant, and
 * the connection-lost variant's signal) — everywhere else it only repeated the copy. It stays on the
 * container as `data-reason` for tooling and tests.
 *
 * The reconnect KEY-CHANGED case is the hard stop: it inverts the WHOLE viewport (danger = inversion,
 * never red — App.tsx adds `hs-app--inverted`), and the only action is "Don't connect". No bytes ever
 * flow: only `connected` renders the transfer surface.
 */
export function FailedScreen(): ReactElement {
  const session = useSession();
  const { t, setPrivacyMode } = usePrefs();
  const error = useAppSelector((s) => s.connection.error) ?? '';
  const method = useAppSelector((s) => s.connection.method);
  const reconnectOutcome = useAppSelector((s) => s.dev.reconnect.outcome);
  // Reliable only (Max privacy never requests creds, so this is always false there): the relay this
  // mode exists to provide was not available, which is WHY the attempt behaved like Max privacy.
  const relayUnavailable = useAppSelector((s) => s.connection.relayUnavailable);
  // Max privacy only: the network check found THIS side behind a symmetric NAT (core/natCheck.ts) —
  // the direct variant then names that as the reason.
  const symmetricNat = useAppSelector((s) => s.connection.nat?.verdict === 'symmetric');
  // "Retry with relay": `offered` — this pairing can continue through the relay once both users tap;
  // `active` — this session was that retry, and there is no second one.
  const relayRetry = useAppSelector((s) => s.connection.relayRetry);
  const canContinue = relayRetry === 'offered';
  const peerAsksRelay = useAppSelector((s) => s.connection.peerAsksRelay);
  // Whether this session ever had a file on the wire (the connection-lost variant then shows it).
  const hadTransfer = useAppSelector((s) => s.transfer.phase !== 'idle' && !!s.transfer.fileName);
  // The session came from this page's own codes: only that side is offered new ones. Somebody who
  // joined another person's codes goes home — it must not turn into the inviter.
  const ownCodes = useAppSelector((s) => s.invite.ownSession);

  if (reconnectOutcome === 'key-changed') {
    return (
      <Screen center>
        <div className="hs-failed" data-testid="key-changed" data-reason={error}>
          <Glyph name="warn" size={48} className="hs-failed__glyph" />
          <Space h={24} />
          <h2 className="hs-h2">{t('kcTitle')}</h2>
          <Space h={14} />
          <p className="hs-p hs-p--narrow">{t('kcDesc')}</p>
          <Space h={36} />
          <div className="hs-failed__actions">
            <Pill variant="primary" block testId="reset-btn" onClick={() => session.dispose()}>
              {t('kcAbort')}
            </Pill>
          </div>
        </div>
      </Screen>
    );
  }

  const lower = error.toLowerCase();
  const isMismatch = /(match|man-in-the-middle|tamper|mismatch|compromis)/.test(lower);
  // Not when the owner of a 1:1 room ended it under us: let go of (4013, after a failed attempt) or
  // destroyed (`room-closed` / 4010 'destroyed' — the invite ended). Neither the network nor an expiry,
  // so that reads as the plain "Couldn't connect".
  // Only for a 1:1 room (the words, a link): a 4-digit lobby whose room went keeps "Room not found or
  // code expired".
  const isEndedByOwner =
    method !== 'room' && /code 4013|code 4010: destroyed|ended by its owner/.test(lower);
  // Our own code ran out while we waited in its room with nobody engaged — keyed off the stable
  // WAIT_EXPIRED_REASON marker, and checked BEFORE the joiner's generic not-found/expired below.
  const isWaitExpired = /nobody joined/.test(lower);
  // A room answer: gone (4009 / a dead token), expired (4010), full (4002).
  const isExpired = /(not found|expired|4009|4010|4002|room full)/.test(lower) && !isEndedByOwner;
  // Any OTHER signaling close — 1006 above all: the network or the server went away while pairing.
  // It used to fall into `expired` ("Room not found or code expired — Check the digits") and told a
  // person who typed no digits to check them (docs/history/ux-fixes.md, the Android emulator).
  const isServerLost = /signaling closed/.test(lower) && !isEndedByOwner;
  // Max-privacy STRICT model: a direct ICE failure is terminal (Max-privacy never relays). Surface a
  // hint to switch to Reliable. Keyed off the stable reason DIRECT_FAIL_REASON sets in the core.
  const isDirectFail = /connect directly|max privacy/.test(lower);
  // Reliable held a relay and ICE still found no path — the Reliable side of a mixed pair, above all.
  // Keyed off NO_RELAY_PATH_REASON.
  const isNoRelayPath = /even through the relay/.test(lower);
  // Codeless reconnect: the wait cap fired with nobody at the rendezvous. Keyed off the stable
  // RECONNECT_NO_SHOW_REASON marker the core sets.
  const isNoShow = /did not show up/.test(lower);
  // This side tapped "Retry with relay" and nobody came to the retry rendezvous. Keyed off
  // RELAY_RETRY_NO_SHOW_REASON.
  const isRetryNoShow = /did not join the retry/.test(lower);
  // An AUTHENTICATED channel died after `connected`. Keyed off CONNECTION_LOST_PREFIX
  // (`connection lost: <which signal>`).
  const isLost = lower.startsWith('connection lost');
  // A pairing could not start for lack of WebRTC (WEBRTC_UNAVAILABLE_REASON). The App shows the same copy
  // up front, before any session; this catches a browser that loses it later.
  const isNoWebrtc = /webrtc is not available/.test(lower);

  const variant = isMismatch
    ? 'mismatch'
    : isLost
      ? 'lost'
      : isNoWebrtc
        ? 'noWebrtc'
        : isNoShow
          ? 'noShow'
          : isRetryNoShow
            ? 'retryNoShow'
            : isWaitExpired
            ? 'waitExpired'
            : isExpired
              ? 'expired'
              : isServerLost
                ? 'server'
                : isDirectFail
                  ? 'direct'
                  : isNoRelayPath
                    ? 'noRelayPath'
                    : 'generic';
  // The same hard-stop title for every mismatch; the description says what THIS side actually saw.
  const mismatchDesc = /peer reported a sas mismatch/.test(lower)
    ? t('erSasPeerDesc')
    : /sas rejected/.test(lower)
      ? t('erSasRejectDesc')
      : /key-confirmation mismatch/.test(lower) && method === 'words'
        ? t('erWordsKeyDesc')
        : t('erMismatchDesc');
  const waitCopy =
    method === 'words'
      ? { title: t('waitWordsTitle'), desc: t('waitWordsDesc') }
      : method === 'link' || method === 'qr'
        ? { title: t('waitLinkTitle'), desc: t('waitLinkDesc') }
        : { title: t('waitRoomTitle'), desc: t('waitRoomDesc') };
  // A room answer (gone / expired / full) names what was used to find the room: digits only for a room.
  const expiredCopy =
    method === 'link' || method === 'qr'
      ? { title: t('exLinkTitle'), desc: t('exLinkDesc') }
      : method === 'words'
        ? { title: t('exWordsTitle'), desc: t('exWordsDesc') }
        : { title: t('exTitle'), desc: t('exDesc') };
  const copy = {
    mismatch: { title: t('erMismatchTitle'), desc: mismatchDesc },
    waitExpired: waitCopy,
    noShow: { title: t('noShowTitle'), desc: t('noShowDesc') },
    retryNoShow: { title: t('retryNoShowTitle'), desc: t('retryNoShowDesc') },
    noWebrtc: { title: t('noWebrtcTitle'), desc: t('noWebrtcDesc') },
    expired: expiredCopy,
    server: { title: t('serverLostTitle'), desc: t('serverLostDesc') },
    direct: {
      title: t('directFailTitle'),
      desc: `${symmetricNat ? `${t('directFailSymmetric')} ` : ''}${t(canContinue ? 'directFailHint' : 'directFailStartOver')}`,
    },
    noRelayPath: {
      title: t('erGenericTitle'),
      desc: t(canContinue ? 'noRelayPathRetryHint' : relayRetry === 'active' ? 'noRelayPathAfterRetry' : 'noRelayPathHint'),
    },
    // Title, the file, the signal. A description could not honestly say WHOSE side dropped.
    lost: { title: t('lostTitle'), desc: '' },
    generic: { title: t('erGenericTitle'), desc: '' },
  }[variant];
  // The mono line only where it is the one specific fact: the generic variant's raw reason, and the
  // lost variant's signal (its title already says "lost"). Elsewhere it only repeated the copy.
  const reason =
    variant === 'lost'
      ? error.replace(/^connection lost:\s*/i, '')
      : variant === 'generic'
        ? error
        : undefined;

  return (
    <FailureLayout
      variant={variant}
      rawReason={error}
      title={copy.title}
      desc={copy.desc}
      descTestId={
        variant === 'direct' ? 'direct-fail-hint' : variant === 'noRelayPath' ? 'no-relay-path-hint' : undefined
      }
      extra={
        variant === 'lost' ? (
          // The session was authenticated and is over; what the user still needs is the file.
          hadTransfer ? (
            <LastTransfer />
          ) : null
        ) : canContinue && peerAsksRelay && (variant === 'direct' || variant === 'noRelayPath') ? (
          <p className="hs-p hs-p--narrow" role="status" data-testid="peer-asks-relay">
            {t('peerAsksRelay')}
          </p>
        ) : relayUnavailable ? (
          <p className="hs-p hs-p--muted hs-p--narrow" data-testid="relay-unavailable-hint">
            {t('relayUnavailableHint')}
          </p>
        ) : variant === 'direct' && !symmetricNat && onMacDesktop() ? (
          <p className="hs-p hs-p--muted hs-p--narrow" data-testid="local-network-hint">
            {t('localNetworkHint')}
          </p>
        ) : null
      }
      reason={reason}
      actions={
        variant === 'retryNoShow' ? (
          <>
            <Pill variant="primary" block testId="start-over-btn" onClick={() => void session.startOverWithRelay()}>
              {t('startOver')}
            </Pill>
            <TextLink testId="reset-btn" onClick={() => session.dispose()}>
              {t('backHome')}
            </TextLink>
          </>
        ) : variant === 'noRelayPath' && canContinue ? (
          // Already in Reliable: the same retry, under the name it has on this side.
          <>
            <Pill variant="primary" block testId="retry-relay-btn" onClick={() => void session.retryWithRelay()}>
              {t('retryAgain')}
            </Pill>
            <TextLink testId="reset-btn" onClick={() => session.dispose()}>
              {t('backHome')}
            </TextLink>
          </>
        ) : variant === 'direct' ? (
          // Max privacy could not connect directly: this side asks for the relay, for this visit — the
          // stored mode stays the user's own choice (README § Max-privacy strict model).
          <>
            <Pill
              variant="primary"
              block
              testId="retry-relay-btn"
              onClick={() => {
                setPrivacyMode('reliable', false);
                void session.retryWithRelay();
              }}
            >
              {t('retryRelay')}
            </Pill>
            <TextLink testId="reset-btn" onClick={() => session.dispose()}>
              {t('backHome')}
            </TextLink>
          </>
        ) : variant === 'mismatch' && ownCodes ? (
          // This page's invite ended as compromised: its codes are gone; the way on is new ones.
          <>
            <Pill variant="primary" block testId="start-over-btn" onClick={() => session.regenerate()}>
              {t('startOver')}
            </Pill>
            <TextLink testId="reset-btn" onClick={() => session.dispose()}>
              {t('backHome')}
            </TextLink>
          </>
        ) : // Fresh words fix a CODE problem (wrong, spent, expired) — for the side whose codes they were.
        // A lost connection is not one — the words did their job — and neither is a browser without
        // WebRTC, so both get the plain exit.
        method === 'words' &&
          ownCodes &&
          variant !== 'lost' &&
          variant !== 'noWebrtc' &&
          variant !== 'noRelayPath' ? (
          <>
            <Pill
              variant="primary"
              block
              testId="new-words-btn"
              onClick={() => session.regenerate()}
            >
              {t('newWords')}
            </Pill>
            <TextLink testId="reset-btn" onClick={() => session.dispose()}>
              {t('backHome')}
            </TextLink>
          </>
        ) : (
          <Pill variant="primary" block testId="reset-btn" onClick={() => session.dispose()}>
            {t('backHome')}
          </Pill>
        )
      }
    />
  );
}

/**
 * The connection-lost variant's one fact: what became of the last file. The core fails an in-flight
 * transfer BEFORE it ends the session and leaves the transfer projection in place (see
 * SessionController.onConnectionLost), so this reads the same state the transfer screen did — a file
 * delivered a moment before the other tab closed still says delivered. Nothing when nothing was ever
 * offered on this channel.
 */
function LastTransfer(): ReactElement | null {
  const session = useSession();
  const t = useT();
  const { phase, direction, fileName, totalBytes, transferredBytes, saveNeeded } = useAppSelector(
    (s) => s.transfer,
  );
  if (phase === 'idle' || !fileName) return null;
  const done = phase === 'done';
  const receiving = direction === 'receive';
  const outcome = done
    ? t(receiving ? 'receivedLabel' : 'deliveredLabel')
    : phase === 'rejected'
      ? t('rejectedLabel')
      : phase === 'cancelled'
        ? t('cancelledLabel')
        : t(receiving ? 'notReceivedLabel' : 'notDeliveredLabel');
  const aside =
    done || transferredBytes === 0
      ? formatBytes(totalBytes)
      : `${t('stoppedAt')} ${formatBytes(transferredBytes)}`;
  return (
    <>
      <div
        className={`hs-box hs-failed__transfer${done ? '' : ' hs-box--ended'}`}
        data-testid="last-transfer"
        data-outcome={phase}
      >
        <div className="hs-box__head">
          <span className="hs-box__label">{outcome}</span>
          <span className="hs-box__aside">{aside}</span>
        </div>
        <div className="hs-file">
          <span className="hs-file__name">{fileName}</span>
          {done && <Glyph name="check" size={20} />}
        </div>
      </div>
      {done && saveNeeded && (
        // Received while the page was hidden and not saved yet — the file is still here to save,
        // connection or not.
        <>
          <Space h={12} />
          <div className="hs-failed__actions">
            <Pill
              variant="primary"
              block
              testId="save-file-btn"
              onClick={() => session.saveReceived()}
            >
              {t('saveFile')}
            </Pill>
          </div>
        </>
      )}
    </>
  );
}

/**
 * Shown INSTEAD of the app when this browser has no WebRTC (App.tsx asks core/webrtc/available.ts once,
 * at start). No method can work without it, and the person used to find out only after a link had been
 * made and sent — measured 2026-10-11: both sides then sat on "Agreeing on keys…" until the server
 * expired the room. No action: nothing on this page can fix it; the description says where to go.
 */
export function NoWebRtcScreen(): ReactElement {
  const t = useT();
  return <FailureLayout variant="noWebrtc" title={t('noWebrtcTitle')} desc={t('noWebrtcDesc')} actions={null} />;
}

/** The failure composition shared by every variant (and by the SAS fail-closed restart): glyph,
 *  title, optional description(s), the raw reason where it says something new, the actions column.
 *  `variant` is exposed as `data-variant` for tooling and tests. */
export function FailureLayout({
  variant,
  rawReason,
  title,
  desc,
  descTestId,
  extra,
  reason,
  actions,
}: {
  variant?: string;
  /** The full failure reason, kept on the container for tooling and tests even where the screen
   *  does not show it (see FailedScreen: nothing is said twice). */
  rawReason?: string;
  title: string;
  desc?: string;
  descTestId?: string;
  extra?: ReactNode;
  reason?: string;
  actions: ReactNode;
}): ReactElement {
  return (
    <Screen center>
      <div
        className="hs-failed"
        data-testid="failure"
        data-variant={variant}
        data-reason={rawReason}
      >
        <Glyph name="warn" size={40} className="hs-failed__glyph" />
        <Space h={24} />
        <h2 className="hs-h2">{title}</h2>
        {desc && (
          <>
            <Space h={12} />
            <p className="hs-p hs-p--muted hs-p--narrow" data-testid={descTestId}>
              {desc}
            </p>
          </>
        )}
        {extra && (
          <>
            <Space h={12} />
            {extra}
          </>
        )}
        {reason && (
          <>
            <Space h={16} />
            <span className="hs-reason" data-testid="error">
              {reason}
            </span>
          </>
        )}
        <Space h={36} />
        <div className="hs-failed__actions">{actions}</div>
      </div>
    </Screen>
  );
}
