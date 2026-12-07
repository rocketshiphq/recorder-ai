// Run with firebase emulators:exec --only auth --project demo-reel.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";


const emulator = "http://127.0.0.1:9099";
assert.equal(process.env.FIREBASE_AUTH_EMULATOR_HOST, "127.0.0.1:9099");
const config = JSON.parse(await readFile(new URL("../../organization.example.json", import.meta.url)));
const server = createServer(async (req, res) => {
  const path = new URL(req.url, "http://localhost").pathname;
  if (path === "/organization.json") return res.end(JSON.stringify(config));
  if (path === "/fixture") {
    res.setHeader("Content-Type", "text/html");
    return res.end("<title>Fixture workspace</title>");
  }
  const asset = path === "/desktop-sign-in" ? "desktop-sign-in.html" : path.slice(1);
  try {
    const data = await readFile(new URL("../../web/" + asset, import.meta.url));
    res.setHeader("Content-Type", asset.endsWith(".js") ? "text/javascript" : "text/html");
    res.end(data);
  } catch {
    res.writeHead(404).end();
  }
});
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
const origin = "http://127.0.0.1:" + server.address().port;
const chrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const browser = await chromium.launch(existsSync(chrome) ? { executablePath: chrome } : {});
try {
  const page = await browser.newPage();
  page.on("requestfailed", request => console.error("Failed fixture request", new URL(request.url()).origin, request.failure()?.errorText));
  page.on("console", message => { if (message.type() === "error") console.error(message.text().slice(0, 300)); });
  let grant;
  await page.route("**/*", async route => {
    const url = new URL(route.request().url());
    if ([origin, emulator].includes(url.origin)) return route.continue();
    if (url.origin === "https://accounts.google.com") {
      grant = url.searchParams;
      return route.fulfill({ contentType: "text/html", body: "<title>Fixture OAuth provider</title>" });
    }
    const sdk = url.pathname.match(/^\/firebasejs\/[\d.]+\/(firebase-(?:app|auth)\.js)$/);
    if (url.origin === "https://www.gstatic.com" && sdk) {
      return route.fulfill({ path: fileURLToPath(new URL("node_modules/firebase/" + sdk[1], import.meta.url)),
        contentType: "text/javascript", headers: { "access-control-allow-origin": "*" } });
    }
    return route.abort();
  });

  await page.goto(origin + "/fixture?emulator=1");
  const uid = await page.evaluate(async () => {
    const { loadAuth } = await import("/reel/firebase.js?v=20261121-public-signup");
    const { auth, am } = await loadAuth();
    const id = am.GoogleAuthProvider.credential(JSON.stringify({ sub: "10001", email: "desktop@northwind.example",
      email_verified: true, name: "Desktop fixture" }));
    return (await am.signInWithCredential(auth, id)).user.uid;
  });
  const state = "s".repeat(43), nonce = "n".repeat(43), challenge = "v".repeat(43);
  const target = origin + "/desktop-sign-in?emulator=1#" + new URLSearchParams({ state, nonce, challenge, project: config.projectID });
  await page.goto(target);
  await page.getByText("Continue as desktop@northwind.example on this Mac.").waitFor();
  assert.equal(new URL(page.url()).hash, "");
  await page.getByRole("button", { name: "Continue with this account" }).click();
  await page.waitForURL("https://accounts.google.com/**");
  assert.equal(grant.get("prompt"), "none");
  assert.equal(grant.get("login_hint"), "10001");
  assert.equal(grant.get("state"), [state, uid, "10001"].join("."));
  assert.equal(grant.get("code_challenge"), challenge);
  assert.equal(grant.get("code_challenge_method"), "S256");
  assert.equal(grant.get("nonce"), nonce);
  assert.equal(grant.get("redirect_uri"), config.googleClientID.split(".").reverse().join(".") + ":/oauthredirect");
  assert.deepEqual([...grant.keys()].sort(), ["client_id", "code_challenge", "code_challenge_method", "hd", "login_hint",
    "nonce", "prompt", "redirect_uri", "response_type", "scope", "state"]);

  await page.goto(target);
  await page.getByRole("button", { name: "Choose a Google account" }).click();
  await page.waitForURL("https://accounts.google.com/**");
  assert.equal(grant.get("prompt"), "select_account");
  assert.equal(grant.get("state"), state);
  assert.equal(grant.has("login_hint"), false);

  await page.goto(target.replace(config.projectID, "demo-other-project"));
  await page.getByText("Open sign-in from Notetaker on your Mac.").waitFor();
  assert.equal(await page.getByRole("button").count(), 0);
  console.log("Restored emulator Google account, PKCE handoff, account chooser and project rejection passed");
} finally {
  await browser.close();
  await new Promise(resolve => server.close(resolve));
}
