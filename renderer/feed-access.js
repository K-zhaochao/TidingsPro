// Feed access is a separate form. Never put a token or private link in the
// ordinary add queue, a progress event, an HTML attribute or a notification.
const feedAccessUI = (() => {
  const notified = new Set();
  const requiresLogin = feed => ['HTTP_401', 'FEED_LOGIN_REQUIRED', 'FEED_ACCESS_EXPIRED'].includes(feed.errorCode);
  const privateLink = feed => feed?.access?.mode === 'private';
  const linux = feed => feed?.xmlUrl === 'https://linux.do/latest.rss';
  const historyLabel = feed => t(linux(feed) && (!feed.access || feed.access.mode === 'site')
    ? 'access.older' : 'access.history');

  function label(feed) {
    if (requiresLogin(feed)) return t(feed.access ? 'access.renew' : 'access.required');
    if (feed.errorCode === 'FEED_ACCESS_REVOKED') return t('access.renew');
    if (feed.access) return t('access.authorized');
    return t('access.title');
  }

  function remind(feeds) {
    for (const feed of feeds) {
      if (!requiresLogin(feed)) notified.delete(feed.id);
    }
    const pending = feeds.filter(feed => !feed.accountId && requiresLogin(feed) && !notified.has(feed.id));
    if (!pending.length) return;
    const first = pending[0];
    for (const feed of pending) notified.add(feed.id);
    toast(pending.length === 1 ? t('access.notice', { name: first.title, action: label(first) })
      : t('access.notices', { count: pending.length }), 'error', 10000, {
      label: t('access.manage'), onClick() {
        if (pending.length === 1) open(rawFeed(first.id));
        else { state.settingsTab = 'feeds'; state.feedSearch = ''; openSettings(); }
      }
    });
  }

  async function reload() {
    await loadSnapshot({ silent: true });
    renderAll({ preserveReaderScroll: true, stableProjection: true });
    reconcileSettingsProjection({ nav: true, pane: true });
  }

  async function history(feed) {
    try {
      toast(t('access.loading'));
      const result = await api.loadFeedHistory(feed.id);
      await reload();
      toast(t('access.historyDone', result), 'success', 5500);
    } catch (error) {
      await reload();
      toast(errorText(error), 'error');
    }
  }

  function open(feed, prefill = '') {
    if (document.querySelector('#accessForm')) return;
    const mask = document.createElement('div');
    mask.className = 'confirm-mask open access-mask';
    const locked = privateLink(feed);
    const modes = locked ? ['private'] : (feed ? ['site', 'bearer'] : ['site', 'bearer', 'private']);
    const mode = feed?.access?.mode || (window.TIDINGS_FEED_INPUT.looksPrivate(prefill) ? 'private' : 'site');
    const text = key => esc(t('access.' + key));
    mask.innerHTML = `
      <form class="confirm-dialog access-form" id="accessForm" role="dialog" aria-modal="true"
        aria-labelledby="accessTitle" autocomplete="off">
        <h2 id="accessTitle">${text('title')}</h2>
        ${feed ? `<div class="access-source"><strong>${esc(feed.title)}</strong><span>${esc(t('access.saved', { count: feed.itemCount || 0 }))}</span></div>` : ''}
        <label ${locked ? 'hidden' : ''}>${text('method')}
          <select id="accessMode" class="set-select">${modes.map(key =>
            `<option value="${key}" ${mode === key ? 'selected' : ''}>${text(key)}</option>`).join('')}
          </select>
        </label>
        <label><span id="accessAddressLabel">${text('address')}</span>
          <input id="accessAddress" type="url" class="set-input" required maxlength="4096" placeholder="https://"
            autocomplete="off" spellcheck="false" ${feed && !locked ? 'readonly' : ''}>
        </label>
        <label id="accessTokenRow" hidden>${text('token')}
          <input type="password" class="set-input" id="accessToken" autocomplete="new-password" spellcheck="false" maxlength="4096">
        </label>
        <p id="accessHelp"></p>
        <p class="access-privacy">${text('privacy')}</p>
        <div class="access-result" role="status" aria-live="polite"></div>
        <div class="confirm-actions">
          ${feed?.access?.key ? `<button class="usage-btn danger" id="accessRevoke" type="button">${text('revoke')}</button>` : ''}
          <button class="usage-btn" type="button" id="accessCancel">${esc(t('common.cancel'))}</button>
          <button class="usage-btn filled" id="accessSubmit" type="submit"></button>
        </div>
      </form>`;
    document.body.appendChild(mask);
    const form = $('#accessForm');
    const address = $('#accessAddress');
    const selector = $('#accessMode');
    const token = $('#accessToken');
    const result = form.querySelector('[role="status"]');
    const submit = $('#accessSubmit');
    const revoke = $('#accessRevoke');
    let busy = false;
    let confirmRevoke = false;
    function close() {
      if (busy) return;
      address.value = token.value = '';
      session.deactivate();
      mask.remove();
    }
    const session = activateDialog(mask, close, feed && !locked ? selector : address);
    function sync() {
      const type = selector.value;
      address.type = type === 'private' ? 'password' : 'url';
      $('#accessAddressLabel').textContent = t(type === 'private' ? 'access.private' : 'access.address');
      $('#accessTokenRow').hidden = type !== 'bearer';
      token.disabled = type !== 'bearer';
      token.required = type === 'bearer';
      token.value = '';
      $('#accessHelp').textContent = t(`access.${type}Help`);
      submit.textContent = t(type === 'site' ? 'access.signIn' : 'access.validate');
      result.textContent = '';
      confirmRevoke = false;
      if (revoke) revoke.textContent = t('access.revoke');
    }
    selector.onchange = () => {
      if (!feed && (selector.value === 'private' || address.type === 'password')) address.value = '';
      sync();
    };
    sync();
    address.value = locked ? '' : feed?.xmlUrl || prefill;
    $('#accessCancel').onclick = close;
    mask.onclick = event => { if (event.target === mask) close(); };
    async function send(type) {
      if (busy) return;
      busy = true;
      result.textContent = t(type === 'site' ? 'access.wait' : 'access.checking');
      const controls = [...form.querySelectorAll('input, select, button')].filter(control => !control.disabled);
      controls.forEach(control => { control.disabled = true; });
      try {
        const response = await api.configureFeedAccess({
          mode: type, feedId: feed?.id, url: type === 'revoke' ? '' : address.value.trim(),
          token: type === 'bearer' ? token.value.trim() : undefined
        });
        busy = false;
        close();
        if (!feed) closeModal();
        await reload();
        const message = response.revoked ? 'access.revoked' : response.persistent ? 'access.success' : 'access.session';
        toast(t(message, response), 'success', 6500);
      } catch (error) {
        busy = false;
        controls.forEach(control => { control.disabled = false; });
        token.value = '';
        if (selector.value === 'private') address.value = '';
        if (!form.isConnected) return toast(errorText(error), 'error');
        result.textContent = errorText(error);
        (selector.value === 'bearer' ? token : address).focus();
      }
    }
    form.onsubmit = event => { event.preventDefault(); send(selector.value); };
    if (revoke) revoke.onclick = () => {
      if (confirmRevoke) return send('revoke');
      confirmRevoke = true;
      result.textContent = t('access.revokeHelp');
      revoke.textContent = t('access.confirm');
    };
  }
  return { open, history, historyLabel, label, remind, privateLink, requiresLogin };
})();
