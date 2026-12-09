(() => {
  function recordPage(manifest) {
    let webBase;
    try { webBase = new URL(manifest?.homepage_url); } catch { return null; }
    const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(webBase.hostname);
    if (webBase.protocol !== 'https:' && !(loopback && webBase.protocol === 'http:')) return null;
    if (webBase.username || webBase.password || webBase.pathname !== '/' || webBase.search || webBase.hash) return null;
    return new URL('/record', webBase);
  }

  function isRecordPage(value, recordURL) {
    if (!recordURL) return false;
    let url;
    try { url = new URL(value); } catch { return false; }
    return url.origin === recordURL.origin && ['/record', '/record.html', '/notetaker', '/notetaker.html', '/notetaker-meetings', '/notetaker-meetings.html'].includes(url.pathname);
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
    return ['/record', '/record.html'].includes(url.pathname);
  }

  function currentTabRecordPage(recordURL) {
    return recordURL && new URL('/record?source=tab&entry=extension', recordURL).href;
  }

  const api = { recordPage, isRecordPage, isSchedulePage, isRecorderPage, currentTabRecordPage };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else globalThis.ReelExtension = { ...api, recordURL: recordPage(globalThis.chrome?.runtime?.getManifest?.()) };
})();
