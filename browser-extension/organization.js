(() => {
  function recordPage(manifest) {
    let webBase;
    try { webBase = new URL(manifest?.homepage_url); } catch { return null; }
    const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(webBase.hostname);
    if (webBase.protocol !== 'https:' && !(loopback && webBase.protocol === 'http:')) return null;
    if (webBase.username || webBase.password || webBase.search || webBase.hash) return null;
    if (webBase.pathname === '/') return new URL('/record', webBase);
    const relay = manifest?.content_scripts?.find(script => script.js?.includes('reel-relay.js'));
    return relay?.matches?.includes(hostPattern(webBase)) ? webBase : null;
  }

  function hostPattern(url) {
    return `${url.protocol}//${url.hostname}${url.pathname}*`;
  }

  function meetingPage(recordURL) {
    return recordURL?.pathname === '/recorder/capture' ? new URL('/notetaker/record', recordURL) : recordURL;
  }

  function schedulePage(recordURL) {
    return recordURL && new URL('/notetaker', recordURL);
  }

  function isRecordPage(value, recordURL) {
    if (!recordURL) return false;
    let url;
    try { url = new URL(value); } catch { return false; }
    if (url.origin !== recordURL.origin || url.username || url.password) return false;
    if (url.pathname === recordURL.pathname || url.pathname === meetingPage(recordURL).pathname) return true;
    return recordURL.pathname === '/record' &&
      ['/record.html', '/notetaker', '/notetaker.html', '/notetaker-meetings', '/notetaker-meetings.html'].includes(url.pathname);
  }

  function isSchedulePage(value, recordURL, manifest = globalThis.chrome?.runtime?.getManifest?.()) {
    if (!recordURL) return false;
    if (isRecordPage(value, recordURL)) return true;
    let url;
    try { url = new URL(value); } catch { return false; }
    if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/notetaker') return false;
    return manifest?.content_scripts?.some(script =>
      script.js?.includes('reel-relay.js') && script.matches?.includes(url.origin + '/notetaker*')) === true;
  }

  function isRecorderPage(value, recordURL) {
    if (!isRecordPage(value, recordURL)) return false;
    const url = new URL(value);
    return url.pathname === recordURL.pathname || (recordURL.pathname === '/record' && url.pathname === '/record.html');
  }

  function isCaptionRecorder(value, recordURL) {
    if (isRecorderPage(value, recordURL)) return true;
    if (!recordURL) return false;
    let url;
    try { url = new URL(value); } catch { return false; }
    return url.origin === recordURL.origin && !url.username && !url.password && url.pathname === '/notetaker/record';
  }

  function currentTabRecordPage(recordURL) {
    return recordURL && new URL('?source=tab&entry=extension', recordURL).href;
  }

  const api = { recordPage, isRecordPage, isSchedulePage, isRecorderPage, isCaptionRecorder, currentTabRecordPage, meetingPage, schedulePage, hostPattern };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else globalThis.ReelExtension = { ...api, recordURL: recordPage(globalThis.chrome?.runtime?.getManifest?.()) };
})();
