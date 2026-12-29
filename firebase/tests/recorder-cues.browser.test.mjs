import { test } from "node:test";
import assert from "node:assert/strict";
import { chromium } from "playwright";
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";

test("sharing precedes camera and audible cues follow the countdown and real start", async () => {
  const browser = await chromium.launch({ channel: "chrome", args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"] });
  try {
    const page = await browser.newPage();
    await page.route("**/*", async route => {
      const url = new URL(route.request().url());
      if (url.origin !== "http://localhost") return route.abort();
      const body = await readFile(new URL("../../web" + url.pathname, import.meta.url)).catch(() => null);
      if (!body) return route.fulfill({status:404});
      const types = {js:"text/javascript",mjs:"text/javascript",html:"text/html",css:"text/css"};
      return route.fulfill({body, contentType:types[url.pathname.split(".").pop()] || "application/octet-stream"});
    });
    await page.addInitScript(() => {
      window.events = [];
      const media = navigator.mediaDevices;
      const get = media.getUserMedia.bind(media);
      media.getDisplayMedia = async () => {
        const stream = await get({video:true});
        events.push("shared");
        window.sharedTrack = stream.getVideoTracks()[0];
        if (window.endSharedTrack) window.sharedTrack.stop();
        return stream;
      };
      media.getUserMedia = opts => {
        if (opts.video?.mandatory?.chromeMediaSource === "tab") {
          events.push("tab");
          return get({video:true});
        }
        if (opts.video) events.push("camera"); return get(opts); };
      const start = OscillatorNode.prototype.start;
      OscillatorNode.prototype.start = function (...args) {
        events.push(Math.round(this.frequency.value));
        return start.apply(this,args);
      };
    });
    const tick = [130, 1047, 261, 330], startChime = [260, 2094];
    await page.goto("http://localhost/record.html?source=screen&entry=extension&camera=on&mic=on&sound=off");
    await page.waitForFunction(() => window.__reel);
    assert.equal(await page.inputValue("#mode"), "screen");
    assert.equal(await page.inputValue("#audio"), "micOnly");
    assert.ok(await page.isChecked("#camera-on"));

    await page.goto("http://localhost/record.html?source=tab&entry=extension");
    await page.waitForFunction(() => document.documentElement.dataset.reelExtensionReady === "1");
    await page.evaluate(() => {
      const detail = { camera:true, mic:false, tabAudio:false };
      document.addEventListener("reel-extension-confirm", () => {
        document.dispatchEvent(new CustomEvent("reel-extension-start", {cancelable:true, detail:{...detail, streamId:"fixture"}}));
      });
      document.dispatchEvent(new CustomEvent("reel-extension-setup", {cancelable:true, detail}));
    });
    assert.ok(await page.isChecked("#camera-on"));
    assert.deepEqual(await page.evaluate(() => window.events), []);
    await page.click("#start");
    await page.waitForFunction(() => window.__reel.state().phase === "recording", null, {timeout:12000});
    assert.deepEqual(await page.evaluate(() => window.events), ["tab","camera",...tick,...tick,...tick,...startChime]);
    assert.ok(await page.evaluate(() => !!window.__reel.state().bubble?.win.document.querySelector("video")?.srcObject));
    assert.equal(await page.evaluate(() => window.__reel.state().bubble.win.document.querySelector(".live-badge").textContent), "Recording");
    await page.evaluate(() => window.__reel.state().bubble.win.document.querySelector('button[title="Cancel (discard)"]').click());
    await page.waitForFunction(() => window.__reel.state().phase === "idle");

    for (const [mode, seconds, expected] of [["screen","3",["shared","camera",...tick,...tick,...tick,...startChime]],["camera","0",["camera"]]]) {
      await page.goto("http://localhost/record.html");
      await page.waitForFunction(() => window.__reel);
      await page.selectOption("#mode", mode);
      await page.click("#recording-settings summary");
      await page.selectOption("#countdown", seconds);
      if (mode === "screen") await page.check("#camera-on");
      await page.click("#start");
      await page.waitForFunction(() => window.__reel.state().phase === "recording", null, { timeout: 12000 });
      assert.deepEqual(await page.evaluate(() => window.events), expected);
      if (mode === "camera") {
        // Exercise a multi-segment local recording: the trim must still remux,
        // play and download correctly when both boundaries are well past the
        // first fragment.
        await page.waitForTimeout(19200);
        await page.click("#stop");
        await page.getByRole("button", {name:"Play locally"}).click();
        await page.waitForFunction(() => document.querySelector("#play-video").readyState >= 2);
        assert.equal(await page.locator("#play-dialog").evaluate(dialog => dialog.open), true);
        await page.locator("#play-dialog").getByRole("button", {name:"Close"}).click();
        await page.waitForFunction(() => !document.querySelector("#play-video").hasAttribute("src"));
        const clip = page.locator("#list .rec-item");
        const id = await clip.getAttribute("data-id");
        const trim = () => page.evaluate(id => window.__reel.library.get(id).trim, id);
        const dialog = page.locator("#trim-dialog");
        const save = dialog.getByRole("button", {name:"Save", exact:true});
        const openTrim = async () => { await clip.getByRole("button", {name:"Trim…"}).click(); await dialog.waitFor({state:"visible"}); };
        await openTrim();
        const originalDuration = await page.locator("#trim-end").inputValue();
        assert.ok(Number(originalDuration) >= 18.9, `synthetic recording duration ${originalDuration}`);
        assert.equal(await dialog.locator("form").evaluate(form => form.checkValidity()), true, "full fractional duration is a valid field");
        await page.fill("#trim-start", "7.123");
        await save.click();
        await page.waitForFunction(id => window.__reel.library.get(id).trim?.start === 7.123, id);
        await openTrim();
        await page.fill("#trim-end", "17.237");
        await save.click();
        await page.waitForFunction(id => window.__reel.library.get(id).trim?.end === 17.237, id);
        assert.deepEqual(await trim(), {start:7.123, end:17.237});
        await openTrim();
        await page.fill("#trim-start", "16.8");
        await save.click();
        assert.equal(await dialog.isVisible(), true);
        assert.match(await page.locator("#trim-error").textContent(), /half a second/);
        assert.deepEqual(await trim(), {start:7.123, end:17.237});
        await page.fill("#trim-start", "8.2");
        await page.keyboard.press("Escape");
        await dialog.waitFor({state:"hidden"});
        assert.deepEqual(await trim(), {start:7.123, end:17.237}, "Escape preserves the previous trim");
        await clip.getByRole("button", {name:"Play locally"}).click();
        await page.waitForFunction(() => document.querySelector("#play-video").readyState >= 2);
        const previewDuration = await page.locator("#play-video").evaluate(video => video.duration);
        assert.ok(previewDuration > 9 && previewDuration < Number(originalDuration) - 1.5,
          `trimmed preview ${previewDuration} vs original ${originalDuration}`);
        await page.locator("#play-dialog").getByRole("button", {name:"Close"}).click();
        const downloadPromise = page.waitForEvent("download");
        await clip.getByRole("button", {name:"Download"}).click();
        const downloadFile = await downloadPromise;
        const downloadedHash = createHash("sha256").update(await readFile(await downloadFile.path())).digest("hex");
        const expectedHash = await page.evaluate(async id => {
          const {publisher, library} = window.__reel;
          const blob = await publisher.trimmedCopy(library.get(id));
          const hash = await crypto.subtle.digest("SHA-256", await blob.arrayBuffer());
          return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, "0")).join("");
        }, id);
        assert.equal(downloadedHash, expectedHash, "Download uses the trimmed copy");
        await openTrim();
        await dialog.getByRole("button", {name:"Remove trim"}).click();
        await page.waitForFunction(id => window.__reel.library.get(id).trim === null, id);
      } else {
        await page.click("#cancel");
      }
      await page.waitForFunction(() => window.__reel.state().phase === "idle", null, {timeout:10000});
    }
    await page.goto("http://localhost/record.html");
    await page.waitForFunction(() => window.__reel);
    await page.selectOption("#mode", "screen");
    await page.evaluate(() => { window.endSharedTrack = true; });
    await page.click("#start");
    await page.waitForFunction(() => window.__reel.state().phase === "idle" && document.querySelector("#toast").textContent.includes("Sharing stopped"));
    assert.equal(await page.locator("#start").isEnabled(), true);
    await page.evaluate(() => { window.endSharedTrack = false; });
    await page.click("#recording-settings summary");
    await page.selectOption("#countdown", "3");
    await page.click("#start");
    await page.waitForFunction(() => window.__reel.state().phase === "countdown");
    await page.evaluate(() => window.sharedTrack.stop());
    await page.waitForFunction(() => window.__reel.state().phase === "idle" && document.querySelector("#toast").textContent.includes("sharing stopped"));
    await page.click("#start");
    await page.waitForFunction(() => window.__reel.state().phase === "recording");
    await page.click("#cancel");
    await page.waitForFunction(() => window.__reel.state().phase === "idle");
  } finally { await browser.close(); }
});
