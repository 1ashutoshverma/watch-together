// Invitation landing page. Plain JS (no build step), served as a static asset.
// Flow: validate invitation → detect extension → hand the invitation to the extension.
(function () {
  'use strict';

  var config = window.WATCH_PARTY_CONFIG || { extensionId: null, storeUrl: null };
  var ROOM_ID = /^\/join\/([A-Za-z0-9]{16})\/?$/;
  var TOKEN = /^[A-Za-z0-9_-]{43}$/;

  var match = ROOM_ID.exec(location.pathname);
  var hashParams = new URLSearchParams(location.hash.replace(/^#/, ''));
  var token = hashParams.get('token') || new URLSearchParams(location.search).get('token');
  var roomId = match ? match[1] : null;

  function $(sel) {
    return document.querySelector(sel);
  }
  function field(name) {
    return $('[data-field="' + name + '"]');
  }
  function show(view) {
    document.querySelectorAll('[data-view]').forEach(function (el) {
      el.hidden = el.getAttribute('data-view') !== view;
    });
  }
  function invalid(title, detail) {
    field('invalid-title').textContent = title;
    field('invalid-detail').textContent = detail;
    show('invalid');
  }

  if (!roomId || !token || !TOKEN.test(token)) {
    invalid('This link looks incomplete', 'Make sure you copied the whole invitation link, including the part after #.');
    return;
  }

  function canMessageExtension() {
    return Boolean(config.extensionId && window.chrome && chrome.runtime && chrome.runtime.sendMessage);
  }

  function sendToExtension(message) {
    return new Promise(function (resolve) {
      if (!canMessageExtension()) return resolve(null);
      try {
        chrome.runtime.sendMessage(config.extensionId, message, function (response) {
          // Reading lastError marks it as handled when the extension is not installed.
          if (chrome.runtime.lastError) return resolve(null);
          resolve(response || null);
        });
      } catch (e) {
        resolve(null);
      }
    });
  }

  function checkInvite() {
    return fetch('/api/rooms/' + roomId + '/invite', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: token }),
      credentials: 'omit',
      cache: 'no-store',
    }).then(function (res) {
      if (res.status === 429) return { valid: false, reason: 'rate_limited' };
      return res.json();
    });
  }

  var REASONS = {
    not_found: ['This watch party no longer exists', 'It may have expired or the host closed it. Ask for a new link.'],
    invalid: ['This invitation is not valid', 'The link may be incomplete. Ask your friend to send it again.'],
    expired: ['This invitation has expired', 'Ask your friend to create a new watch party.'],
    ended: ['This watch party has ended', 'The host left. Ask your friend to start a new one.'],
    full: ['This watch party is full', 'Watch parties are limited to two people.'],
    rate_limited: ['Too many attempts', 'Wait a minute and refresh this page.'],
  };

  function detectExtension() {
    return sendToExtension({ type: 'WP_PING' }).then(function (res) {
      return Boolean(res && res.installed);
    });
  }

  function showInstall() {
    var store = field('store-link');
    if (config.storeUrl) {
      store.href = config.storeUrl;
      store.hidden = false;
      field('zip-install').hidden = true;
    }
    show('install');
  }

  function joinViaExtension() {
    var btn = $('[data-action="join"]');
    btn.disabled = true;
    btn.textContent = 'Opening…';
    sendToExtension({ type: 'WP_JOIN', roomId: roomId, token: token }).then(function (res) {
      btn.disabled = false;
      btn.textContent = 'Join watch party';
      if (!res) return showInstall();
      if (!res.ok) {
        field('join-hint').textContent = res.error || 'The extension could not accept this invitation.';
        return;
      }
      show(res.opened ? 'joined' : 'toolbar');
    });
  }

  $('[data-action="join"]').addEventListener('click', joinViaExtension);
  $('[data-action="recheck"]').addEventListener('click', function () {
    // chrome.runtime appears on the page only after an extension that lists this site in
    // externally_connectable is installed, so a reload is the reliable re-check.
    location.reload();
  });
  $('[data-action="copy-link"]').addEventListener('click', function (e) {
    var link = location.origin + location.pathname + '#token=' + token;
    navigator.clipboard.writeText(link).then(function () {
      e.target.textContent = 'Copied';
    });
  });

  checkInvite()
    .then(function (status) {
      if (!status || !status.valid) {
        var r = REASONS[(status && status.reason) || 'invalid'] || REASONS.invalid;
        invalid(r[0], r[1]);
        return;
      }
      if (status.hostName) field('host-name').textContent = status.hostName;
      return detectExtension().then(function (installed) {
        if (!installed) return showInstall();
        field('join-hint').textContent = 'Opens the Watch Party side panel in this window.';
        show('ready');
      });
    })
    .catch(function () {
      invalid('Could not check this invitation', 'Check your internet connection and refresh the page.');
    });
})();
