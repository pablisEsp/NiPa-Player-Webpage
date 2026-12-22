// Sends a playlist to a TV that shows a code, from a phone without the app.
//
// The other two sides are in the app's repository: TvInboxService (the TV, and
// the phone with the app) and the `tv_inbox` rules in firestore.rules. The
// lock is SealedMessage there. Change them together.
//
// What is typed here is locked in this page with the key of that TV and only
// it can open it: neither Firestore nor whoever runs this site can.
(() => {
  'use strict';

  const DOCUMENTS =
    (location.hostname === 'localhost'
      ? 'http://localhost:8080' // The emulators (see README).
      : 'https://firestore.googleapis.com') +
    '/v1/projects/nipa-player/databases/(default)/documents/tv_inbox/';

  // The alphabet of TvCode: no vowels, and nothing that looks like a digit.
  const CODE = /^[BCDFGHJKLMNPQRSTVWXZ]{8}$/;
  const LINK = /^#([BCDFGHJKLMNPQRSTVWXZ]{8})([A-Za-z0-9_-]{22})$/;

  const $ = (id) => document.getElementById(id);

  // -------------------------------------------------------------- the texts

  const language = pickLanguage();
  const text = window.SEND_STRINGS[language];

  function pickLanguage() {
    for (const wanted of navigator.languages || [navigator.language]) {
      let base = wanted.toLowerCase().split('-')[0];
      if (base === 'no' || base === 'nn') base = 'nb';
      if (window.SEND_STRINGS.hasOwnProperty(base)) return base;
    }
    return 'en';
  }

  document.documentElement.lang = language;
  document.documentElement.dir = ['ar', 'ur'].includes(language)
    ? 'rtl'
    : 'ltr';
  document.title = `${text.title} — NiPa Player`;
  for (const node of document.querySelectorAll('[data-text]')) {
    node.textContent = text[node.dataset.text];
  }

  // -------------------------------------------------------------- the pages

  function show(page) {
    for (const node of document.querySelectorAll('.page')) {
      node.hidden = node.id !== page;
    }
  }

  const ICONS = {
    good: 'M4 12.5l5.5 5.5L20 7',
    bad: 'M12 3l10 18H2zM12 10v5M12 18v.01',
  };

  function end({ title, body = '', good = false, action, onAction }) {
    $('end-icon').setAttribute('d', good ? ICONS.good : ICONS.bad);
    $('end-title').textContent = title;
    $('end-body').textContent = body;
    document.querySelector('.ending').classList.toggle('good', good);
    $('end-action').hidden = !action;
    $('end-action').textContent = action || '';
    $('end-action').onclick = onAction || null;
    show('end');
  }

  function setProblem(field, problem) {
    $(`${field}-problem`).textContent = problem || '';
    const input = $(field === 'code' ? 'code-input' : field);
    if (problem) input.setAttribute('aria-invalid', 'true');
    else input.removeAttribute('aria-invalid');
  }

  // -------------------------------------------------------------- the inbox

  /** Why something didn't work; the values of TvInboxFailure. */
  class Failure extends Error {}
  const NOT_FOUND = 'notFound';
  const REJECTED = 'rejected';
  const NETWORK = 'network';

  async function request(path, options) {
    let response;
    try {
      response = await fetch(DOCUMENTS + path, {
        cache: 'no-store',
        credentials: 'omit',
        signal: AbortSignal.timeout ? AbortSignal.timeout(15000) : undefined,
        ...options,
      });
    } catch {
      throw new Failure(NETWORK);
    }
    // The rules don't say why; here it is always that the code is no longer
    // good.
    if (response.status === 404 || response.status === 403) {
      throw new Failure(NOT_FOUND);
    }
    if (!response.ok) throw new Failure(NETWORK);
    return response.json();
  }

  /** The TV behind a code. With a fingerprint, that one and no other. */
  async function find(code, fingerprint) {
    const { fields = {} } = await request(code);
    if (fields.status?.stringValue !== 'waiting') throw new Failure(NOT_FOUND);
    const publicKey = decode(fields.publicKey?.stringValue ?? '');
    if (fingerprint && fingerprint !== (await fingerprintOf(publicKey))) {
      throw new Failure(REJECTED);
    }
    return { code, publicKey, name: fields.deviceName?.stringValue || 'TV' };
  }

  async function send(playlist, tv) {
    let message;
    try {
      message = await seal(JSON.stringify(playlist), tv);
    } catch {
      // What the TV gave isn't a key.
      throw new Failure(REJECTED);
    }
    await request(
      `${tv.code}?updateMask.fieldPaths=status` +
        '&updateMask.fieldPaths=message&currentDocument.exists=true',
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          fields: {
            status: { stringValue: 'sent' },
            message: { stringValue: message },
          },
        }),
      },
    );
  }

  /**
   * Whether the TV has picked it up: it takes its inbox away when it does
   * (404), and until then the rules hide what was sent (403).
   */
  async function wasPickedUp(tv) {
    for (let i = 0; i < 8; i++) {
      await new Promise((resolve) => setTimeout(resolve, 1500));
      try {
        const response = await fetch(DOCUMENTS + tv.code, {
          cache: 'no-store',
          credentials: 'omit',
        });
        if (response.status === 404) return true;
      } catch {
        // No network for a moment: ask again.
      }
    }
    return false;
  }

  // --------------------------------------------------------------- the lock

  function encode(bytes) {
    return btoa(String.fromCharCode(...bytes))
      .replaceAll('+', '-')
      .replaceAll('/', '_')
      .replaceAll('=', '');
  }

  function decode(encoded) {
    const binary = atob(encoded.replaceAll('-', '+').replaceAll('_', '/'));
    return Uint8Array.from(binary, (c) => c.charCodeAt(0));
  }

  function join(...parts) {
    const all = new Uint8Array(parts.reduce((n, part) => n + part.length, 0));
    let at = 0;
    for (const part of parts) {
      all.set(part, at);
      at += part.length;
    }
    return all;
  }

  async function fingerprintOf(publicKey) {
    const hash = await crypto.subtle.digest('SHA-256', publicKey);
    return encode(new Uint8Array(hash).slice(0, 16));
  }

  /** SealedMessage.seal: ECDH on P-256, HKDF-SHA256 and AES-256-GCM. */
  async function seal(message, tv) {
    const utf8 = new TextEncoder();
    const ecdh = { name: 'ECDH', namedCurve: 'P-256' };
    const theirs = await crypto.subtle.importKey(
      'raw', tv.publicKey, ecdh, false, [],
    );
    const pair = await crypto.subtle.generateKey(ecdh, false, ['deriveBits']);
    const mine = new Uint8Array(
      await crypto.subtle.exportKey('raw', pair.publicKey),
    );
    const shared = await crypto.subtle.deriveBits(
      { name: 'ECDH', public: theirs }, pair.privateKey, 256,
    );
    const key = await crypto.subtle.deriveKey(
      {
        name: 'HKDF',
        hash: 'SHA-256',
        salt: new Uint8Array(32),
        info: join(utf8.encode('nipa-sealed-v1'), mine, tv.publicKey),
      },
      await crypto.subtle.importKey('raw', shared, 'HKDF', false, [
        'deriveKey',
      ]),
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt'],
    );
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const locked = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: utf8.encode(tv.code) },
      key,
      utf8.encode(message),
    );
    return encode(join(mine, iv, new Uint8Array(locked)));
  }

  // ------------------------------------------------------------ the address

  /**
   * What PlaylistLink sees in an address, as far as it changes what is asked
   * for here: the TV reads the address again, and has the last word.
   *
   * Null when there is no usable host in it.
   */
  function readAddress(typed) {
    let address = typed
      .replace(/[\s\u200B-\u200D\u2060\uFEFF]/g, '')
      .replace(/^h+t+p+(s?)(?:[:;]\/*|\/+)/i, (_, s) =>
        s ? 'https://' : 'http://',
      )
      .replace(/^https?:\/\/(?=https?:\/\/)/i, '');
    if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(address)) {
      address = `http://${address}`;
    }
    let url;
    try {
      url = new URL(address);
    } catch {
      return null;
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    const host = url.hostname;
    if (!/[.:]/.test(host) && host !== 'localhost') return null;

    const query = new Map(
      url.search
        .slice(1)
        .split('&')
        .filter(Boolean)
        .map((pair) => {
          const [key, ...value] = pair.split('=');
          return [key.toLowerCase(), value.join('=')];
        }),
    );
    const parts = url.pathname.split('/').filter(Boolean);
    const page = (parts[parts.length - 1] || '').toLowerCase();
    const inQuery = query.has('username') && query.has('password');
    const inPath =
      !inQuery &&
      parts.length >= 4 &&
      ['live', 'movie', 'series', 'timeshift'].includes(
        parts[0].toLowerCase(),
      );
    const path = url.pathname.toLowerCase();
    const isStalker =
      path.includes('stalker_portal') ||
      /(^|\/)c\/?$/.test(path) ||
      path.includes('/c/');
    const pages = ['get.php', 'player_api.php', 'panel_api.php', 'xmltv.php'];
    return {
      isStalker,
      hasAccount:
        inPath || !!(inQuery && query.get('username') && query.get('password')),
      isPlaylistFile:
        !inQuery &&
        !inPath &&
        !isStalker &&
        (page ? !pages.includes(page) : url.search.length > 1),
      hasPort: url.port !== '',
    };
  }

  /** Only a panel asks who you are, and a whole link says it already. */
  const asksAccount = (link) =>
    !link || !(link.isPlaylistFile || link.hasAccount || link.isStalker);

  function noteFor(link) {
    if (!link || link.isStalker) return text.noteHelp;
    if (link.hasAccount) return text.noteFullLink;
    if (link.isPlaylistFile) return text.noteM3u;
    return link.hasPort ? text.noteAccount : text.noteHelp;
  }

  function onAddress() {
    const link = readAddress($('address').value);
    $('address-note').textContent = noteFor(link);
    $('account').hidden = !asksAccount(link);
  }

  /** What was typed, or null, and why next to each field. */
  function typedPlaylist() {
    const address = $('address').value.trim();
    const link = readAddress(address);
    const username = $('username').value.trim();
    const password = $('password').value.trim();
    const problems = {
      address: !link ? text.badAddress : link.isStalker ? text.stalker : '',
      username: asksAccount(link) && !username ? text.noUsername : '',
      password: asksAccount(link) && !password ? text.noPassword : '',
    };
    for (const [field, problem] of Object.entries(problems)) {
      setProblem(field, problem);
    }
    const first = Object.keys(problems).find((field) => problems[field]);
    if (first) {
      $(first).focus();
      return null;
    }
    return asksAccount(link)
      ? { v: 1, address, username, password }
      : { v: 1, address };
  }

  // ---------------------------------------------------------------- the way

  let tv = null;

  function askForCode(problem) {
    show('code');
    setProblem('code', problem);
    $('code-input').focus();
  }

  const askAgain = () => askForCode();

  function onFailure(failure, retry) {
    const reason = failure instanceof Failure ? failure.message : NETWORK;
    end({
      title: {
        [NOT_FOUND]: text.codeGone,
        [REJECTED]: text.otherTv,
        [NETWORK]: text.offline,
      }[reason],
      action: reason === NETWORK ? text.retry : text.enterCode,
      onAction: reason === NETWORK ? retry : askAgain,
    });
  }

  async function open(code, fingerprint) {
    show('loading');
    try {
      tv = await find(code, fingerprint);
    } catch (failure) {
      onFailure(failure, () => open(code, fingerprint));
      return;
    }
    $('tv-name').textContent = tv.name;
    // The code reads left to right inside any language.
    $('tv-code').textContent = text.tvCode.replace(
      '{code}',
      `\u2066${code.slice(0, 4)}-${code.slice(4)}\u2069`,
    );
    onAddress();
    show('playlist');
  }

  $('code').addEventListener('submit', (event) => {
    event.preventDefault();
    const code = $('code-input').value.toUpperCase().replace(/[^A-Z]/g, '');
    if (!CODE.test(code)) {
      setProblem('code', text.badCode);
      return;
    }
    setProblem('code', '');
    open(code);
  });

  $('address').addEventListener('input', onAddress);
  for (const field of ['address', 'username', 'password']) {
    $(field).addEventListener('input', () => setProblem(field, ''));
  }

  $('playlist').addEventListener('submit', async (event) => {
    event.preventDefault();
    const button = $('send');
    if (button.disabled) return;
    const playlist = typedPlaylist();
    if (!playlist) return;
    document.activeElement?.blur();
    $('send-problem').textContent = '';
    button.disabled = true;
    button.textContent = text.sending;
    try {
      await send(playlist, tv);
      if (await wasPickedUp(tv)) {
        end({ title: text.done, body: text.doneBody, good: true });
      } else {
        end({
          title: text.noAnswer,
          body: text.noAnswerBody,
          action: text.enterCode,
          onAction: askAgain,
        });
      }
    } catch (failure) {
      if (failure instanceof Failure && failure.message !== NETWORK) {
        onFailure(failure);
      } else {
        // What was typed stays, to send it again.
        $('send-problem').textContent = text.offline;
      }
    } finally {
      button.disabled = false;
      button.textContent = text.send;
    }
  });

  // Scanning another code while this page is open only changes the hash.
  window.addEventListener('hashchange', () => location.reload());

  const scanned = LINK.exec(location.hash);
  if (scanned) open(scanned[1], scanned[2]);
  else askForCode();
})();
