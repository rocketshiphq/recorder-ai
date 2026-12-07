import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname } from "node:path";
import { chromium } from "playwright";

const web = new URL("../../web/", import.meta.url);
const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".mjs": "text/javascript" };

test("interrupted browser recordings remain visible and recovery preserves saved video", async () => {
  const server = createServer(async (req, res) => {
    const path = new URL(req.url, "http://localhost").pathname;
    if (path === "/") { res.writeHead(200, { "Content-Type": "text/html" }).end("<!doctype html>"); return; }
    try {
      const file = await readFile(new URL(path.slice(1), web));
      res.writeHead(200, { "Content-Type": types[extname(path)] || "application/octet-stream" });
      res.end(file);
    } catch { res.writeHead(404).end(); }
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  let browser;
  try {
    browser = await chromium.launch({ channel: process.env.REEL_BROWSER, headless: true });
    const context = await browser.newContext();
    await context.route(/^https?:\/\//, route =>
      new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    const page = await context.newPage();
    await page.goto(origin + "/");
    const { empty, finished, locked } = await page.evaluate(async () => {
      const C = await import("/reel/core.js");
      const store = await import("/reel/store.js");
      const make = async (title, state = "recording", duration = 0) => {
        const recording = C.newRecording({ title, createdAt: new Date(), upload: "localOnly" });
        Object.assign(recording, { captureState: state, durationSeconds: duration });
        await store.saveRecording(recording);
        return recording;
      };
      const empty = await make("Thumbnail only");
      empty.hasThumbnail = true;
      await store.saveRecording(empty);
      const canvas = document.createElement("canvas");
      await store.putFile(empty.id, C.File.thumbnail, await new Promise(resolve => canvas.toBlob(resolve, "image/jpeg")));

      const finished = await make("Saved before interruption", "finalizing", 7);
      const video = new Blob(["existing video payload"], { type: "video/mp4" });
      await store.putFile(finished.id, C.File.video, video);
      const log = { ...C.newSegmentLog(), hasInit: true, segments: [{ index: 1, duration: 4, bytes: 16 }] };
      await store.updateRow(finished.id, { log, codecs: {} });

      const locked = await make("Recording in another tab");
      await new Promise(ready => navigator.locks.request("reel-recording-" + locked.id, () => {
        ready();
        return new Promise(resolve => { window.releaseFixture = resolve; });
      }));
      return { empty: empty.id, finished: finished.id, locked: locked.id };
    });

    const reopened = await context.newPage();
    await reopened.goto(origin + "/record.html");
    const emptyRow = reopened.locator(`[data-id="${empty}"]`);
    await emptyRow.getByText("No recoverable video was saved").waitFor({ timeout: 5000 });
    assert.equal(await emptyRow.getByRole("button", { name: "Download", exact: true }).count(), 0);
    assert.doesNotMatch(await emptyRow.locator(".rec-meta").textContent(), /0:00/);

    const finishedRow = reopened.locator(`[data-id="${finished}"]`);
    await finishedRow.getByRole("button", { name: "Download", exact: true }).waitFor({ timeout: 5000 });
    const stored = await reopened.evaluate(async ({ empty, finished, locked }) => {
      const { C, library, store } = window.__reel;
      return {
        thumbnail: !!await store.getFile(empty, C.File.thumbnail),
        video: await (await store.getFile(finished, C.File.video)).text(),
        state: library.get(finished).captureState,
        duration: library.get(finished).durationSeconds,
        locked: library.get(locked)?.captureState,
      };
    }, { empty, finished, locked });
    assert.deepEqual(stored, { thumbnail: true, video: "existing video payload", state: "recovered", duration: 7, locked: "recording" });

    const lockedRow = reopened.locator(`[data-id="${locked}"]`);
    await lockedRow.locator(".rec-meta").getByText("Recording may still be open in another tab").waitFor();
    assert.equal(await lockedRow.getByRole("button", { name: "Delete", exact: true }).count(), 0);
    await page.evaluate(() => window.releaseFixture());
    await lockedRow.getByRole("button", { name: "Check for recoverable video" }).click();
    await lockedRow.getByText("No recoverable video was saved").waitFor({ timeout: 5000 });
  } finally {
    await browser?.close();
    await new Promise(resolve => server.close(resolve));
  }
});
