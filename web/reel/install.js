// Keep install consent in the browser. No service worker/private-content cache.
const capturePath = document.querySelector('meta[name="reel-capture-url"]')?.content;
const appName = document.querySelector('meta[name="reel-product-name"]')?.content
  || (capturePath?.startsWith("/notetaker/") ? "Notetaker AI" : "Recorder AI");
const manifest = document.getElementById("recorder-manifest");
const tabCapture = manifest && new URLSearchParams(location.search).get("source") === "tab";
if (!tabCapture && manifest && !manifest.hasAttribute("href")) {
  const path = capturePath || location.pathname;
  manifest.href = path === "/recorder/capture" ? "/recorder/manifest.webmanifest"
    : path === "/notetaker/record" ? "/reel/assets/reel.webmanifest" : "/reel.webmanifest";
}
const button = document.getElementById("install-reel") || document.getElementById("install");
const help = document.getElementById("install-help");
const message = document.getElementById("install-status");
let deferredPrompt = null, installed = false;
const standalone = window.matchMedia("(display-mode: standalone)");
function update() {
  const hideInstall = tabCapture || installed || standalone.matches;
  button.hidden = hideInstall || !deferredPrompt;
  help.hidden = hideInstall || Boolean(deferredPrompt);
  help.querySelector("summary").textContent = `Install ${appName}`;
  button.textContent = `Install ${appName}`;
}
window.addEventListener("beforeinstallprompt", (event) => {
  event.preventDefault(); deferredPrompt = event; update();
});
window.addEventListener("appinstalled", () => {
  installed = true; deferredPrompt = null; update();
  message.textContent = `${appName} installed.`;
});
standalone.addEventListener("change", update);
button.addEventListener("click", async () => {
  if (!deferredPrompt) {
    help.open = true;
    help.querySelector("summary").focus();
    return;
  }
  const prompt = deferredPrompt; deferredPrompt = null; button.disabled = true;
  try {
    await prompt.prompt();
    const { outcome } = await prompt.userChoice;
    message.textContent = outcome === "accepted" ? `${appName} installation accepted.` : "Installation cancelled. You can install later.";
  } catch {
    message.textContent = "Use your browser’s Install app option below.";
    help.open = true;
  } finally { button.disabled = false; update(); }
});
update();
