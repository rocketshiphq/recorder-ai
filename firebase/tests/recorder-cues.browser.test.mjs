import { test } from "node:test";
import assert from "node:assert/strict";
import { chromium } from "playwright";
import { readFile } from "node:fs/promises";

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
        return stream;
      };
      media.getUserMedia = opts => { if (opts.video) events.push("camera"); return get(opts); };
      const start = OscillatorNode.prototype.start;
      OscillatorNode.prototype.start = function (...args) {
        events.push(Math.round(this.frequency.value));
        return start.apply(this,args);
      };
    });
    const tick = [130, 1047, 261, 330], startChime = [260, 2094];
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
      await page.click("#cancel");
      await page.waitForFunction(() => window.__reel.state().phase === "idle", null, {timeout:10000});
    }
  } finally { await browser.close(); }
});
