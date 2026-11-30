/**
 * Copy table for the screens. ENGLISH ONLY for now: every key carries `en`; `ru` is optional and
 * the translator falls back to `en` when it is missing, so the EN|RU switch stays hidden until the
 * Russian half is complete (prefs.tsx keeps the language state, the header shows no switch). New
 * strings get `en` only. Copy is the owner's placeholder, taken from the design canvas
 * boards (see README § UI) except the security sentences, which are the ones the
 * threat model needs said in exactly these words.
 *
 * Pure UI copy — no security-relevant text routes through here in a way tests depend on: the
 * authenticated-state descriptor is a fixed English technical string (TransferScreen
 * `authStateText`), so the e2e substring contract ('authenticated' / 'SAS' / 'reconnect') holds
 * regardless of the selected language.
 */
export type Lang = 'en' | 'ru';

type Entry = { en: string; ru?: string };

export const STR = {
  // --- global ---
  back: { en: 'Back', ru: 'Назад' },
  themeToggle: { en: 'Switch theme' },

  // --- home ---
  homeTitle: { en: 'Secure file transfer' },
  modeGroup: { en: 'Connection mode' },
  modeMax: { en: 'Max privacy', ru: 'Макс. приватность' },
  modeReliable: { en: 'Reliable' },
  modeMaxDesc: {
    en: 'Files travel only between the two devices. If no direct path exists, it does not connect.',
  },
  modeReliableDesc: {
    en: 'If no direct path exists, encrypted traffic is relayed through a server that cannot read it.',
  },
  inviteBtn: { en: 'Invite someone', ru: 'Пригласить' },
  joinBtn: { en: 'Join', ru: 'Войти' },
  roomCodeAria: { en: '4-digit room code', ru: 'Код комнаты' },
  // The link field: Paste reads the clipboard (and joins at once with a valid link), Clear empties the
  // field after an invalid one; the line under it says why.
  linkPlaceholder: { en: 'Invite link' },
  linkAria: { en: 'Invite link' },
  paste: { en: 'Paste' },
  clear: { en: 'Clear' },
  linkInvalid: { en: 'That isn’t a valid hushsend link.', ru: 'Это не похоже на ссылку hushsend.' },
  orWords: { en: 'Enter code words', ru: 'Ввести кодовые слова' },
  scanQr: { en: 'Scan a QR code', ru: 'Сканировать QR-код' },
  // Reconnect is symmetric and codeless: tap Reconnect on both devices, they meet by themselves.
  reconnectSection: { en: 'Reconnect' },
  reconnectAction: { en: 'Reconnect', ru: 'Переподключить' },
  forgetDevice: { en: 'Forget' },
  forgetPins: { en: 'Forget pinned devices', ru: 'Забыть устройства' },
  /** Asked in the row itself before the one irreversible action on the home screen. */
  forgetConfirm: { en: 'Forget every paired device? Each will have to pair again.' },
  forgetConfirmBtn: { en: 'Forget all' },

  // --- home · About privacy and security (collapsible items) ---
  aboutTitle: { en: 'About privacy and security' },
  aboutMaxTitle: { en: 'What Max privacy changes' },
  privacyDesc: {
    en: 'On: always direct, peer-to-peer. Your peer sees your IP; never relayed through a server — even if that means not connecting. Transfers are padded so their size shows a range, not the exact file (costs up to 12% extra data).',
    ru: 'Вкл: всегда напрямую, точка-точка. Собеседник видит ваш IP; никогда через сервер — даже если соединиться не выйдет. Объём передачи выравнивается, чтобы виден был диапазон, а не точный размер файла (до 12% лишнего трафика).',
  },
  privacyDescReliable: {
    en: 'Off (reliable): if a direct path fails it falls back through a server, so it connects where Max privacy would give up. Your peer still sees your IP either way; the relay only carries end-to-end-encrypted traffic it cannot read.',
    ru: 'Выкл (надёжно): если напрямую не вышло — идёт через сервер, поэтому соединяется там, где «Макс. приватность» сдалась бы. Собеседник всё равно видит ваш IP; relay несёт только сквозь-шифрованный трафик и прочитать его не может.',
  },
  aboutMaxBoth: {
    en: 'In both modes a server introduces the two browsers to each other and then drops out. It never sees a file byte, a secret word or a link secret.',
  },
  /**
   * What the NETWORK can see — the two exposures that are inherent to a direct browser-to-browser
   * transfer and that no amount of cryptography inside the app removes. README § Risk 3b and § Risk 4.
   * Both facts are observable from ONE side, with no cooperation from anyone, and neither is visible
   * anywhere else in the UI. Deliberately NOT an alarm: a permanent property, so it lives as a
   * collapsed item with one concrete action at the end.
   */
  netTitle: { en: 'What your network can still see', ru: 'Что всё равно видит ваша сеть' },
  netSummary: { en: 'That you opened hushsend, and who you connected to — never what you sent.' },
  netSni: {
    en: 'Opening this page reveals its address to your internet provider in the clear, before any encryption of the page itself. So the fact that you used a private file-transfer tool is visible to whoever watches your connection — even if nothing is ever sent.',
    ru: 'При открытии этой страницы её адрес уходит вашему интернет-провайдеру в открытом виде — до того, как начинается шифрование самой страницы. То есть сам факт, что вы пользовались инструментом приватной передачи файлов, виден тому, кто наблюдает за вашим соединением, даже если вы ничего не отправите.',
  },
  netDirect: {
    en: 'In Max privacy the transfer goes straight between the two of you, so each side’s provider sees a direct connection to the other side’s address. Establishing that two people were in contact needs data from ONE of the two networks only. The contents cannot be read; the fact of contact cannot be denied.',
    ru: 'В режиме макс. приватности передача идёт напрямую между вами двоими, поэтому провайдер каждой стороны видит прямое соединение с адресом другой. Чтобы установить, что два человека были на связи, достаточно данных ОДНОЙ из двух сетей. Содержимое прочитать нельзя; сам факт связи — отрицать нельзя.',
  },
  // VPN only, not Tor (owner, 2026-10-11): Tor users are not the audience (README § Decisions), and a
  // WebRTC app is not what Tor Browser is built for.
  netAdvice: {
    en: 'If either of those matters to you, use a VPN — on BOTH sides. One side alone does not help with the second point.',
    ru: 'Если для вас важно любое из этого — используйте VPN, причём с ОБЕИХ сторон. Одна сторона от второго пункта не спасает.',
  },
  aboutReconnectTitle: { en: 'How reconnect works' },
  aboutReconnectBody: {
    en: 'A device appears on this page after your first verified connection with it. Tap Reconnect here and on the other device — they find each other. No code is shown or needed. Remove a device to forget its pinned key.',
  },

  // --- network check (core/natCheck.ts): shown on the waiting screens only for a symmetric NAT ---
  /** The Invite screen's line; the full text below opens from its info button. */
  natShort: { en: 'Max privacy may not connect from this network' },
  natInfoAria: { en: 'About this warning' },
  natWarning: {
    en: 'Max privacy will very likely not reach a device on another network from here: this network gives your device a different address for every destination, as mobile data and many VPNs do. Reliable would connect — both sides have to choose it.',
  },
  natWarningIpv6: { en: 'It can still work if your peer’s network has IPv6, as yours does.' },

  // --- shared actions ---
  copy: { en: 'Copy', ru: 'Копировать' },
  copyLink: { en: 'Copy link' },
  copyCode: { en: 'Copy code' },
  copied: { en: 'Copied', ru: 'Скопировано' },
  share: { en: 'Share', ru: 'Поделиться' },

  close: { en: 'Close', ru: 'Закрыть' },

  // --- Invite: the QR, the link, the words and the room at once ---
  inviteTitle: { en: 'Invite' },
  shareTitle: { en: 'Share this link' },
  qrAlt: { en: 'QR code of the invite link' },
  roomTitle: { en: 'Room', ru: 'Комната' },
  roomCaption: { en: 'up to 8 devices' },
  /** the room alone could not reach the server, in the narrow column beside the phone's QR */
  roomNoConnection: { en: 'No connection' },
  codesExpiredTitle: { en: 'These codes expired' },
  codesExpiredDesc: {
    en: 'The QR code, link, words and room code work for 10 minutes. Get new ones to invite a device.',
  },
  newCodes: { en: 'New codes' },
  // the desktop home after a session that connected: no codes are made by themselves (README § Invite)
  codesAgainDesc: { en: 'Get new codes to invite a device.' },
  joinTitle: { en: 'Join' },
  codesLostDesc: { en: 'Check your internet connection. Your codes appear here once it is back.' },

  // --- scan (qr receive): the viewfinder replaces its button on the home ---
  scanViewfinderAria: { en: 'Camera viewfinder' },
  scanViewfinder: { en: 'Point at the code on the other screen' },
  scanCameraError: {
    en: 'Camera unavailable — paste the link above instead.',
    ru: 'Камера недоступна — вставьте ссылку выше.',
  },

  // --- words · read (the Invite screen) ---
  wcrTitle: { en: 'Read these words aloud' },
  attemptsSuffix: { en: 'failed attempts', ru: 'неудачных попыток' },

  // --- words · enter (the five fields on the home) ---
  wordPlaceholder: { en: 'Word' },
  suggestionsAria: { en: 'Suggestions' },
  /** "Word 3: no matching word" / "Words 2 and 4: no matching word" — the line under the fields. */
  wordsErrOne: { en: 'Word' },
  wordsErrMany: { en: 'Words' },
  listAnd: { en: 'and' },
  wordsErrSuffix: { en: 'no matching word' },

  // --- room lobby (mesh: roster + pick whom to connect with) ---
  lobbyRoomTitle: {
    en: 'Share the code, then pick who to connect with',
    ru: 'Поделись кодом и выбери, с кем соединиться',
  },
  roomCodeLabel: { en: 'Room code' },
  lobbyEmpty: {
    en: 'Waiting · share the code so someone can join…',
    ru: 'Ожидание · поделитесь кодом, чтобы кто-то вошёл…',
  },
  lobbyJoined: { en: 'joined', ru: 'вошёл' },
  lobbyBusySuffix: {
    en: 'is busy with another peer — pick someone else.',
    ru: 'занят с другим — выберите другого.',
  },

  // --- connecting ---
  creatingTitle: { en: 'Creating session…', ru: 'Создаём сессию…' },
  joiningTitle: { en: 'Joining…', ru: 'Подключаемся…' },
  pairingTitle: { en: 'Agreeing on keys…', ru: 'Согласуем ключи…' },
  confirmingTitle: { en: 'Verifying…', ru: 'Проверяем…' },

  // --- reconnect wait (the derived rendezvous — nothing to show, nothing to type) ---
  rwTitle: { en: 'Waiting for the other device', ru: 'Ждём другое устройство' },
  rwDesc: { en: 'Open hushsend on it and tap Reconnect on this device’s row.' },

  // --- relay-retry wait (this side tapped "Retry with relay" first) ---
  relayWaitTitle: { en: 'Waiting for your peer' },
  relayWaitDesc: {
    en: 'Ask them to tap “Retry with relay” on their screen. The pairing you started continues — nothing is scanned or typed again.',
  },
  relayWaitFallback: { en: 'If they have closed the page, start over with a new invite.' },
  startOverInstead: { en: 'Start over instead' },

  // --- SAS · reader (shows its phrase and reads it aloud) ---
  sasReaderTitle: { en: 'Read this phrase aloud', ru: 'Прочитайте фразу вслух' },
  /** The only gate on this side: clicking through without hearing the peer is the one way a human
   *  can hand a MITM the session. Stays directly above the confirm button. */
  sasReaderWarn: { en: 'Only continue once you have HEARD your peer say these words back.' },
  sasReaderConfirm: { en: 'They read it back — connect' },
  sasReaderAbort: { en: 'Stop — they don’t have this phrase' },
  // --- SAS · picker (BLIND — identifies the phrase by listening) ---
  sasTitle: { en: 'Which phrase is your peer reading?', ru: 'Какую фразу называет собеседник?' },
  sasGroupAria: { en: 'Phrases' },
  sasConfirm: { en: 'Confirm choice', ru: 'Подтвердить выбор' },
  sasNone: { en: 'None of these match — stop', ru: 'Ни одна не совпадает — остановить' },
  // --- SAS fail-closed (role could not be resolved — missing id; never a functional blind picker) ---
  sasRestartTitle: {
    en: 'Can’t verify safely — restart',
    ru: 'Не удаётся проверить — начните заново',
  },
  sasRestartDesc: {
    en: 'We could not determine who reads and who listens for this verification (the session lost its peer details). Start over so the check is done safely — do not send files until you do.',
    ru: 'Не удалось определить, кто читает, а кто слушает при этой проверке (сессия потеряла данные собеседника). Начните заново, чтобы проверка прошла безопасно — не передавайте файлы до этого.',
  },
  sasRestartBtn: { en: 'Restart verification', ru: 'Начать проверку заново' },

  // --- transfer ---
  trTitle: { en: 'Secure channel open' },
  /** Path attestation rows. Deliberately say what was CHECKED, not what is guaranteed: the check is
   *  advisory. THREE states, and they must stay distinguishable. `unknown` ("could not check") is the
   *  ordinary result on browsers that cannot enumerate their own addresses, Safari above all, and is
   *  not an accusation. `mismatch` ("checked, and it disagreed") is the only positive evidence this
   *  system can produce, so it cannot share a label — nor the `unknown` copy, which blames the browser
   *  and on a mismatch is simply untrue. Both causes are named and the user is given something to do. */
  pathOk: { en: 'direct path confirmed', ru: 'прямой путь подтверждён' },
  pathRelayed: { en: 'relayed through the server' },
  pathRelayedHint: {
    en: 'No direct route between the two devices worked, so Reliable mode sends the encrypted traffic through the relay server. The relay passes it on without being able to read it.',
  },
  pathUnknown: { en: 'direct path not confirmed', ru: 'прямой путь не подтверждён' },
  pathUnknownHint: {
    en: 'Your files are still encrypted end-to-end and unreadable to anyone in between. What could not be confirmed here is WHICH route they took: one of the two browsers did not report enough to check. Safari never does.',
    ru: 'Файлы всё равно зашифрованы сквозным образом и нечитаемы для любого посредника. Не удалось подтвердить только МАРШРУТ: один из двух браузеров не сообщил достаточно данных для проверки. Safari не сообщает их никогда.',
  },
  /** Shown ONLY when two or more STUN servers disagreed about our public address. Never shown for
   *  "they agree" or "nothing to compare": a badge that is always green is a badge people stop
   *  reading, which is the lesson F2 taught. */
  stunDisagree: { en: 'address servers disagree', ru: 'серверы адреса расходятся' },
  stunDisagreeHint: {
    en: 'The servers that tell this browser its own public address gave different answers. That can be honest — a connection with two providers, or a large carrier NAT, genuinely has more than one. It can also mean one of them is not telling the truth, which matters because the route check trusts that address. Your files are encrypted either way.',
    ru: 'Серверы, которые сообщают браузеру его собственный публичный адрес, ответили по-разному. Это бывает честно — при двух провайдерах или крупном операторском NAT адресов действительно несколько. А бывает, что один из них говорит неправду, и это важно: проверка маршрута опирается на этот адрес. Файлы зашифрованы в любом случае.',
  },
  /** Shown while the authenticated connection is in ICE `disconnected` — the progress on screen is
   *  not live then, and a bar that claims otherwise is exactly what README § F2 forbids. */
  interrupted: { en: 'Connection interrupted — waiting for it to come back' },
  pathMismatch: { en: 'route did not match', ru: 'маршрут не совпал' },
  pathMismatchHint: {
    en: 'The address this connection actually used is not one your correspondent listed. Your files are still encrypted end-to-end and unreadable to anyone in between — this is about the ROUTE, not the contents. Two things cause it: some browsers (Safari above all) cannot report the address they were reached on, or something is carrying your connection through itself. If that distinction matters to you, stop here and reconnect over a different network.',
    ru: 'Адрес, по которому реально прошло соединение, не совпал ни с одним из названных вашим собеседником. Файлы всё равно зашифрованы сквозным образом и нечитаемы для любого посредника — речь о МАРШРУТЕ, не о содержимом. Причин две: некоторые браузеры (прежде всего Safari) не могут сообщить адрес, по которому к ним обратились, — либо соединение кто-то пропускает через себя. Если для вас эта разница существенна, остановитесь и переподключитесь через другую сеть.',
  },
  zoneEmpty: { en: 'Tap to add files, or drop them here' },
  zoneMore: { en: 'Add more files' },
  chooseFiles: { en: 'Choose files' },
  fileInputAria: { en: 'Choose files to send' },
  removeFile: { en: 'Remove' },
  sendBtn: { en: 'Send', ru: 'Отправить' },
  fileOne: { en: 'file' },
  fileMany: { en: 'files' },
  sendingTitle: { en: 'Sending' },
  receivingTitle: { en: 'Receiving' },
  /** Every declared byte has crossed but the transfer is not over: in Max privacy the sender is still
   *  pushing the volume padding (up to 12.5% of the file, minutes on a slow link — README § B10,
   *  2026-10-02), in any mode the receiver is still closing its sink and the sender is waiting for
   *  the `received` confirmation. The bar sits at 100% by design; these lines say why. */
  finishingTitle: { en: 'Finishing' },
  finishingPadSend: { en: 'Hiding the file’s size — a little extra data goes out after the file.' },
  finishingPadReceive: { en: 'The sender is hiding the file’s size — a little extra data arrives after the file.' },
  finishingConfirm: { en: 'Waiting for the other side to confirm it has everything.' },
  finishingSave: { en: 'Saving the file.' },
  keepScreenOn: {
    en: 'Keep the screen on and stay on this page until it finishes — a phone that locks or switches apps drops the connection.',
  },
  incomingTitle: { en: 'Incoming file', ru: 'Входящий файл' },
  incomingFrom: { en: 'from', ru: 'от' },
  accept: { en: 'Accept', ru: 'Принять' },
  decline: { en: 'Decline', ru: 'Отклонить' },
  deliveredTitle: { en: 'Delivered', ru: 'Доставлено' },
  receivedTitle: { en: 'Received', ru: 'Получено' },
  endedTitle: { en: 'Transfer ended' },
  rejectedLabel: { en: 'declined', ru: 'отклонено' },
  cancelledLabel: { en: 'cancelled', ru: 'отменено' },
  errorLabel: { en: 'transfer error', ru: 'ошибка передачи' },
  stoppedAt: { en: 'stopped at' },
  cancel: { en: 'Cancel', ru: 'Отмена' },
  newTransfer: { en: 'New transfer', ru: 'Новая передача' },
  /** A received file that finished while the page was hidden waits for this tap (iOS drops a download
   *  started from a hidden page). */
  saveFile: { en: 'Save file' },
  saveFileHint: { en: 'It arrived while this page was in the background. Tap to save it.' },
  /** Safari's own question after a receive (platform.ts `downloadPromptFor`): until it is answered the
   *  file is not saved, while this screen already says "Received". */
  dlAskIos: { en: 'Safari asks whether to download it — tap Download, or the file is not saved.' },
  dlAskMac: {
    en: 'If Safari asks whether to allow downloads from this site, choose Allow — or the file is not saved.',
  },
  closeChannel: { en: 'Close channel', ru: 'Закрыть канал' },

  // --- failed (ONE screen, variants; titles and descriptions only — nothing said twice) ---
  erMismatchTitle: {
    en: 'This channel may be compromised',
    ru: 'Канал может быть скомпрометирован',
  },
  // The description names the cause each side actually saw (docs/history/ux-fixes.md, copy nits): a picker
  // whose reader stopped first never confirmed any phrase, and words / link have no phrase at all.
  erMismatchDesc: {
    en: 'The check that proves you reached your peer failed. Someone may be intercepting — don’t send files.',
    ru: 'Проверка того, что вы соединились именно с собеседником, не прошла. Кто-то может перехватывать — не передавайте файлы.',
  },
  erSasRejectDesc: {
    en: 'The phrases didn’t match. Someone may be intercepting — don’t send files.',
  },
  erSasPeerDesc: {
    en: 'Your peer said the phrases don’t match. Someone may be intercepting — don’t send files.',
  },
  erWordsKeyDesc: {
    en: 'The words didn’t match on both sides — a mistyped word, or someone intercepting. Don’t send files.',
  },
  exTitle: { en: 'Room not found or code expired', ru: 'Комната не найдена или код истёк' },
  exDesc: {
    en: 'No active room has this code, or it has already expired. Check the digits or start your own room.',
    ru: 'Нет активной комнаты с таким кодом, либо он уже истёк. Проверьте цифры или создайте свою комнату.',
  },
  // The same room answers (gone / expired / full) on a link or words pairing, where there are no digits
  // to check: it read "Check the digits" there until 2026-10-11 (docs/test-runs/2026-10-11.md).
  exLinkTitle: { en: 'This link expired or was already used' },
  exLinkDesc: { en: 'A link connects one device, once, within a few minutes. Start again with a new link.' },
  exWordsTitle: { en: 'These words don’t work any more' },
  exWordsDesc: {
    en: 'Code words connect one device, once, within a few minutes. Check the first word, or start again with new words.',
  },
  // WebRTC is switched off in this browser (core/webrtc/available.ts): shown up front instead of the app,
  // and as the failure if a pairing ever gets that far.
  noWebrtcTitle: { en: 'This browser can’t send files' },
  noWebrtcDesc: {
    en: 'hushsend sends files over WebRTC, and it is switched off in this browser — some privacy browsers and settings do that. Open hushsend in a browser with WebRTC on; if someone sent you a link, open that link there.',
  },
  // Our OWN code ran out while we waited in its room with nobody engaged (WAIT_EXPIRED_REASON) — not
  // the joiner's "not found or expired", which asked someone who typed nothing to check the digits.
  waitWordsTitle: { en: 'Your words expired' },
  waitWordsDesc: { en: 'Nobody joined in time. Get new words to try again.' },
  waitLinkTitle: { en: 'Your link expired' },
  waitLinkDesc: { en: 'Nobody opened it in time. Make a new one to try again.' },
  waitRoomTitle: { en: 'The room expired' },
  waitRoomDesc: { en: 'Nobody connected in time. Start a new room to try again.' },
  erGenericTitle: { en: 'Couldn’t connect', ru: 'Не удалось соединиться' },
  // A signaling drop that is not a room answer (1006 above all) — no digits to check, a network to.
  serverLostTitle: { en: 'Lost the connection to the server' },
  serverLostDesc: { en: 'Check your internet connection and start again.' },
  // Max-privacy STRICT model: a direct failure is terminal, never silently relayed (step 6d).
  directFailTitle: { en: 'Couldn’t connect directly', ru: 'Не удалось соединиться напрямую' },
  // The way out is one tap on EACH side: the same pairing continues through the relay once both
  // users ask for it (connectionSlice.relayRetry === 'offered').
  directFailHint: {
    en: 'Retry with relay continues this pairing in Reliable: a server carries the encrypted traffic when no direct path exists. Both of you have to tap it — a relay is used only when both sides ask for it. Nothing is scanned or typed again.',
  },
  // Nothing of the failed attempt can be continued: the button starts a new pairing in Reliable.
  directFailStartOver: {
    en: 'Retry with relay starts over in Reliable, which sends the encrypted traffic through a server when no direct path exists. Your peer has to switch to Reliable too — a relay is used only when both sides allow it.',
  },
  retryRelay: { en: 'Retry with relay' },
  // The peer's own tap, as the untrusted server reports it (connectionSlice.peerAsksRelay).
  peerAsksRelay: { en: 'Your peer has tapped it and is waiting for you.' },
  // Reliable held a relay and still found no path (NO_RELAY_PATH_REASON): most often a peer in Max privacy.
  noRelayPathHint: {
    en: 'No path worked, not even through the relay. A relay is used only when both sides allow it — if your peer is in Max privacy, ask them to switch to Reliable too.',
  },
  // The same failure while the pairing can still continue: the peer's tap, then this side's.
  noRelayPathRetryHint: {
    en: 'No path worked, not even through the relay. A relay is used only when both sides ask for it — if your peer is in Max privacy, ask them to tap “Retry with relay”, then tap Try again here. Nothing is scanned or typed again.',
  },
  // …and after the retry: both sides allowed the relay, so the peer's mode is no longer the reason.
  noRelayPathAfterRetry: {
    en: 'No path worked, not even through the relay. One of the two networks may block it altogether.',
  },
  retryAgain: { en: 'Try again' },
  // The retry rendezvous stayed empty (RELAY_RETRY_NO_SHOW_REASON).
  retryNoShowTitle: { en: 'Your peer did not join the retry' },
  retryNoShowDesc: {
    en: 'Both of you have to tap “Retry with relay”. Start over makes a new invite in Reliable — or takes you home, if the invite was theirs.',
  },
  startOver: { en: 'Start over' },
  // The network check found the reason on THIS side (connectionSlice.nat === symmetric).
  directFailSymmetric: {
    en: 'This network gives your device a different address for every destination — mobile data and many VPNs do — so the other device could not reach it.',
  },
  // macOS 15+ gates a browser's access to the local network: without the permission it can neither
  // publish nor resolve `.local` candidates, so two devices on ONE network cannot find each other and
  // Max privacy fails here — where "switch to Reliable" alone points at the wrong fix.
  localNetworkHint: {
    en: 'On a Mac, also check System Settings → Privacy & Security → Local Network for this browser: without it, devices on the same network can’t find each other.',
  },
  // Reliable mode: the relay we were promised was not there (see connectionSlice.relayUnavailable).
  relayUnavailableHint: {
    en: 'Reliable mode found no relay, so this attempt ran direct-only — the fallback you chose this mode for was not there. If it keeps happening the relay is down or misconfigured, not your network.',
    ru: 'Надёжный режим не получил реле, поэтому попытка шла только напрямую — запасного пути, ради которого вы выбрали этот режим, не было. Если это повторяется — дело в реле (не работает или настроено неверно), а не в вашей сети.',
  },
  noShowTitle: { en: 'The other device did not show up', ru: 'Другое устройство не появилось' },
  noShowDesc: {
    en: 'Make sure Reconnect was tapped on it too, and that it still lists this device. If it has forgotten this pairing (storage cleared), connect a new way — a fresh pairing will pin it again.',
    ru: 'Убедитесь, что «Переподключить» нажали и там, и что это устройство ещё в его списке. Если оно забыло сопряжение (очищено хранилище), соединитесь заново любым способом — новое сопряжение снова его запомнит.',
  },
  // An AUTHENTICATED channel died (a tab closed or a network dropped — on EITHER side, so the copy
  // names no culprit): the session is over, and the last file's outcome is shown under the title.
  lostTitle: { en: 'Connection lost' },
  deliveredLabel: { en: 'delivered' },
  receivedLabel: { en: 'received' },
  notDeliveredLabel: { en: 'not delivered' },
  notReceivedLabel: { en: 'not received' },
  newWords: { en: 'New words', ru: 'Новые слова' },
  backHome: { en: 'Back home', ru: 'На главную' },

  // --- key changed (inverts the whole viewport — danger = inversion, never red) ---
  kcTitle: { en: 'This device’s key changed', ru: 'Ключ этого устройства изменился' },
  kcDesc: {
    en: 'The signature no longer matches the key we pinned. Your peer may have reinstalled or switched devices — or someone is impersonating them. Do not send files until you re-verify out of band.',
    ru: 'Подпись больше не совпадает с запиненным ключом. Возможно, собеседник переустановил приложение или сменил устройство — либо кто-то выдаёт себя за него. Не передавайте файлы, пока не сверитесь по второму каналу.',
  },
  kcAbort: { en: 'Don’t connect', ru: 'Не соединяться' },
} as const satisfies Record<string, Entry>;

export type StrKey = keyof typeof STR;

/** Translate a copy key; a language without that string falls back to English. */
export function translate(key: StrKey, lang: Lang): string {
  const entry: Entry = STR[key];
  return (lang === 'ru' && entry.ru) || entry.en;
}
