(() => {
  const $ = id => document.getElementById(id);
  const labels = {
    idle: 'Choose what to record', preparing: 'Starting recording…', countdown: 'Recording starts shortly…',
    recording: 'Recording', paused: 'Recording paused', finishing: 'Saving recording…', saved: 'Recording saved',
    error: 'Recording stopped',
  };
  const stoppable = new Set(['preparing', 'countdown', 'recording', 'paused']);
  const idle = new Set(['idle', 'saved', 'error']);
  let sourceTabId;
  let pending = false;
  let needsRefresh = false;
  let current;

  function render() {
    if (!current) return;
    const { configured, state, error } = current;
    $('status').textContent = configured ? labels[state] : 'Install the extension from your Recorder AI site to record tabs.';
    $('error').hidden = !error;
    $('error').textContent = error || '';
    $('screen').hidden = $('switch-tip').hidden = $('settings').hidden = $('start').hidden = !configured || !idle.has(state);
    $('pause-resume').hidden = !configured || (state !== 'recording' && state !== 'paused');
    $('pause-resume').textContent = state === 'paused' ? 'Resume' : 'Pause';
    $('stop').hidden = !configured || !stoppable.has(state);
    $('open').hidden = !configured || state === 'idle';
    $('settings').disabled = $('start').disabled = $('pause-resume').disabled = $('stop').disabled = $('open').disabled = $('screen').disabled = pending;
  }

  async function request(action) {
    if (pending) return;
    pending = true;
    render();
    try {
      current = await chrome.runtime.sendMessage({
        type: 'REEL_TAB_CAPTURE_POPUP', action, tabId: sourceTabId, setup: true,
        tabAudio: $('tab-audio').checked, mic: $('microphone').checked, camera: $('camera').checked,
      });
    } catch {
      current = { ...current, configured: true, state: current?.state || 'idle', error: 'Recorder is unavailable. Try again.' };
    } finally {
      pending = false;
      render();
      if (needsRefresh) {
        needsRefresh = false;
        void request('status');
      }
    }
  }

  for (const action of ['start', 'stop', 'open', 'screen']) $(action).addEventListener('click', event => {
    if (event.isTrusted) void request(action);
  });
  $('pause-resume').addEventListener('click', event => {
    if (event.isTrusted) void request(current?.state === 'paused' ? 'resume' : 'pause');
  });
  chrome.storage.session.onChanged.addListener(changes => {
    if (!changes.reelCurrentTabCapture) return;
    if (pending) needsRefresh = true;
    else void request('status');
  });
  chrome.tabs.query({ active: true, currentWindow: true }).then(([tab]) => {
    sourceTabId = tab?.id;
    return request('status');
  }, () => request('status'));
})();
