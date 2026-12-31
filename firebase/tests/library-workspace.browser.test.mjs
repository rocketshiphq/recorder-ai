import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { chromium } from 'playwright';

const web = new URL('../../web/', import.meta.url).pathname;
const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };
const server = createServer(async (req, res) => {
  let path = new URL(req.url, 'http://localhost').pathname;
  if (path === '/reel') {
    const html = (await readFile(join(web, 'library.html'), 'utf8')).replace('<head>', '<head><base href="/reel/assets/">');
    res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end(html);
  }
  if (path === '/recorder' || path === '/notetaker-page') {
    const metas = '<base href="/reel/assets/"><meta name="reel-recorder-url" content="/recorder"><meta name="reel-capture-url" content="/recorder/capture"><meta name="reel-notetaker-url" content="/notetaker-page">';
    const html = (await readFile(join(web, path === '/recorder' ? 'library.html' : 'notetaker-meetings.html'), 'utf8')).replace('<head>', '<head>' + metas);
    res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end(html);
  }
  if (path === '/reel/notetaker') {
    const html = (await readFile(join(web, 'notetaker-meetings.html'), 'utf8')).replace('<head>', '<head><base href="/reel/assets/">');
    res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end(html);
  }
  if (/^\/v\/[a-z0-9]{32}$/.test(path)) path = '/v.html';
  if (path === '/notetaker') path = '/notetaker.html';
  if (path === '/notetaker-meetings') path = '/notetaker-meetings.html';
  path = path.replace(/^\/reel\/assets\//, '/');
  if (path === '/organization.json') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ allowedEmailDomain:'northwind.example', bucket:'example.test', authDomain:'example.test', projectID:'example-test', apiKey:'test', viewerPath:'v', firestoreDatabase:'reel', viewerBase:'https://example.test', webBase:'https://example.test', speechServiceURL:'https://speech.example.test', deliveryServiceURL:'https://delivery.example.test', meetingServiceURL:'https://meetings.example.test', notesBaseURL:'https://example.test/library' }));
  }
  try { const body = await readFile(join(web, path)); res.writeHead(200, { 'Content-Type': types[extname(path)] || 'application/octet-stream' }); res.end(body); }
  catch { res.writeHead(404); res.end(); }
});

test('Library calendar stays in the workspace and clears on sign out', async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const browser = await chromium.launch({ headless:true, executablePath:'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' });
  try {
    const page = await browser.newPage();
    await page.route('**/reel/firebase.js*', route => route.fulfill({ contentType:'text/javascript', body:`
      export const FB_CDN='https://sdk.example.test/', CLOUD_CONFIG={firestoreDatabase:'reel'}, EMU=false, googleAccountLabel='a work account';
      const user={uid:'owner',email:'owner@northwind.example',emailVerified:true,getIdToken:async()=> 'token'};
      const auth={currentUser:user}; const am={signOut:async()=>{auth.currentUser=null; window.reelAuth(null,null)}, signInWithPopup:async()=>{}};
      export const loadAuth=async()=>({auth,am}); export const observeReelAccount=(_am,_auth,cb)=>{window.reelAuth=cb;cb(user,user)};
      export const sessionSnapshot=u=>u&&({uid:u.uid,email:u.email,getIdToken:()=>u.getIdToken()}); export const googleSignInProvider=()=>({});
    ` }));
    await page.route('https://sdk.example.test/firebase-firestore.js', route => route.fulfill({contentType:'text/javascript',body:`
      export const getFirestore=()=>({}); export const collection=(...x)=>x; export const query=x=>x;
      export const orderBy=()=>null; export const onSnapshot=(_q,options,cb)=>{queueMicrotask(()=>cb({docs:[]}));return ()=>{}};
    `}));
    let syncRequests = 0;
    await page.route('https://meetings.example.test/**', route => {
      if (route.request().url().endsWith('/calendar/sync')) syncRequests++;
      return route.fulfill({json:{events:[],meetings:[],config:{enabled:true,calendar_ids:['primary']},capabilities:{calendar:true,provider:'desktop'}}});
    });
    await page.route('https://delivery.example.test/**', route => route.fulfill({json:{meetings:[],next_cursor:null}}));
    // Recorder AI's library holds recordings only: meeting links move to Notetaker AI.
    await page.route('https://example.test/notetaker-meetings', route => route.fulfill({contentType:'text/html', body:'<title>moved</title>'}));
    await page.goto(`http://127.0.0.1:${server.address().port}/reel#meetings/reel_${'a'.repeat(64)}`);
    await page.waitForURL(`https://example.test/notetaker-meetings#meetings/reel_${'a'.repeat(64)}`);
    await page.goto(`http://127.0.0.1:${server.address().port}/reel`);
    await page.locator('#nav-library').waitFor();
    assert.equal(await page.title(), 'Recorder AI');
    assert.equal(await page.locator('#nav-meetings').isVisible(), false);
    assert.equal(await page.locator('#nav-calendar').isVisible(), false);
    assert.equal(await page.locator('#other-product').getAttribute('href'), 'https://example.test/notetaker-meetings');

    // A host that proxies only the library switches to Notetaker in place and keeps its sign-in.
    const hosted = `http://127.0.0.1:${server.address().port}`;
    const organization = await (await page.request.get(`${hosted}/organization.json`)).json();
    await page.route('**/organization.json', route => route.fulfill({ json: { ...organization, notesBaseURL: `${hosted}/reel` } }));
    await page.goto('about:blank');
    await page.goto(`${hosted}/reel#meetings`);
    await page.locator('#nav-meetings[aria-current="page"]').waitFor();
    assert.equal(new URL(page.url()).pathname, '/reel');
    assert.equal(await page.title(), 'Meetings · Notetaker AI');
    assert.equal(await page.locator('.brand').textContent(), '● Notetaker AI');
    assert.equal(await page.locator('#nav-library').isVisible(), false);
    assert.equal(await page.locator('#other-product').getAttribute('href'), `${hosted}/reel#library`);
    await page.locator('#other-product').click();
    await page.locator('#nav-library[aria-current="page"]').waitFor();
    assert.equal(await page.title(), 'Recorder AI');
    assert.equal(await page.locator('#nav-meetings').isVisible(), false);
    assert.equal(await page.locator('#other-product').getAttribute('href'), `${hosted}/reel#meetings`);
    await page.unroute('**/organization.json');
    await page.goto('about:blank');

    await page.goto(`http://127.0.0.1:${server.address().port}/reel/notetaker#calendar`);
    await page.locator('#meeting-calendar-panel .mc-card').waitFor();
    assert.equal(new URL(page.url()).pathname, '/reel/notetaker');
    assert.equal(await page.locator('#view-title').textContent(), 'Meeting calendar');
    assert.equal(await page.title(), 'Meeting calendar · Notetaker AI');
    assert.equal(await page.locator('#meeting-calendar-panel').isVisible(), true);
    for (const id of ['#nav-library', '#nav-recent', '#nav-pinned', '#nav-archive', '.record-options']) {
      assert.equal(await page.locator(id).isVisible(), false, id);
    }
    await page.locator('#nav-meetings').click();
    await page.locator('#meeting-calendar-panel').waitFor({state:'hidden'});
    assert.equal(await page.locator('#meeting-calendar-panel').isHidden(), true);
    assert.equal(await page.locator('#view-title').textContent(), 'Meetings');
    assert.equal(await page.locator('.account-actions a').count(), 0);
    assert.equal(await page.locator('.sidebar [data-notetaker-download]').isVisible(), true);
    assert.equal(await page.getByRole('link', { name: 'Calendar and joining' }).count(), 0);
    const macHistory = page.getByRole('link', {name:'Open Notetaker AI for Mac'});
    assert.equal(await macHistory.getAttribute('href'), 'reel-notetaker://home?connect=1');
    assert.equal(await page.locator('#windows-local-history').isHidden(), true);
    await page.locator('#nav-calendar').click();
    await page.locator('#meeting-calendar-panel .mc-card').waitFor();
    const sync = page.locator('[data-action="sync"]');
    await sync.waitFor();
    await sync.click();
    await page.waitForTimeout(100);
    assert.equal(syncRequests, 1);
    assert.equal(await page.locator('[data-extension-note] a').getAttribute('href'), 'https://example.test/downloads/reel-meeting-prompt-0.2.8.zip');
    await page.locator('#sign-out').click();
    assert.equal(await page.locator('#meeting-calendar-panel').isHidden(), true);
    assert.match(await page.locator('#status').textContent(), /Sign in/);
    await page.addInitScript(() => Object.defineProperty(navigator, 'platform', {value:'Win32'}));
    await page.route('https://meetings.example.test/meetings', route => route.fulfill({json:{meetings:[
      {id:'11111111-1111-4111-8111-111111111111',title:'Mac recording fixture',started_at:'2026-11-26T09:00:00Z',recording_source:'mac'},
      {id:'browser-only-clip',title:'Browser recording fixture',started_at:'2026-11-26T08:00:00Z',recording_source:'browser'},
    ]}}));
    await page.goto('about:blank');
    await page.goto(`${hosted}/reel/notetaker#meetings`);
    await page.locator('#windows-local-history').waitFor();
    assert.match(await page.locator('#windows-local-history').textContent(), /open Reel Companion from Start.*Latest recordings/);
    assert.equal(await macHistory.count(), 0);
    assert.equal(await page.locator('#record-meeting').isVisible(), true);
    const macRecording = page.locator('.nt-past').filter({hasText:'Mac recording fixture'});
    await macRecording.waitFor();
    assert.equal(await macRecording.getAttribute('href'), hosted + '/reel/notetaker#meetings/11111111-1111-4111-8111-111111111111');
    assert.match(await macRecording.textContent(), /View meeting details/);
    const privateCopy = 'https://meetings.example.test/meetings/11111111-1111-4111-8111-111111111111/private';
    await page.route(privateCopy, route => {
      assert.equal(route.request().headers().authorization, 'Bearer token');
      return route.fulfill({json:{meeting:{id:'11111111-1111-4111-8111-111111111111',
        title:'Mac recording fixture',private_copy:true,interrupted:true,started_at:'2026-11-26T09:00:00Z',
        duration_seconds:42,summary:'Private recap',transcript:'A synthetic transcript.',audio_bytes:0}}});
    });
    await macRecording.click();
    await page.getByText('A synthetic transcript.').waitFor();
    assert.match(await page.locator('.nt-warning').textContent(), /Partial recording/);
    assert.equal(await page.getByText('Private recap').count(), 1);
    await page.getByText('← All meetings').click();
    const browserRecording = page.getByRole('link').filter({hasText:'Browser recording fixture'});
    assert.equal(await browserRecording.getAttribute('href'), 'https://example.test/record#local-recordings');
    await page.locator('#nav-calendar').click();
    const joiningHelp = page.locator('[data-capabilities]').getByText(/open Reel Companion from Start/);
    await joiningHelp.waitFor();
    assert.match(await joiningHelp.textContent(), /connect Google Calendar and turn on automatic joining/);
    await page.goto(`${hosted}/reel/notetaker#meeting-request=${encodeURIComponent(JSON.stringify({url:'https://meet.google.com/abc-defg-hij'}))}`);
    const manual = page.locator('[data-browser] a').filter({hasText:'Record in browser'});
    await manual.waitFor({state:'attached'});
    assert.equal(await manual.getAttribute('href'), 'https://example.test/record?mode=meeting');
    assert.equal(new URL(page.url()).hash, '#calendar');
  } finally { await browser.close(); await new Promise(resolve => server.close(resolve)); }
});

test('a host with one address per product keeps each page on its own address', async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const browser = await chromium.launch({ headless:true, executablePath:'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' });
  try {
    const page = await browser.newPage();
    await page.route('**/reel/firebase.js*', route => route.fulfill({ contentType:'text/javascript', body:`
      export const FB_CDN='https://sdk.example.test/', CLOUD_CONFIG={firestoreDatabase:'reel'}, EMU=false, googleAccountLabel='a work account';
      const user={uid:'owner',email:'owner@northwind.example',emailVerified:true,getIdToken:async()=> 'token'};
      const auth={currentUser:user}; const am={signOut:async()=>{auth.currentUser=null; window.reelAuth(null,null)}, signInWithPopup:async()=>{}};
      export const loadAuth=async()=>{
        if (!sessionStorage.authReady) await new Promise(resolve=>{window.finishAuth=()=>{sessionStorage.authReady='1';resolve()}});
        return {auth,am};
      };
      export const observeReelAccount=(_am,_auth,cb)=>{window.reelAuth=cb;cb(user,user)};
      export const sessionSnapshot=u=>u&&({uid:u.uid,email:u.email,getIdToken:()=>u.getIdToken()}); export const googleSignInProvider=()=>({});
    ` }));
    let firestoreRequests = 0;
    page.on('request', request => {
      if (page.url().includes('/notetaker-page') && request.url().endsWith('/firebase-firestore.js')) firestoreRequests++;
    });
    await page.route('https://sdk.example.test/firebase-firestore.js', route => route.fulfill({contentType:'text/javascript',body:`
      window.evaluatedRecorderSDK = true;
      export const getFirestore=()=>{window.openedRecordingDatabase=true;return {}}; export const collection=(...x)=>x; export const query=x=>x;
      export const orderBy=()=>null; export const onSnapshot=(q,options,cb,error)=>{
        if(q.at(-1)==="recordings"){
          window.failRecordings=()=>error(new Error("Permission denied"));
          window.sendVideos=(title,fromCache=false)=>cb({metadata:{fromCache},docs:[{data:()=>({id:"a".repeat(32),title,status:"ready",durationSeconds:42})}]});
          if (!sessionStorage.hold) queueMicrotask(()=>window.sendVideos("First recording"));
        } else if (q.at(-1)==="libraryFolders") {
          window.failFolders=()=>error(new Error("Permission denied"));
          window.sendFolders=()=>cb({docs:[{id:"fixture",data:()=>({name:"Private folder"})}]});
          queueMicrotask(window.sendFolders);
        } else queueMicrotask(()=>cb({docs:[]}));
        return ()=>{};
      };
    `}));
    let syncRequests = 0;
    await page.route('https://meetings.example.test/**', route => {
      if (route.request().url().endsWith('/calendar/sync')) syncRequests++;
      return route.fulfill({json:{events:[],meetings:[],config:{enabled:true,calendar_ids:['primary']},capabilities:{calendar:true,provider:'desktop'}}});
    });
    await page.route('https://delivery.example.test/**', route => route.fulfill({json:{meetings:[],next_cursor:null}}));
    const hosted = `http://127.0.0.1:${server.address().port}`;
    await page.addInitScript(() => Object.defineProperty(navigator, 'platform', {value:'Win32'}));
    await page.goto(`${hosted}/recorder`, {waitUntil:'commit'});
    await page.waitForFunction(() => window.evaluatedRecorderSDK && !!window.finishAuth, null, {timeout:5000});
    assert.equal(await page.evaluate(() => !!window.openedRecordingDatabase), false);
    assert.equal(await page.locator('.recording').count(), 0);
    await page.evaluate(() => window.finishAuth());
    await page.getByText('First recording', {exact:true}).waitFor();
    assert.equal(await page.locator('#nav-recent').count(), 0);
    assert.equal(await page.locator('[data-recorder-download]').textContent(), 'Download Recorder AI for Windows');
    assert.equal(await page.locator('.record-menu [data-mac-app]').textContent(), 'Get Recorder AI for Windows');
    assert.equal(await page.locator('.record-menu [data-recorder]').first().getAttribute('href'), hosted + '/recorder/capture');
    assert.equal(await page.locator('.record-menu [data-recorder]').last().getAttribute('href'), hosted + '/notetaker-page/record');
    await page.evaluate(() => { sessionStorage.hold = '1'; });
    await page.reload();
    await page.waitForFunction(() => !!window.sendVideos);
    await page.evaluate(() => window.sendVideos('Cached recording', true));
    assert.equal(await page.getByText('First recording', {exact:true}).count(), 0);
    assert.equal(await page.getByText('Cached recording', {exact:true}).count(), 0);
    assert.equal(await page.locator('.recording-actions').count(), 0);
    assert.equal(await page.evaluate(() => performance.getEntriesByName('reel:recordings-ready').length), 0);
    await page.evaluate(() => window.sendVideos('Updated recording'));
    await page.getByText('Updated recording', {exact:true}).waitFor();
    assert.equal(await page.evaluate(() => performance.getEntriesByName('reel:recordings-ready').length), 1);
    assert.equal(await page.getByText('First recording', {exact:true}).count(), 0);
    await page.getByText('Private folder', {exact:true}).first().waitFor();
    await page.evaluate(() => { window.failRecordings(); window.sendFolders(); window.sendVideos('Late title'); });
    assert.equal(await page.locator('.recording').count(), 0);
    assert.equal(await page.getByText('Private folder', {exact:true}).count(), 0);
    assert.equal(await page.locator('#result-count').textContent(), 'Unavailable');
    await page.locator('#refresh').click();
    await page.evaluate(() => window.sendVideos('Recovered recording'));
    await page.getByText('Recovered recording', {exact:true}).waitFor();
    await page.getByText('Private folder', {exact:true}).first().waitFor();
    await page.evaluate(() => { window.failFolders(); window.sendFolders(); window.sendVideos('Late title'); });
    assert.equal(await page.locator('.recording').count(), 0);
    assert.equal(await page.getByText('Private folder', {exact:true}).count(), 0);
    await page.locator('#sign-out').click();
    assert.equal(await page.locator('.recording').count(), 0);
    assert.equal(await page.evaluate(() => Object.keys(sessionStorage).some(k => k.includes('library-preview'))), false);
    await page.goto(`${hosted}/recorder`);
    await page.locator('#nav-library[aria-current="page"]').waitFor();
    assert.equal(await page.title(), 'Recorder AI');
    assert.equal(await page.locator('#nav-meetings').isVisible(), false);
    assert.equal(await page.locator('#other-product').getAttribute('href'), `${hosted}/notetaker-page`);
    // Old meeting links that land on the Recorder page move to the Notetaker page.
    await page.goto('about:blank');
    await page.goto(`${hosted}/recorder#meetings`);
    await page.waitForURL(`${hosted}/notetaker-page`); // The fixed workspace normalizes #meetings to its home URL.
    await page.locator('#nav-meetings[aria-current="page"]').waitFor();
    assert.equal(await page.title(), 'Meetings · Notetaker AI');
    assert.equal(await page.locator('.brand').getAttribute('href'), `${hosted}/notetaker-page`);
    assert.equal(await page.locator('#other-product').getAttribute('href'), `${hosted}/recorder`);
    assert.equal(await page.locator('.workspace').isVisible(), false);
    await page.getByText('No meeting notes yet.', { exact: false }).waitFor();
    const phoneNote = { id: 'reel_' + 'b'.repeat(64), title: 'Roadmap memo', summary: 'Review launch dates',
      started_at: '2026-12-16T10:00:00Z', duration_seconds: 60, attendees: ['owner@northwind.example'] };
    await page.route('https://delivery.example.test/delivery/meetings?*', route =>
      route.fulfill({ json: { meetings: [phoneNote], next_cursor: null } }));
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await page.getByText(phoneNote.title).waitFor();
    assert.equal(await page.getByText(phoneNote.summary).count(), 1);
    const task = 'Owner: Send the signed contract to finance today (due: Friday)';
    const detail = { ...phoneNote, summary: 'Outcome\nThe renewal is moving ahead.\n\nKey points\n• Budget: A pause was recommended for the winter pilot.\n\nDecisions\n• Renew for one year.\n\nAction items\n• ' + task + '\n• Alex: Update the plan.\n• Owner unconfirmed: Confirm the venue.\n\nOpen questions\n• Is hiring approved?',
      transcript_text: 'Speaker identification is partial. Names are platform display labels. Timings are approximate.\n\nAlex: Send the signed contract to finance today.\nSpeaker unknown: The venue is still undecided.',
      segments: [{start: 65, text: 'Send the signed contract to finance today.', speaker_name: 'Alex', speaker_source: 'google_meet_caption', speaker_match: 'caption_text_match', speaker_attribution: 'partial'},
        {start: 91, end: 92, text: 'The venue is still undecided.'},
        {start: 95, end: 100, text: 'We can deliver', speaker_name: 'Alex', speaker_source: 'teams_caption', speaker_match: 'caption_text_match'},
        {start: 100, end: 102, text: 'those samples'},
        {start: 102, end: 105, text: 'early next week.', speaker_name: 'Alex', speaker_source: 'teams_caption', speaker_match: 'caption_text_match'},
        {start: 105, end: 108, text: 'What time?'},
        {start: 108, end: 110, text: 'After lunch.', speaker_name: 'Sam', speaker_source: 'teams_caption', speaker_match: 'caption_text_match'}], workspace: { access: 'recipient', can_edit: true, tasks: {} } };
    const endpoint = 'https://delivery.example.test/delivery/meetings/' + phoneNote.id;
    await page.route(endpoint, route => route.fulfill({ json: { meeting: detail } }));
    await page.route(endpoint + '/tasks', route => {
      assert.deepEqual(route.request().postDataJSON(), { task, done: true });
      detail.workspace.tasks[task] = { done: true };
      return route.fulfill({ json: { meeting: detail } });
    });
    await page.getByText(phoneNote.title).click();
    const recap = page.locator('.nt-recap');
    await recap.getByText('The renewal is moving ahead.').waitFor({timeout: 5000});
    assert.deepEqual(await recap.locator(':scope > h3').allTextContents(), ['Outcome', 'Decisions', 'My action items (1)', 'Team action items (1)', 'Owner unconfirmed (1)', 'Open questions']);
    assert.equal(await recap.getByText(/winter pilot/).isVisible(), false);
    await recap.getByText('Discussion details').click();
    assert.equal(await recap.getByText(/winter pilot/).isVisible(), true);
    await recap.getByRole('checkbox').first().check();
    await recap.locator('li.done').waitFor({timeout: 5000});
    assert.equal(await recap.locator('.nt-source').count(), 1);
    await recap.getByRole('button', { name: 'Show transcript at 1:05' }).click();
    assert.equal(await page.locator('.nt-turn p:focus').textContent(), detail.segments[0].text);
    assert.deepEqual(await page.locator('.nt-turn .nt-stamp').allTextContents(), ['1:05', '1:31', '1:35', '1:45', '1:48']);
    assert.deepEqual(await page.locator('.nt-turn strong').allTextContents(), ['Alex', 'Speaker unknown', 'Alex', 'Speaker unknown', 'Sam']);
    assert.equal(await page.locator('.nt-turn p').nth(2).textContent(), 'We can deliver those samples early next week.');
    assert.equal(await page.locator('.nt-unattributed').textContent(), 'those samples');
    assert.equal(await page.locator('.nt-unattributed').getAttribute('data-stamp'), '1:40');
    await page.getByRole('tab', { name: 'Action items (3)' }).click();
    assert.equal(await page.locator('#note-task-0').isChecked(), true);
    await page.getByRole('tab', { name: 'Summary' }).click();
    await page.setViewportSize({ width: 390, height: 844 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.getByText('← All meetings').click();
    await page.locator('#nav-calendar').click();
    await page.locator('#meeting-calendar-panel .mc-card').waitFor();
    assert.equal(new URL(page.url()).pathname, '/notetaker-page');
    assert.equal(await page.locator('#record-meeting').getAttribute('href'), hosted + '/notetaker-page/record');
    assert.equal(firestoreRequests, 0);
    await page.locator('#sign-out').click();
    await page.getByText('Sign in to connect your calendar and choose which meetings to join.').waitFor();
    await page.locator('#nav-tasks').click();
    await page.getByText('Sign in to see action items from your meetings.').waitFor();
    await page.locator('#nav-connect').click();
    await page.getByText('Sign in to connect your AI assistant to your meeting notes.').waitFor();
    await page.setViewportSize({ width: 390, height: 844 });
    await page.locator('#nav-meetings').click();
    assert.equal(await page.locator('#record-meeting').isVisible(), true);
    assert.equal(await page.getByRole('link', {name:'Open recordings saved in this browser'}).getAttribute('href'), hosted + '/notetaker-page/record#local-recordings');
    assert.equal(await page.getByRole('link', { name: 'Download for Mac' }).isVisible(), true);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  } finally { await browser.close(); await new Promise(resolve => server.close(resolve)); }
});

test('workspace loads against the existing team Hosting auth modules', async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const browser = await chromium.launch({headless:true, executablePath:'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'});
  try {
    const page = await browser.newPage();
    await page.route('**/reel/assets/organization.js*', route => route.fulfill({contentType:'text/javascript',body:`
      export const organization={allowedEmailDomain:'northwind.example',webBase:'https://example.test',viewerBase:'https://example.test',viewerPath:'v',meetingServiceURL:'https://meetings.example.test',deliveryServiceURL:'https://delivery.example.test'};
      export const organizationStorageKey=key=>'legacy:'+key;
    `}));
    await page.route('**/reel/firebase.js*', route => route.fulfill({contentType:'text/javascript',body:`
      export const FB_CDN='https://sdk.example.test/', CLOUD_CONFIG={firestoreDatabase:'reel'}, EMU=false;
      export const isOrganizationEmail=e=>e.endsWith('@northwind.example');
      const user={uid:'owner',email:'owner@northwind.example',emailVerified:true,getIdToken:async()=> 'token'};
      const auth={currentUser:user}; const am={onAuthStateChanged:(_a,cb)=>{window.changeAccount=u=>{auth.currentUser=u;cb(u)};cb(user)}};
      export const loadAuth=async()=>({auth,am}); export const sessionSnapshot=u=>u&&({uid:u.uid,email:u.email,getIdToken:()=>u.getIdToken()});
    `}));
    await page.route('https://sdk.example.test/firebase-firestore.js', route => route.fulfill({contentType:'text/javascript',body:`
      export const getFirestore=()=>({});export const collection=(...x)=>x;export const query=x=>x;export const orderBy=()=>null;
      export const onSnapshot=(_q,options,cb)=>{queueMicrotask(()=>cb({docs:[]}));return ()=>{}};
    `}));
    await page.route('https://meetings.example.test/**', route => route.fulfill({json:{events:[],meetings:[],capabilities:{calendar:true}}}));
    await page.route('https://delivery.example.test/**', route => route.fulfill({json:{meetings:[],next_cursor:null}}));
    await page.goto(`http://127.0.0.1:${server.address().port}/reel/notetaker#calendar`);
    await page.locator('#meeting-calendar-panel .mc-card').waitFor();
    assert.equal(await page.locator('#account').textContent(), 'owner@northwind.example');
    await page.evaluate(() => window.changeAccount({uid:'other',email:'other@example.com',emailVerified:true}));
    assert.equal(await page.locator('#account').textContent(), '');
    assert.equal(await page.locator('#meeting-calendar-panel').isHidden(), true);
    await page.evaluate(() => window.changeAccount({uid:'unverified',email:'owner@northwind.example',emailVerified:false}));
    assert.equal(await page.locator('#account').textContent(), '');
    assert.equal(await page.locator('#meeting-calendar-panel').isHidden(), true);
  } finally { await browser.close(); await new Promise(resolve => server.close(resolve)); }
});

test('Notetaker joins an upcoming call on request and answers questions with sources', async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const browser = await chromium.launch({ headless:true, executablePath:'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' });
  try {
    const page = await browser.newPage();
    await page.route('**/reel/firebase.js*', route => route.fulfill({ contentType:'text/javascript', body:`
      export const FB_CDN='https://sdk.example.test/', CLOUD_CONFIG={firestoreDatabase:'reel'}, EMU=false, googleAccountLabel='a work account';
      const user={uid:'owner',email:'owner@northwind.example',emailVerified:true,getIdToken:async()=> 'token'};
      const auth={currentUser:user}; let observe;
      const am={signOut:async()=>{auth.currentUser=null; observe(null,null)}, signInWithPopup:async()=>{}};
      export const loadAuth=async()=>({auth,am}); export const observeReelAccount=(_am,_auth,cb)=>{observe=cb;cb(user,user)};
      export const sessionSnapshot=u=>u&&({uid:u.uid,email:u.email,getIdToken:()=>u.getIdToken()}); export const googleSignInProvider=()=>({});
    ` }));
    await page.route('https://sdk.example.test/firebase-firestore.js', route => route.fulfill({contentType:'text/javascript',body:`
      export const getFirestore=()=>({}); export const collection=(...x)=>x; export const query=x=>x;
      export const orderBy=()=>null; export const onSnapshot=(_q,options,cb)=>{queueMicrotask(()=>cb({docs:[]}));return ()=>{}};
    `}));
    const soon = new Date(Date.now() + 5 * 60000), later = new Date(Date.now() + 35 * 60000);
    const eventId = 'e'.repeat(64);
    const consentId = 'f'.repeat(64);
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'platform', { get: () => 'MacIntel' });
      window.fixtureScheduleMessages = [];
      window.addEventListener('message', e => { if (e.data?.type === 'REEL_MEETING_SCHEDULE') window.fixtureScheduleMessages.push(e.data); });
    });
    const liveMeeting = { start: new Date(Date.now() - 60000).toISOString(), end: later.toISOString(), attendees: [] };
    const recoveryFixtures = [
      { ...liveMeeting, id: 'a'.repeat(64), title: 'Interrupted desktop', status: 'completed', capture_provider: 'desktop', stop_reason: 'source_lost' },
      { ...liveMeeting, id: 'b'.repeat(64), title: 'Denied room', status: 'failed', failure_category: 'lobby_denied' },
      { ...liveMeeting, id: 'c'.repeat(64), title: 'Waiting room', status: 'awaiting_admission', capture_provider: 'cloud', start: new Date(Date.now()-120000).toISOString() },
    ];
    const healthFixtures = [
      { ...liveMeeting, id: '2'.repeat(64), title: 'Delayed start', start: new Date(Date.now()-120000).toISOString(), status: 'requesting_entry', capture_provider: 'cloud' },
      { ...liveMeeting, id: '3'.repeat(64), title: 'Stale capture', status: 'recording', capture_provider: 'cloud', capture_stale: true, audio_warning: 'prolonged_silence' },
      { ...liveMeeting, id: '4'.repeat(64), title: 'Silent capture', status: 'recording', capture_provider: 'cloud', audio_warning: 'prolonged_silence' },
      { ...liveMeeting, id: '5'.repeat(64), title: 'Provider gate', status: 'failed', capture_provider: 'cloud', failure_category: 'auth', local_fallback_allowed: false },
      { ...liveMeeting, id: '6'.repeat(64), title: 'Technical failure', status: 'failed', capture_provider: 'cloud', failure_category: 'startup', local_fallback_allowed: true },
      { ...liveMeeting, id: '7'.repeat(64), title: 'Private recovery', status: 'failed', capture_provider: 'cloud', failure_category: 'capture_interrupted',
        start: new Date(Date.now()-120000).toISOString(), end: new Date(Date.now()-1000).toISOString(), recovery_status: 'recovered',
        transcript_available: true, recovery_summary_available: true, local_fallback_allowed: true },
    ];
    const consentEvent = { ...liveMeeting, id: consentId, title: 'Live cloud call', status: 'awaiting_consent', capture_provider: 'cloud' };
    const futureConsent = { ...consentEvent, id: 'd'.repeat(64), title: 'Future cloud call', start: soon.toISOString() };
    const desktopConsent = { ...consentEvent, id: '1'.repeat(64), title: 'Live desktop call', capture_provider: 'desktop' };
    const joins = [], approvals = [], videoSettings = [];
    const scheduled = { ...liveMeeting, start:soon.toISOString(), id:'8'.repeat(64), title:'Scheduled call', status:'scheduled',
      capture_provider:'cloud', can_choose_video:true, capture_video:true };
    let unavailable = true;
    await page.route('https://meetings.example.test/**', route => {
      const url = new URL(route.request().url());
      if (url.pathname === '/calendar/meetings' && unavailable) return route.fulfill({status:503});
      if (url.pathname === `/calendar/meetings/${scheduled.id}/video-preference`) {
        videoSettings.push(route.request().postDataJSON());
        scheduled.capture_video = videoSettings.at(-1).enabled;
        return route.fulfill({json:{enabled:scheduled.capture_video}});
      }
      if (url.pathname === `/calendar/meetings/${eventId}/join`) { joins.push(route.request().headers().authorization); return route.fulfill({json:{url:'https://meet.example.test/abc'}}); }
      if (url.pathname === `/calendar/meetings/${consentId}/approve`) {
        approvals.push({method:route.request().method(), token:route.request().headers().authorization, body:route.request().postDataJSON()});
        return route.fulfill({json:{status:'dispatching'}});
      }
      return route.fulfill({json:{meetings:[{id:eventId,title:'Client sync',start:soon.toISOString(),end:later.toISOString(),status:'scheduled',attendees:['avery@northwind.example'],response:'tentative'},...recoveryFixtures, ...healthFixtures, consentEvent, futureConsent, desktopConsent],
        events:[scheduled, consentEvent, futureConsent, desktopConsent, ...healthFixtures], config:{enabled:true,calendar_ids:['primary'],consent_mode:'ask'}, capabilities:{calendar:true,provider:'desktop',cloud_providers:['google_meet']}, consent_mode:'ask'}});
    });
    const note = {id:'reel_'+'a'.repeat(64),title:'Peak weekly',started_at:'2026-11-25T10:00:00Z',attendees:['avery@northwind.example'],summary:'Outcome\nBudgets hold.',duration_seconds:1800};
    const asked = [];
    await page.route('https://delivery.example.test/**', route => {
      const url = new URL(route.request().url());
      if (url.pathname === '/delivery/ask') { asked.push(route.request().postDataJSON()); return route.fulfill({json:{answer:'Budgets hold for December.\n- Revisit in January',citations:[{id:note.id,title:'Peak weekly',started_at:note.started_at}]}}); }
      if (url.pathname === '/delivery/search') return route.fulfill({json:{results:[]}});
      if (url.pathname === '/delivery/folders') return route.fulfill({json:{folders:[]}});
      return route.fulfill({json:{meetings:[note],next_cursor:null}});
    });
    await page.context().route('https://meet.example.test/**', route => route.fulfill({contentType:'text/html', body:'<title>meeting</title>'}));
    await page.goto(`http://127.0.0.1:${server.address().port}/reel/notetaker#meetings`);
    await page.getByText('Couldn’t check recording status. Retrying…', {exact:true}).waitFor();
    unavailable = false;
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    const resume = page.getByRole('link',{name:'Resume notes'});
    await resume.waitFor();
    assert.equal(await resume.getAttribute('href'), 'reel-notetaker://resume-meeting?id=' + 'a'.repeat(64));
    await page.getByText('Lost the meeting source', {exact:true}).waitFor();
    const windowsActions = await page.evaluate(async () => {
      const {recoveryAction} = await import('/meeting-calendar.js');
      const now = Date.now();
      const entry = {id:'a'.repeat(64), capture_provider:'desktop', status:'completed',
                     start:new Date(now-60000).toISOString(), end:new Date(now+60000).toISOString()};
      return ['google_meet', 'teams', 'zoom', undefined].map(meeting_platform =>
        recoveryAction({...entry, meeting_platform}, {mac:false, windows:true}, now));
    });
    const botStates = await page.evaluate(async () => {
      const {meetingStatus, recoveryAction, stopExplanation} = await import('/meeting-calendar.js');
      const now = Date.now();
      const event = { id:'b'.repeat(64), status:'failed', failure_category:'auth', capture_provider:'cloud',
        start:new Date(now-60000).toISOString(), end:new Date(now+60000).toISOString() };
      return [meetingStatus({...event, status:'dispatching'}, now), meetingStatus({...event, status:'requesting_entry'}, now),
        meetingStatus(event), stopExplanation(event), recoveryAction(event, {}, now),
        recoveryAction(event, {}, now + 61000), recoveryAction({...event, continuation_status:'begun'}, {}, now),
        recoveryAction({...event, local_fallback_allowed:true}, {windows:true}, now),
        recoveryAction({...event, local_fallback_allowed:false}, {mac:true}, now),
        meetingStatus({...event, status:'requesting_entry'}, now + 1)];
    });
    assert.deepEqual(botStates.slice(0,3), ['Preparing to join','Preparing to join','Cloud bot couldn’t sign in or verify access']);
    assert.match(botStates[3], /workspace admin/);
    assert.equal(botStates[4].label, 'Record without bot');
    assert.match(botStates[4].url, /record.*mode=meeting/);
    assert.deepEqual(botStates.slice(5,7), [null,null]);
    assert.deepEqual(botStates[7], {label:'Record privately on this PC', url:'reel-notetaker://record-open-call?id='+'b'.repeat(64)});
    assert.equal(botStates[8], null);
    assert.equal(botStates[9], 'Recording start delayed');
    const alertRows = name => page.locator('.nt-upcoming').filter({hasText:name});
    await alertRows('Delayed start').getByRole('alert').getByText(/Recording hasn’t started within a minute/).waitFor();
    await alertRows('Stale capture').getByRole('alert').getByText(/No recorder update for 90 seconds/).waitFor();
    await alertRows('Silent capture').getByRole('alert').getByText(/No audio for 90 seconds/).waitFor();
    assert.equal(await alertRows('Provider gate').getByRole('link', {name:/record/i}).count(), 0);
    const technical = alertRows('Technical failure').getByRole('link', {name:'Record privately on this Mac'});
    assert.equal(await technical.getAttribute('href'), 'reel-notetaker://record-open-call?id=' + '6'.repeat(64));
    const privateRecovery = page.getByRole('region', {name:'Private interrupted recordings'});
    await privateRecovery.getByText(/Private partial transcript and available notes/).waitFor();
    const privateLink = await privateRecovery.getByRole('link', {name:'View private recording files'}).getAttribute('href');
    const relayedHealth = await page.evaluate(() => {
      const events = window.fixtureScheduleMessages.at(-1).events;
      return [events.find(e => e.id === '3'.repeat(64)), events.find(e => e.id === '5'.repeat(64)), events.find(e => e.id === '6'.repeat(64))];
    });
    assert.equal(relayedHealth[0].capture_provider, 'cloud');
    assert.equal(relayedHealth[0].capture_stale, true);
    assert.equal(relayedHealth[0].audio_warning, 'prolonged_silence');
    assert.equal(relayedHealth[1].local_fallback_allowed, false);
    assert.equal(relayedHealth[2].local_fallback_allowed, true);
    const resumeOnPC = {label:'Resume notes on this PC',url:'reel-notetaker://resume-meeting?id=' + 'a'.repeat(64)};
    assert.deepEqual(windowsActions,[resumeOnPC,resumeOnPC,null,null]);
    assert.equal(await page.getByRole('link',{name:'Take notes on this Mac'}).getAttribute('href'), 'reel-notetaker://record-open-call?id=' + 'b'.repeat(64));
    await page.getByText('Notetaker AI was denied entry',{exact:true}).waitFor();
    await page.getByText('Waiting for host',{exact:true}).waitFor();
    await page.getByRole('button', {name:/Show .* more/}).click();
    const join = page.locator('.nt-upcoming').filter({hasText:'Client sync'}).getByRole('button', { name: 'Join' });
    await join.waitFor();
    assert.equal(await page.locator('.nt-maybe').first().textContent(), 'Maybe');
    const [tab] = await Promise.all([page.context().waitForEvent('page'), join.click()]);
    await tab.waitForURL('https://meet.example.test/abc');
    assert.deepEqual(joins, ['Bearer token']);
    await page.getByRole('button', { name: 'What did we decide about budgets recently?' }).click();
    await page.locator('.nt-answer li').waitFor();
    assert.deepEqual(asked, [{ question: 'What did we decide about budgets recently?' }]);
    assert.equal(await page.locator('.nt-answer p').first().textContent(), 'Budgets hold for December.');
    assert.equal(await page.locator('.nt-answer li').textContent(), 'Revisit in January');
    assert.equal(await page.locator('.nt-answer a').getAttribute('href'), `http://127.0.0.1:${server.address().port}/reel/notetaker#meetings/${note.id}`);
    assert.match(privateLink, /#calendar-recovery=7{64}$/);
    await privateRecovery.getByRole('link', {name:'View private recording files'}).click();
    const privateRow = page.locator(`[data-event-id="${'7'.repeat(64)}"]`);
    await privateRow.getByRole('button', {name:'Download partial transcript'}).waitFor();
    assert.equal(await privateRow.getByRole('button', {name:'Download partial notes'}).count(), 1);
    const videoChoice = page.locator(`[data-event-id="${scheduled.id}"]`);
    await videoChoice.getByRole('button', {name:'Switch to audio only'}).click();
    await videoChoice.getByRole('button', {name:'Include video'}).waitFor();
    assert.deepEqual(videoSettings, [{enabled:false}]);
    await page.locator('#nav-meetings').click();

    const addNotetaker = page.locator('.nt-upcoming').filter({hasText:'Live cloud call'}).getByRole('link', {name:'Add Notetaker'});
    await page.getByRole('region', {name:'Coming up'}).waitFor();
    if (await page.getByRole('button', {name:/Show .* more/}).isVisible()) await page.getByRole('button', {name:/Show .* more/}).click();
    await addNotetaker.waitFor();
    assert.equal(await page.getByRole('link', {name:'Add Notetaker'}).count(), 1);
    await addNotetaker.click();
    await page.waitForURL(url => url.hash === `#calendar-meeting=${consentId}`);
    const consentRow = page.locator('.mc-event').filter({hasText:'Live cloud call'});
    const attest = consentRow.getByRole('checkbox', {name:'I confirm participants agreed to recording'});
    await attest.waitFor();
    assert.equal(await attest.evaluate(input => input === document.activeElement), true);
    assert.equal(await attest.isChecked(), false);
    assert.deepEqual(approvals, []);
    const approve = consentRow.getByRole('button', {name:'Approve and join'});
    await approve.click();
    await page.getByText('Confirm participant consent before approving this meeting.').waitFor();
    assert.deepEqual(approvals, []);
    await attest.check();
    await Promise.all([
      page.waitForResponse(`https://meetings.example.test/calendar/meetings/${consentId}/approve`),
      approve.click(),
    ]);
    assert.deepEqual(approvals, [{method:'POST', token:'Bearer token', body:{participant_consent_attested:true}}]);
    await page.locator('#nav-meetings').click();
    await join.waitFor();

    let releaseJoinResponse;
    const joinResponse = new Promise(resolve => { releaseJoinResponse = resolve; });
    await page.route(`https://meetings.example.test/calendar/meetings/${eventId}/join`, async route => {
      await joinResponse;
      await route.fulfill({json:{url:'https://meet.example.test/abc'}});
    });
    const [staleTab] = await Promise.all([
      page.context().waitForEvent('page'),
      page.waitForRequest(`https://meetings.example.test/calendar/meetings/${eventId}/join`),
      join.click(),
    ]);
    await page.locator('#sign-out').click();
    await page.locator('#sign-in').waitFor();
    const closed = staleTab.waitForEvent('close', {timeout: 5000});
    releaseJoinResponse();
    await closed;
    assert.equal(staleTab.url(), 'about:blank');
  } finally { await browser.close(); await new Promise(resolve => server.close(resolve)); }
});

test('Notetaker creates an AI connection key once and shows how to add it', async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const browser = await chromium.launch({ headless:true, executablePath:'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' });
  try {
    const page = await browser.newPage();
    await page.route('**/reel/firebase.js*', route => route.fulfill({ contentType:'text/javascript', body:`
      export const FB_CDN='https://sdk.example.test/', CLOUD_CONFIG={firestoreDatabase:'reel'}, EMU=false, googleAccountLabel='a work account';
      const user={uid:'owner',email:'owner@northwind.example',emailVerified:true,getIdToken:async()=> 'token'};
      const auth={currentUser:user}; const am={signOut:async()=>{}, signInWithPopup:async()=>{}};
      export const loadAuth=async()=>({auth,am}); export const observeReelAccount=(_am,_auth,cb)=>{cb(user,user)};
      export const sessionSnapshot=u=>u&&({uid:u.uid,email:u.email,getIdToken:()=>u.getIdToken()}); export const googleSignInProvider=()=>({});
    ` }));
    await page.route('https://sdk.example.test/firebase-firestore.js', route => route.fulfill({contentType:'text/javascript',body:`
      export const getFirestore=()=>({}); export const collection=(...x)=>x; export const query=x=>x;
      export const orderBy=()=>null; export const onSnapshot=(_q,options,cb)=>{queueMicrotask(()=>cb({docs:[]}));return ()=>{}};
    `}));
    await page.route('https://meetings.example.test/**', route => route.fulfill({json:{meetings:[],events:[],config:{enabled:true,calendar_ids:['primary']},capabilities:{calendar:true}}}));
    let tokens = [];
    await page.route('https://delivery.example.test/**', route => {
      const url = new URL(route.request().url());
      if (url.pathname === '/delivery/mcp-tokens') {
        const body = route.request().method() === 'POST' ? route.request().postDataJSON() : null;
        if (body?.create) { tokens = [{id:'t1',label:body.create,created:1795600000}];
          return route.fulfill({json:{tokens,endpoint:'https://delivery.example.test/mcp',created:{id:'t1',token:'reel_mcp_secret'}}}); }
        if (body?.revoke) { tokens = []; }
        return route.fulfill({json:{tokens,endpoint:'https://delivery.example.test/mcp'}});
      }
      if (url.pathname === '/delivery/prompts') return route.fulfill({json:{mine:[],team:[]}});
      if (url.pathname.endsWith('folders')) return route.fulfill({json:{folders:[]}});
      return route.fulfill({json:{meetings:[],next_cursor:null}});
    });
    await page.goto(`http://127.0.0.1:${server.address().port}/reel/notetaker#connect`);
    await page.getByText('No connections yet.').waitFor();
    assert.equal(await page.locator('#nav-connect[aria-current="page"]').count(), 1);
    await page.locator('#connect-label').fill('Claude on my laptop');
    await page.getByRole('button', { name: 'Create connection key' }).click();
    await page.getByText("Copy it now. For your security it won't be shown again.").waitFor();
    const blocks = await page.locator('.nt-code pre').allTextContents();
    assert.equal(blocks[0], 'reel_mcp_secret');
    assert.equal(blocks[1], 'claude mcp add --transport http reel-notetaker https://delivery.example.test/mcp --header "Authorization: Bearer reel_mcp_secret"');
    await page.getByRole('button', { name: "I've copied it" }).click();
    assert.equal(await page.locator('.nt-code').count(), 0);
    assert.equal(await page.getByText('Claude on my laptop').count(), 1);
    await page.getByRole('button', { name: 'Revoke' }).click();
    await page.getByText('No connections yet.').waitFor();
  } finally { await browser.close(); await new Promise(resolve => server.close(resolve)); }
});

test('a just-copied link waits for its first metadata and respects the password gate', async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  try {
    const page = await browser.newPage();
    const url = `http://127.0.0.1:${server.address().port}/v/${'b'.repeat(32)}`;
    const now = Math.floor(Date.now() / 1000);
    let status = 403;
    let metadata = { locked: true };
    await page.route(/meta\.json\?alt=media/, route => route.fulfill({ status, json: metadata }));
    await page.goto(url + '#pending=' + now);
    await page.getByRole('heading', { name: 'Preparing recording' }).waitFor({ timeout: 4000 });
    assert.equal(await page.locator('#player').isVisible(), false);
    status = 200;
    await page.locator('#gate-password').waitFor();
    assert.equal(await page.locator('#player').getAttribute('src'), null);

    status = 404;
    await page.goto('about:blank');
    await page.goto(url + '#pending=' + now);
    await page.getByRole('heading', { name: 'Preparing recording' }).waitFor();
    metadata = { title: 'Synthetic recording', status: 'ready', playback: { mp4: true } };
    status = 200;
    await page.locator('#player').waitFor();
    assert.match(await page.locator('#player').getAttribute('src'), /video\.mp4/);
    assert.equal(new URL(page.url()).hash, '');

    status = 404;
    for (const hash of ['', '#pending=' + (now - 180), '#pending=' + (now + 180), '#pending=broken']) {
      await page.goto('about:blank');
      await page.goto(url + hash);
      await page.getByRole('heading', { name: 'Video not found' }).waitFor({ timeout: 3000 });
    }
  } finally { await browser.close(); await new Promise(resolve => server.close(resolve)); }
});

test('the configured viewer honors gateway throttling without a direct fallback', async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  try {
    const page = await browser.newPage();
    const host = `http://127.0.0.1:${server.address().port}`;
    const organization = await (await page.request.get(host + '/organization.json')).json();
    await page.route('**/organization.json', route => route.fulfill({ json: { ...organization, protectedShareUnlock: true } }));

    const id = 'b'.repeat(32);
    let directKeyedReads = 0;
    await page.route(/meta\.json\?alt=media/, route => {
      if (decodeURIComponent(route.request().url()).includes('/k/')) directKeyedReads++;
      return route.fulfill({ json: { id, locked: true, kdf: { salt: '1'.repeat(32), iterations: 1000 } } });
    });
    let requests = 0;
    let gatewayStatus = 429;
    let restoreStatus = 404;
    const available = { mediaGateway: true, grant: 'test-grant', grantExpiresAt: Date.now() + 900000,
      metadata: { id, room: id + '-' + 'd'.repeat(32), title: 'Synthetic protected video', status: 'ready', playback: { mp4: true }, download: 'video.mp4' } };
    await page.route('https://meetings.example.test/protected-share/media/' + id + '/renew', route =>
      route.fulfill({ status: restoreStatus, json: restoreStatus === 200 ? available : {} }));
    await page.route('https://meetings.example.test/protected-share/unlock', route => {
      const request = route.request();
      assert.equal(request.method(), 'POST');
      const body = request.postDataJSON();
      assert.equal(body.id, id);
      assert.equal(body.password, 'synthetic-passphrase');
      assert.equal('key' in body, false);
      requests++;
      return gatewayStatus !== 200
        ? route.fulfill({ status: gatewayStatus, json: { error: 'Password check unavailable' } })
        : route.fulfill({ json: available });
    });
    await page.goto(host + '/v/' + id);
    await page.locator('#gate-password').fill('synthetic-passphrase');
    await page.locator('#gate-submit').click();
    await page.getByText('Too many password attempts. Try again in a few minutes.').waitFor();
    assert.equal(directKeyedReads, 0);
    assert.equal(await page.locator('#player').isVisible(), false);

    gatewayStatus = 200;
    await page.locator('#gate-submit').click();
    await page.getByRole('heading', { name: 'Synthetic protected video' }).waitFor();
    restoreStatus = 403;
    await page.reload();
    await page.getByText("Couldn't check the password. Check your connection and try again.").waitFor();
    restoreStatus = 200;
    await page.reload();
    await page.getByRole('heading', { name: 'Synthetic protected video' }).waitFor();
    const media = 'https://meetings.example.test/protected-share/media/' + id + '/video.mp4';
    assert.equal(await page.locator('#player').getAttribute('src'), media);
    assert.equal(await page.locator('#download').getAttribute('href'), media + '?download=1');
    assert.equal(await page.locator('#player').getAttribute('crossorigin'), 'use-credentials');
    assert.equal(requests, 2);
    assert.equal(directKeyedReads, 0);
  } finally { await browser.close(); await new Promise(resolve => server.close(resolve)); }
});

test('protected conversations retain the signed-in Google UID and use a separate guest read session', async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  try {
    const page = await browser.newPage();
    const host = `http://127.0.0.1:${server.address().port}`;
    const organization = await (await page.request.get(host + '/organization.json')).json();
    await page.route('**/organization.json', route => route.fulfill({ json: { ...organization, protectedShareUnlock: true } }));
    await page.route('**/reel/firebase.js*', route => route.fulfill({ contentType: 'text/javascript', body: `
      export const FB_CDN='https://sdk.example.test/', CLOUD_CONFIG={firestoreDatabase:'reel'}, EMU=false,
        FIREBASE_CONFIG={projectId:'example-test'}, BUCKET='example.test', STORAGE_ORIGIN='https://storage.example.test';
      export const googleSignInProvider=()=>({});
      export function observeReelAccount(_api,auth,callback) {
        window.googleAuthName=auth.app.name;
        queueMicrotask(()=>callback({uid:'google-uid',displayName:'Signed-in reader',getIdToken:async()=> 'google-token'}));
        return ()=>{};
      }
    ` }));
    await page.route('https://sdk.example.test/firebase-app.js', route => route.fulfill({ contentType: 'text/javascript', body: `
      export const initializeApp=(_cfg,name='primary')=>({name});
      export const deleteApp=async()=>{};
    ` }));
    await page.route('https://sdk.example.test/firebase-auth.js', route => route.fulfill({ contentType: 'text/javascript', body: `
      export const inMemoryPersistence={};
      export const initializeAuth=app=>({app});
      export const getAuth=app=>({app});
      export async function signInWithCustomToken(auth, token) { window.guestSession={name:auth.app.name,token}; }
    ` }));
    await page.route('https://sdk.example.test/firebase-firestore.js', route => route.fulfill({ contentType: 'text/javascript', body: `
      export const getFirestore=app=>({app});
      export const doc=(db,...path)=>({db,path});
      export const collection=(db,...path)=>({db,path});
      export const query=ref=>ref;
      export const orderBy=()=>null;
      export const onSnapshot=()=>()=>{};
      export const getDoc=async()=>({exists:()=>false});
      export const serverTimestamp=()=>0;
      export async function addDoc(ref,data) { window.savedComment={db:ref.db.app.name,path:ref.path,uid:data.uid,text:data.text}; }
    ` }));
    const id = 'b'.repeat(32);
    const room = id + '-' + 'c'.repeat(32);
    await page.route(/meta\.json\?alt=media/, route => route.fulfill({ json: { id, locked:true } }));
    const gateway = 'https://meetings.example.test/protected-share';
    await page.route(gateway + '/media/' + id + '/renew', route => route.fulfill({ status:404 }));
    await page.route(gateway + '/unlock', route => route.fulfill({ json:{ mediaGateway:true, grant:'guest-token',
      grantExpiresAt:Date.now() + 900000, metadata:{ id, room, status:'ready', title:'Synthetic protected video', playback:{ mp4:true } },
    } }));
    let authorized = 0;
    await page.route(gateway + '/media/' + id + '/authorize', route => {
      assert.equal(route.request().headers().authorization, 'Bearer google-token');
      authorized++;
      return route.fulfill({ status: 204 });
    });

    await page.goto(host + '/v/' + id);
    await page.locator('#gate-password').fill('synthetic-passphrase');
    await page.locator('#gate-submit').click();
    await page.locator('#tab-comments').click();
    await page.getByText('Commenting as Signed-in reader').waitFor();
    await page.locator('#comment-text').fill('Synthetic verified comment');
    await page.locator('#comment-submit').click();
    await page.waitForFunction(() => window.savedComment);
    const result = await page.evaluate(() => ({ guest: window.guestSession, primary: window.googleAuthName, comment: window.savedComment }));
    assert.match(result.guest.name, /^reel-share-/);
    assert.equal(result.guest.token, 'guest-token');
    assert.equal(result.primary, 'primary');
    assert.deepEqual(result.comment, { db:'primary', path:['videos', room, 'comments'], uid:'google-uid', text:'Synthetic verified comment' });
    assert.equal(authorized, 1);
  } finally { await browser.close(); await new Promise(resolve => server.close(resolve)); }
});

test('a protected embed offers the standalone viewer when its media cookie is blocked', async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  try {
    const page = await browser.newPage();
    const host = `http://127.0.0.1:${server.address().port}`;
    const organization = await (await page.request.get(host + '/organization.json')).json();
    await page.route('**/organization.json', route => route.fulfill({ json: { ...organization, protectedShareUnlock: true } }));
    const id = 'c'.repeat(32);
    const gateway = organization.meetingServiceURL + '/protected-share';
    await page.route(/meta\.json\?alt=media/, route => route.fulfill({ json: { id, locked: true } }));
    await page.route(gateway + '/media/' + id + '/renew', route => route.fulfill({ status: 404 }));
    await page.route(gateway + '/unlock', route => route.fulfill({ json: {
      mediaGateway: true, grant: 'test-grant', grantExpiresAt: Date.now() + 900000,
      metadata: { id, room: id + '-' + 'd'.repeat(32), title: 'Synthetic embedded video', status: 'ready', playback: { mp4: true } },
    } }));
    let blocked = true;
    await page.route(gateway + '/media/' + id + '/meta.json', route => {
      assert.equal(route.request().method(), 'HEAD');
      return route.fulfill({ status: blocked ? 404 : 200 });
    });
    await page.goto(host + '/v/' + id + '?embed=1');
    await page.locator('#gate-password').fill('synthetic-passphrase');
    await page.locator('#gate-submit').click();
    const link = page.getByRole('link', { name: 'Open recording in a new tab' });
    await link.waitFor();
    assert.equal(await link.getAttribute('href'), organization.viewerBase + '/v/' + id);
    assert.equal(await link.getAttribute('target'), '_blank');
    assert.equal(await page.getByLabel('Recording link').inputValue(), organization.viewerBase + '/v/' + id);
    assert.equal(await page.locator('#gate-password').inputValue(), '');
    assert.equal(await page.locator('#player').isVisible(), false);
    blocked = false;
    await page.locator('#gate-password').fill('synthetic-passphrase');
    await page.locator('#gate-submit').click();
    await page.locator('#player[src]').waitFor({ state: 'attached' });
    assert.equal(await link.isVisible(), false);
    assert.equal(await page.locator('#player').getAttribute('src'), gateway + '/media/' + id + '/video.mp4');
  } finally { await browser.close(); await new Promise(resolve => server.close(resolve)); }
});

test('the library overlaps playback lookup with navigation and skips locked transcripts', async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const browser = await chromium.launch({ channel: 'chrome' });
  try {
    const page = await browser.newPage();
    const host = 'http://127.0.0.1:' + server.address().port;
    const id = 'c'.repeat(32);
    await page.route('https://www.gstatic.com/**', route => route.abort());
    await page.route('**/library.js*', async route => {
      const source = await readFile(join(web, 'library.js'), 'utf8');
      await route.fulfill({ contentType: 'text/javascript', body: source + '\nwindow.playFixture = playRecording;' });
    });
    let locked = false, reads = [];
    await page.route(/firebasestorage\.googleapis\.com/, route => {
      const file = decodeURIComponent(new URL(route.request().url()).pathname).split('/').pop();
      if (file === 'video.mp4') return route.abort();
      reads.push(file);
      const json = file === 'meta.json'
        ? { locked, status: 'ready', title: 'Test clip', playback: { mp4: true }, transcriptStatus: 'ready' }
        : { segments: [{ start: 0, end: 2, text: 'Fixture caption' }] };
      return route.fulfill({ json, headers: { 'Access-Control-Allow-Origin': '*' } });
    });
    await page.goto(host + '/recorder');
    await page.waitForFunction(() => !!window.playFixture);
    const play = () => page.evaluate(id => {
      const mount = document.createElement('meta');
      mount.name = 'reel-share-base'; mount.content = '/v'; document.head.append(mount);
      window.playFixture({ id, title: 'Test clip' });
    }, id);
    await play();
    const frame = page.frameLocator('#inline-player iframe');
    await frame.locator("#segments li").filter({ hasText: "Fixture caption" }).waitFor({ state: 'attached', timeout: 5000 });
    assert.deepEqual(reads, ['meta.json', 'transcript.json']);
    assert.equal(await page.locator('#inline-player iframe').evaluate(f => f.recordingRequests.size), 0);
    await page.click('#close-player');
    await page.locator("#inline-player iframe").waitFor({ state: "detached" });
    reads = []; locked = true;
    await play();
    await frame.locator('#gate-password').waitFor({ state: 'attached', timeout: 5000 });
    await frame.locator('#gate:not([hidden])').waitFor({ state: 'attached', timeout: 5000 });
    assert.deepEqual(reads, ['meta.json']);
  } finally { await browser.close(); await new Promise(resolve => server.close(resolve)); }
});

test('standalone viewer starts metadata before configuration and respects denied or locked shares', async () => {
  const browser = await chromium.launch({ channel: 'chrome' });
  try {
    const page = await browser.newPage();
    const host = 'https://watch.example.test';
    const id = 'a'.repeat(32);
    const html = (await readFile(join(web, 'v.html'), 'utf8'))
      .replace('data-storage-bucket=""', 'data-storage-bucket="example.test"')
      .replace('<head>', '<head><meta name="reel-share-base" content="/recorderai/v">');
    let status, locked, reads, releaseConfig, playbackReady = false, heldTranscript = Promise.resolve();
    await page.route('**/*', async route => {
      const url = new URL(route.request().url());
      const path = url.pathname;
      if (url.hostname === 'firebasestorage.googleapis.com') {
        const file = decodeURIComponent(path).split('/').pop();
        reads.push(file);
        if (file === 'transcript.json') {
          await heldTranscript;
          return route.fulfill({ json: { segments: [{ start: 0, end: 2, text: 'Fixture caption' }] }, headers: { 'Access-Control-Allow-Origin': '*' } });
        }
        if (file !== 'meta.json') return route.abort();
        return route.fulfill({ status, json: { id, locked, status: 'ready', playback: { mp4: playbackReady, hls: false }, transcriptStatus: 'ready' },
          headers: { 'Access-Control-Allow-Origin': '*' } });
      }
      if (url.origin !== host) return route.abort();
      if (path === '/recorderai/v/' + id) return route.fulfill({ contentType: 'text/html', body: html });
      if (path === '/organization.json') {
        await releaseConfig;
        return route.fulfill({ json: { allowedEmailDomain: 'northwind.example', bucket: 'example.test',
          authDomain: 'example.test', projectID: 'example-test', apiKey: 'test', viewerPath: 'v', firestoreDatabase: 'reel',
          viewerBase: host, webBase: host, notesBaseURL: host + '/library', speechServiceURL: host,
          deliveryServiceURL: host, meetingServiceURL: host } });
      }
      const body = await readFile(join(web, path)).catch(() => null);
      return body ? route.fulfill({ body, contentType: types[extname(path)] }) : route.abort();
    });
    for (status of [200, 403, 404]) {
      reads = []; locked = status === 200;
      let resume;
      releaseConfig = new Promise(resolve => { resume = resolve; });
      const requested = page.waitForRequest(/meta\.json\?alt=media/, { timeout: 4000 });
      await page.goto(host + '/recorderai/v/' + id, { waitUntil: 'commit' });
      try { await requested; } finally { resume(); }
      if (locked) await page.locator('#gate-password').waitFor({ timeout: 4000 });
      else await page.locator('#title').filter({ hasText: /unavailable|not found|expired/i }).waitFor({ timeout: 4000 });
      assert.deepEqual(reads, ['meta.json']);
      assert.equal(await page.locator('#player').getAttribute('src'), null);
    }
    reads = []; status = 200; locked = false;
    let resume;
    releaseConfig = new Promise(resolve => { resume = resolve; });
    const transcriptRequest = page.waitForRequest(/transcript\.json\?alt=media/, { timeout: 4000 });
    await page.goto(host + '/recorderai/v/' + id, { waitUntil: 'commit' });
    try { await transcriptRequest; } finally { resume(); }
    await page.locator('#segments li').filter({ hasText: 'Fixture caption' }).waitFor({ timeout: 4000 });
    assert.equal(await page.locator('#player').getAttribute('src'), null);
    await page.locator('#tab-transcript').click();
    await page.locator('#transcript-search').fill('Fixture');
    assert.equal(await page.locator('#transcript-match-count').textContent(), '1 match');
    assert.equal(await page.evaluate(() => performance.getEntriesByName('reel:transcript-ready').length), 1);
    assert.deepEqual(reads, ['meta.json', 'transcript.json']);
    reads = []; playbackReady = false;
    const delayed = Promise.withResolvers(); heldTranscript = delayed.promise;
    try {
      const request = page.waitForRequest(/transcript\.json\?alt=media/, { timeout: 4000 });
      await page.goto(host + '/recorderai/v/' + id, { waitUntil: 'commit' });
      await request;
      await page.getByText('Preparing video…', { exact: true }).waitFor();
      playbackReady = true;
      await page.locator('#player[src]').waitFor({ state: 'attached', timeout: 5000 });
      assert.equal(reads.filter(name => name === 'meta.json').length, 2);
      assert.equal(reads.filter(name => name === 'transcript.json').length, 1);
      assert.equal(await page.evaluate(() => performance.getEntriesByName('reel:transcript-ready').length), 0);
      delayed.resolve();
      await page.locator('#segments li').filter({ hasText: 'Fixture caption' }).waitFor({ timeout: 4000 });
      assert.equal(reads.filter(name => name === 'transcript.json').length, 1);
    } finally { delayed.resolve(); }
  } finally { await browser.close(); }
});

test('standalone viewer paints supplied transcript before modules and reuses its validated data', async () => {
  const browser = await chromium.launch({ channel: 'chrome' });
  try {
    const page = await browser.newPage();
    const host = 'https://watch.example.test';
    const id = 'd'.repeat(32);
    await page.addInitScript(() => {
      window.playCalls = 0;
      HTMLMediaElement.prototype.play = function () {
        window.playCalls++;
        return Promise.resolve();
      };
    });
    const hostile = '<img src=x onerror=alert(1)> hello';
    const meta = { id, schemaVersion: 2, status: 'ready', locked: false, expiresAt: null,
      linkPreviewAllowed: true, transcriptStatus: 'ready', title: '<b>Recording</b>', playback: { mp4: true } };
    const transcript = { id, schemaVersion: 1, segments: [{ start: 0, end: 2, text: hostile }] };
    const html = (await readFile(join(web, 'v.html'), 'utf8'))
      .replace('data-storage-bucket=""', 'data-storage-bucket="example.test"')
      .replace('<head>', '<head><meta name="reel-share-base" content="/recorderai/v">')
      .replaceAll('<link rel="stylesheet"', '<link rel="stylesheet" media="print" onload="this.media=&quot;all&quot;"')
      .replace('<script type="application/json" id="viewer-initial">null</script>',
        `<script type="application/json" id="viewer-initial">${JSON.stringify({ bucket: 'example.test', meta, transcript })}</script>`);
    let releaseConfig;
    const reads = [];
    await page.route('**/*', async route => {
      const url = new URL(route.request().url());
      if (url.hostname === 'firebasestorage.googleapis.com') {
        reads.push(decodeURIComponent(url.pathname).split('/').pop());
        return route.abort();
      }
      if (url.origin !== host) return route.abort();
      if (url.pathname === '/recorderai/v/' + id) return route.fulfill({ contentType: 'text/html', body: html });
      if (url.pathname.endsWith('.css')) await releaseConfig;
      if (url.pathname === '/organization.json') {
        await releaseConfig;
        return route.fulfill({ json: { allowedEmailDomain: 'northwind.example', bucket: 'example.test',
          authDomain: 'example.test', projectID: 'example-test', apiKey: 'test', viewerPath: 'v', firestoreDatabase: 'reel',
          viewerBase: host, webBase: host, notesBaseURL: host + '/library', speechServiceURL: host,
          deliveryServiceURL: host, meetingServiceURL: host } });
      }
      const body = await readFile(join(web, url.pathname)).catch(() => null);
      return body ? route.fulfill({ body, contentType: types[extname(url.pathname)] }) : route.abort();
    });
    let resume;
    releaseConfig = new Promise(resolve => { resume = resolve; });
    await page.goto(host + '/recorderai/v/' + id, { waitUntil: 'commit' });
    const line = page.locator('#segments li').filter({ hasText: 'hello' });
    await line.waitFor({ state: 'visible', timeout: 1000 });
    assert.equal(await page.locator('#title').textContent(), meta.title);
    assert.equal(await line.locator('img').count(), 0);
    const play = page.getByRole('button', { name: 'Play recording' });
    await play.waitFor({ state: 'visible', timeout: 1000 });
    assert.equal(await page.evaluate(() => window.playCalls), 0);
    await play.focus();
    await page.keyboard.press('Enter');
    await play.waitFor({ state: 'hidden', timeout: 1000 });
    assert.equal(await page.evaluate(() => window.playCalls), 1);
    resume();
    await page.locator('#segments li span').waitFor({ state: 'visible', timeout: 5000 });
    await play.click();
    assert.equal(await page.evaluate(() => window.playCalls), 2);
    await page.locator('#tab-overview').click();
    await page.locator('#tab-transcript').click();
    assert.equal(await page.locator('#segments li').count(), 1);
    assert.deepEqual(reads.filter(file => file === 'meta.json' || file === 'transcript.json'), []);

    releaseConfig = new Promise(resolve => { resume = resolve; });
    await page.goto(host + '/recorderai/v/' + id + '?t=2', { waitUntil: 'commit' });
    await line.waitFor({ state: 'visible', timeout: 1000 });
    assert.equal(await play.isVisible(), false);
    assert.equal(await page.evaluate(() => window.playCalls), 0);
    resume();
    await play.waitFor({ state: 'visible', timeout: 5000 });
  } finally { await browser.close(); }
});

test('Meeting playback seeks, skips silence and shares recordings and clips with signed-in accounts', async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const browser = await chromium.launch({ headless:true, executablePath:'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' });
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    const base = `http://127.0.0.1:${server.address().port}/reel/notetaker`;
    const id = 'reel_' + 'a'.repeat(64), event = 'e'.repeat(64), share = 'b'.repeat(64), clipID = 'c'.repeat(64);
    const segments = [
      {start:0, end:2, text:'Hello world', speaker_name:'Speaker 1', speaker_turn_count:2, caption_alternative:'Hello all', words:[{start:0,end:0.8,text:'Hello'},{start:0.8,end:2,text:'world'}]},
      {start:5, end:7, text:'Next passage', speaker_name:'Speaker 1', speaker_turn_count:2},
    ];
    const playback = { title:'Synthetic meeting', event_id:event, video_available:true, audio_available:true,
      revision:'r1', edits:{}, can_regenerate:true, original_actions:[{task:'Review passage', evidence:'Next passage', start:5}],
      segments, silences:[{start:2,end:5}], can_share:true, share_id:share, shares:[], comments:[], bookmarks:[] };
    const clip = { id:clipID, start:0, end:2, kind:'audio', recipients:[] };
    const writes = [];
    let signedURLs = 0;
    await page.route('**/reel/firebase.js*', route => route.fulfill({contentType:'text/javascript',body:`
      export const FB_CDN='https://sdk.example.test/', CLOUD_CONFIG={firestoreDatabase:'reel'}, EMU=false;
      const user={uid:'owner',email:'owner@northwind.example',emailVerified:true,getIdToken:async()=> 'token'};
      const auth={currentUser:user}; const am={signOut:async()=>window.changeAccount(null)};
      export const loadAuth=async()=>({auth,am}); export const observeReelAccount=(_am,_auth,cb)=>{
        window.changeAccount=u=>{auth.currentUser=u;cb(u,u)}; window.changeAccount(sessionStorage.signedOut ? null : user);
      };
      export const sessionSnapshot=u=>u&&({uid:u.uid,email:u.email,getIdToken:()=>u.getIdToken()});
    `}));
    await page.route('https://delivery.example.test/**', route => route.fulfill({json:{meeting:{id, title:playback.title, segments, summary:'Outcome\nNotes\n\nAction items\n• Owner unconfirmed: Review passage'}}}));
    // Eight seconds of synthetic PCM silence, served as a playable media fixture.
    const wav = Buffer.alloc(44 + 8 * 8000 * 2);
    wav.write('RIFF'); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8);
    wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
    wav.writeUInt32LE(8000, 24); wav.writeUInt32LE(16000, 28); wav.writeUInt16LE(2, 32);
    wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(wav.length - 44, 40);
    await page.route('https://storage.googleapis.com/**', route => {
      const range = route.request().headers().range;
      const start = Number(range?.match(/bytes=(\d+)/)?.[1] || 0);
      return route.fulfill({ status:206, body:wav.subarray(start), contentType:'audio/wav',
        headers:{'Accept-Ranges':'bytes','Content-Range':`bytes ${start}-${wav.length-1}/${wav.length}`} });
    });
    await page.route('https://meetings.example.test/**', route => {
      const req = route.request(), path = new URL(req.url()).pathname;
      assert.equal(req.headers().authorization, 'Bearer token');
      const data = req.postDataJSON();
      if (data) writes.push({path,data});
      if (path.endsWith('/playback')) {
        if (data?.action === 'comment') playback.comments.push({...data,id:'comment',by:'owner@northwind.example'});
        if (data?.action === 'bookmark') playback.bookmarks.push({...data,id:'bookmark'});
        if (data?.action === 'share') playback.shares.push(data.email);
        if (path.includes('/shared/')) return route.fulfill({json:{playback:{title:playback.title, segments:segments.map(({start,end,text}) => ({start,end,text})), can_share:false,video_available:true}}});
        if (data?.action === 'correct_turn') {
          assert.deepEqual(data,{action:'correct_turn',revision:'r1',index:0,text:'Hello team',speaker_name:'Morgan',all_turns:true});
          playback.revision = 'r2';
          playback.edits = {0:{text:data.text,speaker_name:data.speaker_name},1:{speaker_name:data.speaker_name}};
        }
        if (data?.action === 'regenerate_recap') {
          assert.equal(data.revision,'r2');
          playback.revision = 'r3';
          playback.private_recap = {summary:'Updated private notes',action_items:[{task:'Review passage',evidence:'Next passage',start:5}]};
        }
        if (data?.action === 'reset_transcript') {
          assert.equal(data.revision,'r3');
          playback.revision = 'r4'; playback.edits = {}; playback.private_recap = null;
        }
        return route.fulfill({json:{playback}});
      }
      if (path.includes('/artifacts/')) return route.fulfill({json:{url:'https://storage.googleapis.com/example.test/media?version=' + ++signedURLs, expires_in:300}});
      if (path.endsWith('/clips')) return route.fulfill({json:data ? {clip} : {clips:[]}});
      if (path === '/clips/' + clipID + '/share') { assert.equal(data.action, 'share'); clip.recipients = [data.email]; return route.fulfill({json:{clip}}); }
      if (path === '/clips/' + clipID) return route.fulfill({json:{clip}});
      if (path === '/clips/' + clipID + '/media') return route.fulfill({body:wav,contentType:'audio/wav'});
      return route.fulfill({status:404});
    });
    await page.goto(base + '#meetings/' + id);
    await page.getByRole('button', {name:'Play video'}).click();
    const player = page.locator('.mp-dialog');
    const media = player.locator('video');
    await player.getByLabel('Playback speed').selectOption('1.5');
    assert.equal(await media.evaluate(m => m.playbackRate), 1.5);
    await page.waitForFunction(() => document.querySelector('video').readyState >= 2);
    await player.getByRole('button',{name:'world'}).click();
    await media.evaluate(m => {m.pause(); m.currentTime = 1;});
    await player.locator('.mp-captions .mp-active').filter({hasText:'world'}).waitFor();
    await player.getByRole('button',{name:'Captions'}).click();
    assert.equal(await player.locator('.mp-captions').isHidden(),true);
    await player.getByLabel('Skip silence').check();
    await media.evaluate(m => {m.currentTime = 2.5; return m.play();});
    await page.waitForFunction(() => document.querySelector('video').currentTime >= 5);
    await media.evaluate(m => m.pause());
    await player.getByRole('button',{name:'Bookmark'}).click();
    await player.getByText('Bookmark',{exact:true}).nth(1).waitFor();
    await player.getByLabel('Comment at the current time').fill('Review this');
    await player.getByRole('button',{name:'Comment',exact:true}).click();
    await player.getByText(/Review this/).waitFor();
    assert.ok(writes[0].data.at_ms >= 5000);
    await media.evaluate(m => {
      const now = Date.now();
      Date.now = () => now + 300000;
      m.dispatchEvent(new Event('error'));
      Date.now = () => now;
    });
    await page.waitForFunction(() => document.querySelector('video').currentTime >= 5 && document.querySelector('video').readyState >= 2);
    assert.equal(signedURLs,2);
    assert.equal(await media.evaluate(m => m.playbackRate),1.5);
    await player.getByText('Share recording',{exact:true}).click();
    await player.getByLabel('Share recording recipient').fill('reader@northwind.example');
    await player.getByRole('button',{name:'Grant access'}).click();
    await player.getByText('reader@northwind.example').waitFor();
    assert.equal(await player.getByLabel('Share recording link').inputValue(), base + '?sharedMeeting=' + share);
    await player.getByRole('button',{name:'Hello'}).focus();
    await page.keyboard.press('Shift+ArrowRight');
    await player.getByRole('button',{name:'Create clip'}).click();
    assert.deepEqual(writes.at(-1),{path:'/calendar/meetings/' + event + '/clips',data:{start:0,end:2}});
    const section = player.locator('details').filter({hasText:'Clip ·'});
    await section.getByRole('textbox',{name:/recipient/}).fill('reader@northwind.example');
    await section.getByRole('button',{name:'Grant access'}).click();
    await section.getByText('reader@northwind.example').waitFor();
    assert.equal(await section.getByRole('textbox',{name:/link/}).inputValue(),base + '?clip=' + clipID);
    await player.getByText('Compare wording').click();
    await player.getByText('Hello all').waitFor();
    await player.getByRole('button',{name:'Edit turn at 0:00'}).click();
    await player.getByLabel('Speaker name').fill('Morgan');
    await player.getByLabel('Rename across all 2 turns for this speaker').check();
    await player.getByLabel('Transcript text').fill('Hello team');
    await player.getByRole('button',{name:'Save correction'}).click();
    await player.getByRole('button',{name:'View original'}).waitFor();
    assert.equal(await player.getByText('Morgan',{exact:true}).count(),2);
    await player.getByRole('button',{name:'View original'}).click();
    await player.getByRole('button',{name:'world'}).waitFor();
    await player.getByRole('button',{name:'View corrections'}).click();
    await player.getByRole('button',{name:'team',exact:true}).waitFor();
    await player.getByRole('button',{name:'Regenerate private recap'}).click();
    await player.getByText('Updated private notes').waitFor();
    await player.getByRole('button',{name:'Play evidence at 0:05'}).click();
    await page.waitForFunction(() => document.querySelector('video').currentTime >= 5);
    await media.evaluate(m => m.pause());
    await page.setViewportSize({width:390,height:844});
    await player.getByRole('button',{name:'Edit turn at 0:05'}).click();
    assert.equal(await player.evaluate(d => d.scrollWidth <= d.clientWidth),true);
    assert.equal(await player.locator('.mp-passages').evaluate(d => d.scrollWidth <= d.clientWidth),true);
    await player.getByRole('button',{name:'Cancel'}).click();
    page.once('dialog', dialog => dialog.accept());
    await player.getByRole('button',{name:'Reset to original'}).click();
    await player.getByRole('button',{name:'world'}).waitFor();
    assert.equal(await player.getByText('Updated private notes').count(),0);
    await page.keyboard.press('Escape');
    await player.waitFor({state:'detached'});
    await page.getByRole('tab',{name:'Action items (1)'}).click();
    await page.getByRole('button',{name:'Play commitment at 0:05'}).click();
    await page.waitForFunction(() => document.querySelector('video')?.currentTime >= 5);
    await page.keyboard.press('Escape');
    await player.waitFor({state:'detached'});
    await page.getByRole('tab',{name:'Transcript'}).click();
    await page.getByRole('button',{name:'Review and correct transcript privately'}).click();
    await player.getByRole('button',{name:'Edit turn at 0:05'}).waitFor();
    assert.equal(await media.evaluate(m => m.paused),true);
    await page.goto(base + '?sharedMeeting=' + share);
    await page.locator('.mp-shared video').waitFor();
    assert.equal(await page.getByText('Share recording').count(),0);
    assert.equal(await page.getByRole('button',{name:/Edit turn|Regenerate private/}).count(),0);
    await page.goto(base + '?clip=' + clipID);
    await page.locator('.mp-shared audio').waitFor();
    await page.locator('#sign-out').click();
    assert.equal(await page.locator('.mp-shared audio').count(),0);
    await page.evaluate(() => {sessionStorage.signedOut = 'true';});
    await page.goto(base + '?sharedMeeting=' + share);
    await page.getByText(/Sign in to see your meeting notes/).waitFor();
    assert.equal(await page.locator('.mp-shared').count(),0);
  } finally { await browser.close(); await new Promise(resolve => server.close(resolve)); }
});
