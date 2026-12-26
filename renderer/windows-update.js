window.createWindowsUpdatePanel = function createWindowsUpdatePanel({
  $, t, esc, api, locale, getSetting, selectHtml, toast, openAbout
}) {
  let state = { status: 'unsupported' };
  const usable = () => state.status !== 'unsupported';
  const busy = () => ['checking', 'downloading'].includes(state.status);
  const formatSize = (bytes) => (bytes / 1048576).toLocaleString(locale(), { maximumFractionDigits: 1 }) + ' MB';

  function statusText() {
    const { status, version, code, bytes = 0, total = 0 } = state;
    if (status === 'failed') return t('updates.error.' + code);
    const size = total ? formatSize(total) : '';
    const progress = total ? `${Math.min(100, Math.floor(100 * bytes / total))}% · ${formatSize(bytes)} / ${size}` : formatSize(bytes);
    return t('updates.status.' + status, { version, progress, size: size ? ' · ' + size : '' });
  }

  function controls() {
    const { status, version } = state;
    const actions = busy() ? ['cancel'] : [
      ...(status === 'ready' ? ['install'] : version ? ['download'] : []), 'check'
    ];
    return actions.map((key) => `<button class="usage-btn${key !== 'cancel' && key !== 'check' ? ' filled' : ''}"
      data-win-update="${key}" type="button">${esc(t('updates.' + key))}</button>`).join('');
  }

  function html() {
    if (!usable()) return '';
    const options = (values) => values.map((value) => ({ value, label: t('updates.' + value) }));
    return `<section class="set-card windows-update" aria-labelledby="updatesHeading">
      <h3 id="updatesHeading">${esc(t('updates.title'))}</h3>
      <div class="windows-update-line">
        <div>
          <strong id="updatesStatus" role="status" aria-live="polite"></strong>
          <p id="updatesChecked"></p>
        </div>
        <div id="updatesActions"></div>
      </div>
      <progress id="updatesProgress" hidden aria-label="${esc(t('updates.progress'))}"></progress>
      <div class="windows-update-options">
        <label>${esc(t('updates.mode'))}${selectHtml('windowsUpdates.mode', getSetting('windowsUpdates.mode') || 'manual',
          ['manual', 'check', 'download', 'install'].map((value) => ({ value, label: t('updates.mode.' + value) })))}</label>
        <label>${esc(t('updates.route'))}${selectHtml('windowsUpdates.route', getSetting('windowsUpdates.route') || 'official', options(['official', 'accelerated']))}</label>
      </div>
      <p id="updatesModeHelp"></p>
      <p>${esc(t('updates.trust'))}</p>
    </section>`;
  }

  function paint() {
    const panel = $('.windows-update');
    if (!panel || !usable()) return;
    const { status, bytes = 0, total = 0, checkedAt } = state;
    panel.classList.toggle('update-error', status === 'failed');
    const text = statusText();
    if ($('#updatesStatus').textContent !== text) $('#updatesStatus').textContent = text;
    const date = checkedAt ? new Date(checkedAt).toLocaleString(locale(), { dateStyle: 'short', timeStyle: 'short' }) : '';
    $('#updatesChecked').textContent = date ? t('updates.checked', { date }) : '';
    $('#updatesModeHelp').textContent = t('updates.help.' + (getSetting('windowsUpdates.mode') || 'manual'));
    const bar = $('#updatesProgress');
    bar.hidden = status !== 'downloading';
    if (total) {
      bar.max = total;
      bar.value = bytes;
    } else bar.removeAttribute('value');
    const actions = $('#updatesActions');
    if (actions.dataset.status !== status) {
      actions.innerHTML = controls();
      actions.dataset.status = status;
    }
    for (const select of panel.querySelectorAll('select')) select.disabled = busy();
  }

  function receive(next) {
    const previous = state.status;
    state = next;
    const showBadge = ['available', 'ready'].includes(state.status);
    $('#btnSettings')?.classList.toggle('update-available', showBadge);
    paint();
    const quiet = state.status === 'available' && ['install', 'download'].includes(getSetting('windowsUpdates.mode'));
    if (showBadge && !quiet && previous !== state.status && !$('#settingsModal.open .windows-update')) {
      toast(statusText(), 'info', 9000, { label: t('updates.view'), onClick: openAbout });
    }
  }

  function wire() {
    paint();
    $('#updatesActions')?.addEventListener('click', async (event) => {
      const button = event.target.closest('[data-win-update]');
      if (!button || button.disabled) return;
      button.disabled = true;
      try {
        receive(await api.windowsUpdate(button.dataset.winUpdate, state.version));
      } catch {
        toast(t('updates.error.UPDATE_OFFLINE'), 'error');
      } finally {
        button.disabled = false;
      }
    });
  }

  async function start() {
    if (!api?.windowsUpdate) return;
    api.onWindowsUpdate?.(receive);
    receive(await api.windowsUpdate('status'));
  }

  return { start, html, wire, paint };
};
