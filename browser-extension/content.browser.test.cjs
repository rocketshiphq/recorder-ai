const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const extensionDir = __dirname;
const playwrightEntry = process.env.REEL_PLAYWRIGHT_MODULE || pathToFileURL(path.resolve(__dirname, '../firebase/tests/node_modules/playwright/index.mjs')).href;
const manifest = JSON.parse(fs.readFileSync(path.join(extensionDir, 'manifest.json'), 'utf8'));
const configuredManifest = { ...manifest, homepage_url: 'https://record.northwind.example' };

async function loadMeetingScripts(page, extensionManifest = configuredManifest) {
  await page.evaluate(value => {
    Object.defineProperty(navigator, 'platform', { get: () => 'Win32' });
    window.chrome = { runtime: { getManifest: () => value } };
  }, extensionManifest);
  for (const script of manifest.content_scripts[0].js) {
    await page.addScriptTag({ path: path.join(extensionDir, script) });
  }
}

test('classic content scripts prompt only before joining and persist Not now per tab session', async () => {
  const { chromium } = await import(playwrightEntry);
  const browser = await chromium.launch({ headless: true });
  try {
    const context = await browser.newContext();
    const page = await context.newPage();
    const fixture = '<!doctype html><html><body><main>Meet preview <button>Join now</button></main></body></html>';
    await page.route('https://meet.google.com/**', route => route.fulfill({
      status: 200,
      contentType: 'text/html',
      body: fixture,
    }));
    await page.goto('https://meet.google.com/abc-defg-hij');
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await loadMeetingScripts(page);
    const prompt = page.getByRole('dialog', { name: 'Notetaker AI meeting prompt' });
    await prompt.waitFor({ state: 'visible' });
    await prompt.getByRole('button', { name: 'Not now' }).click();
    await assert.rejects(() => prompt.waitFor({ state: 'visible', timeout: 600 }), /Timeout/);

    // A real reload keeps sessionStorage for this tab and must honor dismissal.
    await page.reload();
    await loadMeetingScripts(page);
    await assert.rejects(() => prompt.waitFor({ state: 'visible', timeout: 600 }), /Timeout/);
    assert.deepEqual(errors, [], 'classic script sequence must not produce runtime errors');
    await context.close();
  } finally {
    await browser.close();
  }
});

test('an already joined visible meeting hides or suppresses the prompt', async () => {
  const { chromium } = await import(playwrightEntry);
  const browser = await chromium.launch({ headless: true });
  try {
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.route('https://meet.google.com/**', route => route.fulfill({
      status: 200,
      contentType: 'text/html',
      body: '<!doctype html><html><body><button aria-label="Leave call">Leave</button></body></html>',
    }));
    await page.goto('https://meet.google.com/abc-defg-hij');
    await loadMeetingScripts(page);
    await assert.rejects(() => page.getByRole('dialog', { name: 'Notetaker AI meeting prompt' }).waitFor({ state: 'visible', timeout: 700 }), /Timeout/);

    // Simulate a page transitioning into its active call after the banner appeared.
    await page.locator('button').evaluate(button => button.remove());
    await page.waitForSelector('#reel-meeting-prompt', { state: 'visible', timeout: 1500 });
    await page.locator('body').evaluate(body => body.insertAdjacentHTML('beforeend', '<button aria-label="Leave meeting">Leave</button>'));
    await page.waitForSelector('#reel-meeting-prompt', { state: 'detached', timeout: 1500 });
    await context.close();
  } finally {
    await browser.close();
  }
});

test('Mac suppresses the ordinary meeting banner but keeps explicit cloud recovery', async () => {
  const { chromium } = await import(playwrightEntry);
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.route('https://meet.google.com/**', route => route.fulfill({
      status: 200,
      contentType: 'text/html',
      body: '<!doctype html><html><body><button>Join now</button></body></html>',
    }));
    await page.goto('https://meet.google.com/abc-defg-hij');
    await page.evaluate(value => {
      Object.defineProperty(navigator, 'platform', { get: () => 'MacIntel' });
      window.recoveryAvailable = false;
      window.chrome = { runtime: {
        getManifest: () => value,
        sendMessage: async () => window.recoveryAvailable ? { id: 'occurrence', failure: 'lobby_denied' } : null,
      } };
    }, configuredManifest);
    for (const script of manifest.content_scripts[0].js) {
      await page.addScriptTag({ path: path.join(extensionDir, script) });
    }
    await assert.rejects(() => page.locator('#reel-meeting-prompt').waitFor({ state: 'visible', timeout: 700 }), /Timeout/);

    await page.evaluate(() => {
      window.recoveryAvailable = true;
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await page.waitForFunction(() => window.recoveryAvailable);
    await page.waitForTimeout(20);
    await page.locator('body').evaluate(body => body.insertAdjacentHTML('beforeend', '<button aria-label="Leave call">Leave</button>'));
    const dialog = page.getByRole('dialog', { name: 'Notetaker AI meeting prompt' });
    await dialog.getByText('Notetaker AI was denied entry.').waitFor();
    assert.equal(await dialog.getByRole('button', { name: 'Take notes on this Mac' }).count(), 1);
    assert.equal(await dialog.getByRole('button', { name: 'Ask to join' }).count(), 0);
  } finally {
    await browser.close();
  }
});

test('current Google Meet /meet/code prompts and sends only the requested link to the configured recorder', async () => {
  const { chromium } = await import(playwrightEntry);
  const browser = await chromium.launch({ headless: true });
  try {
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.route('https://meet.google.com/meet/**', route => route.fulfill({
      status: 200,
      contentType: 'text/html',
      body: '<!doctype html><html><body><button>Join now</button></body></html>',
    }));
    await page.goto('https://meet.google.com/meet/jrf-rewx-zea?authuser=2');
    await page.evaluate(() => { window.open = url => { window.openedRecordURL = url; }; });
    await loadMeetingScripts(page, {
      ...manifest,
      homepage_url: 'https://tools.northwind.example/recorder/capture',
      content_scripts: [...manifest.content_scripts, {
        matches: ['https://tools.northwind.example/recorder/capture*', 'https://tools.northwind.example/notetaker*'],
        js: ['organization.js', 'reel-relay.js'],
      }],
    });
    const prompt = page.getByRole('dialog', { name: 'Notetaker AI meeting prompt' });
    await prompt.getByRole('button', { name: 'Ask to join' }).click();
    const request = new URL(await page.evaluate(() => window.openedRecordURL));
    assert.equal(request.origin, 'https://tools.northwind.example');
    assert.equal(request.pathname, '/notetaker/record');
    assert.deepEqual(JSON.parse(new URLSearchParams(request.hash.slice(1)).get('meeting-request')), {
      provider: 'google-meet', url: 'https://meet.google.com/jrf-rewx-zea?authuser=2',
    });
    await context.close();
  } finally {
    await browser.close();
  }
});

test('the generic unpacked extension suppresses cloud prompts without a configured recorder', async () => {
  const { chromium } = await import(playwrightEntry);
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.route('https://meet.google.com/**', route => route.fulfill({
      status: 200,
      contentType: 'text/html',
      body: '<!doctype html><html><body><button>Join now</button></body></html>',
    }));
    await page.goto('https://meet.google.com/abc-defg-hij');
    await loadMeetingScripts(page, manifest);
    await assert.rejects(() => page.locator('#reel-meeting-prompt').waitFor({ state: 'visible', timeout: 700 }), /Timeout/);
  } finally {
    await browser.close();
  }
});

test('relay accepts schedule metadata only from the configured origin and recorder path', async () => {
  const { chromium } = await import(playwrightEntry);
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.route('https://record.northwind.example/**', route => route.fulfill({
      status: 200, contentType: 'text/html', body: '<!doctype html><title>Mock Recorder</title>',
    }));
    for (const [route, expected] of [['/record', 1], ['/notetaker', 1], ['/record-other', 0], ['/notetaker-other', 0]]) {
      await page.goto(`${configuredManifest.homepage_url}${route}`);
      await page.evaluate(value => {
        window.relayed = [];
        window.chrome = { runtime: { getManifest: () => value, sendMessage: message => window.relayed.push(message) } };
      }, configuredManifest);
      await page.addScriptTag({ path: path.join(extensionDir, 'organization.js') });
      await page.addScriptTag({ path: path.join(extensionDir, 'reel-relay.js') });
      const relayed = await page.evaluate(() => {
        const data = { type: 'REEL_MEETING_SCHEDULE', uid: 'user-a', consent_mode: 'ask', events: [{
          capture_provider:'cloud', local_fallback_allowed:true, capture_stale:true, audio_warning:'prolonged_silence',
          join_url:'https://meet.google.com/abc-defg-hij', attendees:['guest@example.com'],
        }] };
        for (const origin of ['https://elsewhere.example', location.origin]) {
          window.dispatchEvent(new MessageEvent('message', { source: window, origin, data }));
        }
        return JSON.parse(JSON.stringify(window.relayed));
      });
      assert.equal(relayed.length, expected);
      if (expected) assert.deepEqual(relayed[0].events,[{
        capture_provider:'cloud',local_fallback_allowed:true,capture_stale:true,audio_warning:'prolonged_silence',
      }]);
    }
  } finally {
    await browser.close();
  }
});

test('manifest permissions cover each parser-supported provider path and no unrelated origins', () => {
  assert.equal(manifest.homepage_url, undefined);
  assert.equal(manifest.content_scripts.length, 1);
  assert.deepEqual(manifest.host_permissions, manifest.content_scripts[0].matches);
  assert.ok(!manifest.host_permissions.some(pattern => pattern.includes('<all_urls>') || pattern.includes('/*/')));
  for (const pathPattern of ['/j/*', '/wc/*', '/l/meetup-join/*', '/meet/*']) {
    assert.ok(manifest.host_permissions.some(pattern => pattern.endsWith(pathPattern)), `missing ${pathPattern}`);
  }
});

test('a silence advisory opens status only and dismissal still allows a later technical recovery prompt', async () => {
  const { chromium } = await import(playwrightEntry);
  const browser = await chromium.launch({headless:true});
  try {
    const page = await browser.newPage();
    await page.route('https://meet.google.com/**', route => route.fulfill({ contentType:'text/html', body:'<button aria-label="Leave call">Leave</button>' }));
    await page.goto('https://meet.google.com/abc-defg-hij');
    await page.evaluate(value => {
      Object.defineProperty(navigator,'platform',{get:()=> 'Win32'});
      window.open = url => { window.opened = url; };
      window.issue = {warning:'prolonged_silence'};
      window.chrome = {runtime: {getManifest: () => value, sendMessage: async () => ({id:'a'.repeat(64),...window.issue})}};
    }, configuredManifest);
    for (const script of manifest.content_scripts[0].js) await page.addScriptTag({path:path.join(extensionDir,script)});
    const dialog = page.getByRole('dialog');
    await dialog.getByText(/No sound detected/).waitFor();
    assert.equal(await dialog.getByRole('button', {name:/Take notes|Ask to join/}).count(),0);
    await dialog.getByRole('button', {name:'Check recording status'}).click();
    assert.equal(await page.evaluate(()=>window.opened), 'https://record.northwind.example/notetaker#calendar-meeting='+'a'.repeat(64));
    await page.evaluate(() => {
      window.issue = {warning:'failed'};
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await dialog.getByText(/couldn’t record the full meeting/).waitFor();
    assert.equal(await dialog.getByRole('button', {name:/Take notes|Ask to join/}).count(),0);
    assert.equal(await dialog.getByRole('button', {name:'Check recording status'}).count(),1);
    await page.evaluate(() => {
      window.issue = {failure:'capture_interrupted'};
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await dialog.getByText(/Recording stopped early/).waitFor();
    assert.equal(await dialog.getByRole('button', {name:'Take notes on this PC'}).count(),1);
  } finally { await browser.close(); }
});

test('admission failure in an attended room offers explicit local capture once and never requests bot entry', async () => {
  const { chromium } = await import(playwrightEntry);
  const browser = await chromium.launch({headless:true});
  try {
    const page = await browser.newPage();
    await page.route('https://meet.google.com/**', route => route.fulfill({ contentType:'text/html', body:'<button aria-label="Leave call">Leave</button>' }));
    await page.goto('https://meet.google.com/abc-defg-hij');
    await page.evaluate(value => {
      Object.defineProperty(navigator,'platform',{get:()=> 'Win32'});
      window.open = () => { throw new Error('An unsolicited window opened'); };
      window.chrome = {runtime: {getManifest: () => value, sendMessage: async msg => {
        if (msg.dismissedId) window.dismissed = msg.dismissedId;
        return {id:'occurrence',failure:'lobby_denied'};
      }}};
    }, configuredManifest);
    for (const script of manifest.content_scripts[0].js) await page.addScriptTag({path:path.join(extensionDir,script)});
    const dialog = page.getByRole('dialog');
    await dialog.getByText('Notetaker AI was denied entry.').waitFor();
    assert.equal(await dialog.getByRole('button', {name:/Take notes/}).count(),1);
    assert.equal(await dialog.getByRole('button', {name:'Ask to join'}).count(),0);
    await dialog.getByText('Not now').click();
    assert.equal(await page.evaluate(() => window.dismissed),'occurrence');
    await dialog.waitFor({state:'detached'});
  } finally { await browser.close(); }
});

test('Meet caption capture excludes existing, paused, generic and unrelated text and coalesces revisions', async () => {
  const { chromium } = await import(playwrightEntry);
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.route('https://meet.google.com/**', route => route.fulfill({
      contentType: 'text/html', body: `<button aria-label="Leave call">Leave</button>
        <div role="region" aria-label="Captions"><div class="nMcdL"><span class="NWpY1d">Avery</span>
          <div class="ygicle">Before consent</div></div></div>
        <div class="nMcdL"><span class="NWpY1d">Casey</span><div class="ygicle">Chat</div></div>`,
    }));
    await page.goto('https://meet.google.com/abc-defg-hij');
    await page.evaluate(value => {
      window.chrome = { runtime: { id: 'extension', getManifest: () => value,
        onConnect: { addListener(fn) { window.connect = fn; } } } };
      window.openPort = () => {
        const port = {
          sender: { id: 'extension' }, name: 'REEL_MEET_CAPTIONS', results: [],
          onMessage: { addListener(fn) { port.receive = fn; } },
          onDisconnect: { addListener(fn) { port.close = fn; } },
          postMessage(message) { this.results.push(structuredClone(message)); },
          disconnect() { this.closed = true; },
        };
        window.connect(port);
        return port;
      };
    }, configuredManifest);
    for (const script of manifest.content_scripts[0].js) await page.addScriptTag({ path: path.join(extensionDir, script) });
    const result = await page.evaluate(async () => {
      let time = 1000;
      performance.now = () => time;
      const recordingId = crypto.randomUUID();
      const start = { action: 'start', roomCode: 'abc-defg-hij', startedAt: Date.now() - 1000, recordingId };
      const wrong = openPort();
      wrong.receive({ ...start, roomCode: 'xyz-defg-hij' });
      const port = openPort();
      port.receive(start);
      const busy = openPort();
      const region = document.querySelector('[aria-label="Captions"]');
      const insert = (speaker, line) => {
        const row = region.firstElementChild.cloneNode(true);
        row.querySelector('span').textContent = speaker;
        row.querySelector('div').textContent = line;
        region.append(row);
        return row;
      };
      const command = action => port.receive({ action, recordingId });
      const row = insert('Casey', 'We agreed');
      insert('You', 'Unidentified');
      await Promise.resolve();
      row.querySelector('div').textContent = 'We agreed to share.';
      await Promise.resolve();
      command('pause');
      const paused = insert('Avery', 'Private conversation');
      time += 5000;
      command('resume');
      paused.querySelector('div').textContent += ' continued';
      insert('Taylor', 'See you tomorrow.');
      await Promise.resolve();
      command('stop');
      const discard = openPort();
      discard.receive({ ...start, recordingId: 'second' });
      insert('Taylor', 'Discard me');
      await Promise.resolve();
      discard.receive({ action: 'discard', recordingId: 'second' });
      region.remove();
      const disabled = openPort();
      disabled.receive(start);
      document.body.insertAdjacentHTML('beforeend', '<button aria-label="Turn off live captions">CC</button>');
      const quiet = openPort();
      quiet.receive(start);
      const fresh = insert('Riley', 'First words');
      region.replaceChildren(fresh);
      document.body.append(region);
      await Promise.resolve();
      quiet.receive({ action: 'stop', recordingId });
      return { wrong: wrong.closed, busy: busy.closed, results: port.results, discarded: discard.results.at(-1),
        disabled: disabled.closed, quiet: quiet.results.at(-1) };
    });
    assert.equal(result.wrong && result.busy && result.disabled, true);
    assert.deepEqual(result.quiet.turns.map(turn => turn.text), ['First words']);
    assert.deepEqual(result.results.map(item => item.action), ['start', 'pause', 'resume', 'stop']);
    const turns = result.results.at(-1).turns;
    assert.deepEqual(turns.map(({ speaker_name, text }) => [speaker_name, text]),
      [['Casey', 'We agreed to share.'], ['Taylor', 'See you tomorrow.']]);
    assert.ok(turns.every(turn => turn.start >= 1 && turn.end > turn.start));
    assert.ok(turns[1].start - turns[0].end < 0.1);
    assert.deepEqual(result.discarded, { action: 'discard', recordingId: 'second', ok: true });
  } finally { await browser.close(); }
});

test('caption relay requires the trusted recorder path, origin, source and active recording ID', async () => {
  const { chromium } = await import(playwrightEntry);
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.route('https://record.northwind.example/**', route => route.fulfill({
      contentType: 'text/html', body: '<title>Recorder</title>',
    }));
    for (const route of ['/notetaker', '/record', '/notetaker/record']) {
      await page.goto(configuredManifest.homepage_url + route);
      await page.evaluate(value => {
        window.requests = [];
        window.chrome = { runtime: { getManifest: () => value, connect: () => ({
          onMessage: { addListener() {} }, onDisconnect: { addListener() {} },
          postMessage(msg) { requests.push(msg); }, disconnect() { window.closedPort = true; },
        }) } };
      }, configuredManifest);
      for (const script of ['organization.js', 'reel-relay.js']) await page.addScriptTag({ path: path.join(extensionDir, script) });
      const result = await page.evaluate(() => {
        const data = { type: 'REEL_MEET_CAPTIONS', recordingId: crypto.randomUUID(), action: 'start',
          roomCode: 'abc-defg-hij', startedAt: Date.now(), extra: 'private' };
        const send = fields => window.dispatchEvent(new MessageEvent('message', { source: window, origin: location.origin, data, ...fields }));
        send({ origin: 'https://other.example' });
        send({ source: null });
        const before = requests.length;
        send({});
        send({ data: { ...data, action: 'stop', recordingId: crypto.randomUUID() } });
        window.dispatchEvent(new Event('pagehide'));
        return { before, requests, closed: window.closedPort };
      });
      assert.equal(result.before, 0);
      assert.equal(result.requests.length, route === '/notetaker' ? 0 : 1);
      if (result.requests.length) {
        assert.equal(result.requests[0].extra, undefined);
        assert.equal(result.closed, true);
      }
    }
  } finally { await browser.close(); }
});
