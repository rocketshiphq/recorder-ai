import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import * as C from "../../web/reel/core.js";

const localWeb = fileURLToPath(new URL("../../web/", import.meta.url));
const config = await readFile(new URL("../../.reel/test-fixture/web/organization.json", import.meta.url));
const organization = JSON.parse(config);
assert.equal(organization.projectID, "demo-reel");
const storage = "http://127.0.0.1:9199", firestore = "http://127.0.0.1:8080";
const cloud = { ...C.CLOUD, ...organization, storageOrigin: storage };
const sdk = new URL("./node_modules/firebase/", import.meta.url);
const { version } = JSON.parse(await readFile(new URL("package.json", sdk)));
const types = { ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".css": "text/css", ".json": "application/json", ".svg": "image/svg+xml" };

const target = `<!doctype html><title>Reel tab share fixture</title><canvas id="canvas" width="640" height="360"></canvas>
<script>
const context = canvas.getContext("2d");
let frame = 0;
const draw = () => {
  context.fillStyle = "hsl(" + (++frame % 360) + ", 60%, 40%)";
  context.fillRect(0, 0, 640, 360);
  requestAnimationFrame(draw);
};
draw();
</script>`;

async function scenario(browser, name, { web = localWeb, signedIn = true, autoUpload = true, cancel = false,
  logout = false, revoke = false, revokeCopy = false, supersede = false, rejectHLS = false, baseline = false, duration = 5500 } = {}) {
  if (process.env.REEL_TAB_CASE && process.env.REEL_TAB_CASE !== name) return;
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    const path = url.pathname;
    if (path === "/target") { res.writeHead(200, { "Content-Type": "text/html" }).end(target); return; }
    const asset = path.startsWith("/v/") ? "/v.html" : path === "/record" ? "/record.html" : path;
    try {
      const file = path === "/organization.json" ? config : await readFile(resolve(web, "." + asset));
      res.writeHead(200, { "Content-Type": types[extname(asset)] || "application/octet-stream" }).end(file);
    } catch { res.writeHead(404).end(); }
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const context = await browser.newContext({ permissions: ["clipboard-read", "clipboard-write"] });
  const network = { stages: 0, publication: 0, deletes: 0 };
  let releasePlaylist;
  const playlist = new Promise(resolve => { releasePlaylist = resolve; });
  let viewerContext;
  try {
    async function routeTraffic(route) {
      const url = new URL(route.request().url()), method = route.request().method();
      if (url.origin === origin || url.origin === "http://127.0.0.1:9099") return route.continue();
      if (url.origin === firestore) {
        if (method === "PATCH" && /\/recordings\//.test(url.pathname)) network.publication++;
        return route.continue();
      }
      if (url.origin === storage) {
        if (method === "DELETE") network.deletes++;
        if (method === "POST") {
          const object = url.searchParams.get("name") ?? "";
          if (object.endsWith(".m4s")) network.stages++;
          if (object.endsWith("/meta.json")) network.publication++;
          if (rejectHLS && object.endsWith("/video.m3u8")) {
            return route.fulfill({ status: 403, body: "Synthetic HLS rejection", headers: { "Access-Control-Allow-Origin": "*" } });
          }
          if ((revokeCopy || supersede) && object.endsWith("/video.m3u8")) await playlist;
          if (object.endsWith("/video.mp4")) await new Promise(resolve => setTimeout(resolve, 1600));
          else if (object) await new Promise(resolve => setTimeout(resolve, 180));
        }
        return route.continue();
      }
      const filename = url.pathname.split("/").pop();
      if (url.href === `https://www.gstatic.com/firebasejs/${version}/${filename}` &&
        ["firebase-app.js", "firebase-auth.js", "firebase-firestore.js"].includes(filename)) {
        return route.fulfill({ path: fileURLToPath(new URL(filename, sdk)), contentType: "text/javascript",
          headers: { "Access-Control-Allow-Origin": "*" } });
      }
      return route.abort();
    }
    await context.route(/^https?:\/\//, routeTraffic);
    const fixture = await context.newPage();
    await fixture.goto(`${origin}/target`);
    const page = await context.newPage();
    page.on("pageerror", error => console.error(`${name}: ${error.message}`));
    page.on("response", response => {
      if (response.status() >= 400 && new URL(response.url()).origin === origin) console.error(`${name}: HTTP ${response.status()} for ${new URL(response.url()).pathname}`);
    });
    await page.goto(`${origin}/record?source=tab&emulator=1`);
    await page.waitForFunction(() => !!window.__reel?.library, null, { timeout: 5000 });
    const auth = async (signIn, username = name) => page.evaluate(async ({ signIn, email }) => {
      const { loadAuth } = await import("/reel/firebase.js");
      const { auth, am } = await loadAuth();
      if (!signIn) return am.signOut(auth);
      const credential = am.GoogleAuthProvider.credential(JSON.stringify({ sub: email, email, email_verified: true, name: "Tab fixture" }));
      await am.signInWithCredential(auth, credential);
    }, { signIn, email: `${username}@${organization.allowedEmailDomain}` });
    if (signedIn) {
      await auth(true);
      await page.waitForFunction(() => !document.getElementById("sign-out").hidden);
    }
    await page.evaluate(({ autoUpload }) => {
      const configure = (id, value) => {
        const input = document.getElementById(id);
        if (input.type === "checkbox") input.checked = value;
        else input.value = value;
        input.dispatchEvent(new Event("change"));
      };
      configure("camera-on", false);
      configure("audio", "none");
      configure("auto-upload", autoUpload);
      configure("copy-on-stop", true);
      configure("upload-mp4", true);
      configure("countdown", "0");
      configure("fps", "24");
      configure("quality", "p720");
    }, { autoUpload });
    await page.locator("#start").click();
    await page.waitForFunction(() => window.__reel.state().phase === "recording");
    await page.waitForTimeout(duration);
    const { id, shareID } = await page.evaluate(() => window.__reel.state().recording);
    if (!baseline && signedIn && autoUpload && duration > 4000) {
      try {
        await page.waitForFunction(() => window.__reel.state().uploader?.progress.uploaded.length > 0, null,
          { timeout: 8000, polling: 100 });
      } catch (error) {
        const status = await page.evaluate(() => {
          const { log, uploader, session } = window.__reel.state();
          return { segments: log?.segments.length, liveUpload: !!uploader, elapsed: session?.elapsed, error: uploader?.lastError };
        });
        throw new Error(`${name}: no media uploaded before Stop: ${JSON.stringify(status)}`, { cause: error });
      }
      assert.ok(network.stages > 0, "media uploads before Stop only after opt-in");
      assert.equal(network.publication, 0, "no viewer metadata or library indexing before Stop");
    }
    if (cancel) {
      page.once("dialog", dialog => dialog.accept());
      await page.evaluate(() => document.getElementById("cancel").click());
      await page.waitForFunction(id => !window.__reel.library.get(id), id);
      assert.equal(network.publication, 0, "cancel exposed no share");
      assert.equal((await fetch(C.downloadURL(shareID, C.segmentFile(1), null, cloud))).status, 404);
      return;
    }
    if (logout) {
      await auth(false);
      await page.waitForFunction(() => document.getElementById("sign-out").hidden);
      await auth(true, name + "-other-account");
      await page.waitForFunction(() => !document.getElementById("sign-out").hidden);
    }
    async function setCheckbox(id, checked) {
      await page.evaluate(({ id, checked }) => {
        const input = document.getElementById(id);
        input.checked = checked;
        input.dispatchEvent(new Event("change"));
      }, { id, checked });
    }
    if (revoke) {
      await setCheckbox("auto-upload", false);
      await setCheckbox("auto-upload", true);
    }
    const clipboard = "Tab share test sentinel";
    if (revokeCopy || supersede) await page.evaluate(text => navigator.clipboard.writeText(text), clipboard);
    const stoppedAt = Date.now();
    await page.locator("#stop").click();
    await page.waitForFunction(id => window.__reel.library.get(id)?.captureState === "complete", id);
    const localMs = Date.now() - stoppedAt;
    if (!signedIn || !autoUpload || logout || revoke) {
      if (revoke) {
        await page.waitForFunction(id => window.__reel.library.get(id)?.upload === "localOnly", id);
        assert.equal((await fetch(C.downloadURL(shareID, C.segmentFile(1), null, cloud))).status, 404);
      } else if (logout) {
        await page.waitForFunction(id => !!window.__reel.library.get(id)?.upload.failed?.startsWith("Sharing stopped"), id);
        assert.equal(await page.locator(`[data-id="${id}"]`).count(), 0, "previous owner's clip is hidden");
        assert.equal(network.deletes, 0, "the second account never attempts deletion");
      } else assert.equal(network.stages, 0);
      assert.equal(network.publication, 0);
      assert.equal(await page.locator("#last-link").textContent(), "");
      return;
    }
    if (revokeCopy) {
      await setCheckbox("copy-on-stop", false);
      await setCheckbox("copy-on-stop", true);
      releasePlaylist();
    }
    if (supersede) {
      await page.locator("#start").click();
      await page.waitForFunction(() => window.__reel.state().phase === "recording");
      releasePlaylist();
      await page.waitForFunction(id => window.__reel.library.get(id)?.upload === "uploaded", id);
      assert.equal(await page.locator("#last-link").textContent(), "");
      assert.equal(await page.evaluate(() => navigator.clipboard.readText()), clipboard);
      return;
    }
    await page.waitForFunction(() => document.getElementById("last-link").textContent);
    const url = await page.locator("#last-link").textContent();
    await page.waitForFunction(async expected => await navigator.clipboard.readText() === expected, revokeCopy ? clipboard : url);
    const linkMs = Date.now() - stoppedAt;
    const link = new URL(url);
    const meta = await (await fetch(C.downloadURL(shareID, C.File.meta, null, cloud))).json();
    assert.equal(meta.status, "ready");
    assert.ok(meta.playback.hls || meta.playback.mp4);
    if (rejectHLS) assert.deepEqual(meta.playback, { hls: false, mp4: true });
    viewerContext = await browser.newContext();
    await viewerContext.route(/^https?:\/\//, routeTraffic);
    const viewer = await viewerContext.newPage();
    await viewer.goto(`${origin}${link.pathname}?emulator=1`);
    await viewer.waitForFunction(async () => {
      const video = document.getElementById("player");
      if (!video || video.hidden || video.readyState < 2) return false;
      video.muted = true;
      video.play().catch(() => {});
      return video.currentTime > 0.1;
    }, null, { timeout: 15000 });
    const frameMs = Date.now() - stoppedAt;
    console.log(JSON.stringify({ name, localMs, linkMs, frameMs, media: meta.playback }));
    if (!baseline && !rejectHLS) assert.equal(meta.playback.mp4, false, "the usable link arrived before the optional MP4");
    if (name === "early-tab-share") {
      // Expiry set while the optional MP4 is still uploading must cover the streaming and MP4 copies.
      await page.evaluate(async ({ id }) => {
        const { publisher, library } = window.__reel;
        const recording = library.get(id);
        await publisher.updateAccess(recording, { keep: true }, new Date(), { expectedOwnerUID: recording.recordingOwnerUID });
      }, { id });
      for (const file of [C.File.meta, C.File.playlist, C.File.video]) {
        assert.equal((await fetch(C.downloadURL(shareID, file, null, cloud))).status, 403, `${file} expires`);
      }
    }
  } finally {
    releasePlaylist();
    await viewerContext?.close();
    await context.close();
    await new Promise(resolve => server.close(resolve));
  }
}

test("Tab capture shows a playable link early and keeps local-only, cancel, account switch, and MP4 fallback safe", { timeout: 150000 }, async () => {
  const browser = await chromium.launch({ channel: process.env.REEL_BROWSER || "chrome", headless: true,
    args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", "--auto-select-tab-capture-source-by-title=Reel tab share fixture",
      "--autoplay-policy=no-user-gesture-required"] });
  try {
    if (process.env.REEL_TAB_BASE_WEB) await scenario(browser, "baseline", { web: process.env.REEL_TAB_BASE_WEB, baseline: true });
    await scenario(browser, "early-tab-share");
    await scenario(browser, "signed-out", { signedIn: false, duration: 900 });
    await scenario(browser, "local-only", { autoUpload: false, duration: 900 });
    await scenario(browser, "discard", { cancel: true });
    await scenario(browser, "logout", { logout: true });
    await scenario(browser, "consent-revoked", { revoke: true });
    await scenario(browser, "clipboard-revoked", { revokeCopy: true, duration: 900 });
    await scenario(browser, "superseded-stop", { supersede: true, duration: 900 });
    await scenario(browser, "mp4-fallback", { rejectHLS: true, duration: 900 });
  } finally { await browser.close(); }
});
