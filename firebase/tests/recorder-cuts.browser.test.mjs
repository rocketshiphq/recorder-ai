import { test } from "node:test";
import assert from "node:assert/strict";
import { chromium } from "playwright";
import { readFile } from "node:fs/promises";

test("cut a recorded clip, preview and download without overwriting the source", async () => {
  const browser = await chromium.launch({ channel: "chrome", args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"] });
  try {
    const page = await browser.newPage({ acceptDownloads: true });
    page.on("pageerror", error => console.error(error.message));
    await page.route("**/*", async route => {
      const url = new URL(route.request().url());
      if (url.origin !== "http://localhost") return route.abort();
      if (url.pathname.endsWith("/meeting-transcription-worker.js")) {
        return route.fulfill({ contentType: "text/javascript", body: `
          self.onmessage = ({data}) => {
            if (data.findFillers) self.postMessage({type:"result", chunks:[
              {text:" um,", timestamp:[0.4,0.7]}, {text:" yes", timestamp:[0.7,0.9]}]});
          };` });
      }
      const body = await readFile(new URL("../../web" + url.pathname, import.meta.url)).catch(() => null);
      if (!body) return route.fulfill({status:404});
      const types = {js:"text/javascript",mjs:"text/javascript",html:"text/html",css:"text/css"};
      return route.fulfill({body, contentType:types[url.pathname.split(".").pop()] || "application/octet-stream"});
    });
    await page.goto("http://localhost/record.html");
    await page.waitForFunction(() => window.__reel);
    await page.selectOption("#mode", "camera");
    await page.click("#recording-settings summary");
    await page.selectOption("#countdown", "0");
    await page.selectOption("#audio", "micOnly");
    await page.click("#start");
    await page.waitForFunction(() => window.__reel.state().phase === "recording");
    await page.waitForFunction(() => window.__reel.state().session.elapsed >= 5);
    await page.click("#stop");
    await page.getByRole("button", {name:"Cut…"}).click();
    const v = page.locator("#cut-video");
    await page.waitForFunction(() => document.getElementById("cut-video").readyState >= 2);
    const original = await v.evaluate(el => el.duration);
    await page.fill("#cut-from", "1.21");
    await page.fill("#cut-to", "2.61");
    await page.click("#cut-add");
    await page.click("#cut-speech summary");
    await page.click("#cut-scan");
    const choices = page.locator("#cut-list input");
    await choices.nth(1).waitFor();
    assert.equal(await choices.count(), 2);
    assert.equal(await choices.first().isChecked(), false);
    await choices.first().check();
    await page.click("#cut-preview");
    await page.waitForFunction(() => !document.getElementById("cut-preview").disabled || !document.getElementById("cut-download").hidden);
    assert.ok(await page.locator("#cut-download").isVisible(), await page.textContent("#cut-status"));
    await page.waitForFunction(() => document.getElementById("cut-video").readyState >= 2);
    const shortened = await v.evaluate(el => el.duration);
    assert.ok(Math.abs(original - shortened - 1.7) < 0.15, `original ${original}, edited ${shortened}`);
    await v.evaluate(async el => { el.currentTime = 0.8; await el.play(); });
    await page.waitForFunction(() => document.getElementById("cut-video").currentTime > 1.2);
    const downloading = page.waitForEvent("download");
    await page.click("#cut-download");
    const download = await downloading;
    const bytes = await readFile(await download.path());
    assert.equal(bytes.toString("ascii", 4, 8), "ftyp");
    await page.click("#cut-back");
    await page.waitForFunction(() => document.getElementById("cut-video").readyState >= 2);
    assert.equal(await v.evaluate(el => el.duration), original);
    await page.click("#cut-close");
    await page.waitForFunction(() => !document.getElementById("cut-video").hasAttribute("src"));
    assert.equal(await page.locator("#list .rec-item").count(), 1);
  } finally { await browser.close(); }
});
