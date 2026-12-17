import { organizationConfig } from "./reel/organization.js?v=20261121-public-signup";

async function loadOrganization() {
  try {
    const response = await fetch(new URL("./organization.json", import.meta.url), { cache: "no-store", redirect: "error" });
    return response.ok ? organizationConfig(await response.json()) : null;
  } catch { return null; }
}

export const organization = await loadOrganization();
export const publicSignup = organization?.accountAccess === "public";
for (const disclosure of globalThis.document?.querySelectorAll("[data-public-signin]") || []) disclosure.hidden = !publicSignup;
const stateScope = organization ? `${organization.projectID}:${publicSignup ? "public-google" : organization.allowedEmailDomain}` : "local";
// Use a new prefix so unscoped recordings and credentials stay untouched and unassigned.
export const organizationStorageKey = key => `reel-state:${stateScope}:${key}`;

function configuredPage(name) {
  const path = document.querySelector(`meta[name="${name}"]`)?.content || "";
  return /^\/[A-Za-z0-9][A-Za-z0-9/_-]*$/.test(path) ? location.origin + path : null;
}

export function meetingCaptureURL(suffix = "?mode=meeting") {
  const notetakerPage = configuredPage("reel-notetaker-url");
  const capturePage = configuredPage("reel-capture-url");
  if (notetakerPage) {
    const capture = capturePage?.startsWith(notetakerPage + "/") ? capturePage : notetakerPage + "/record";
    return capture + (suffix === "?mode=meeting" ? "" : suffix);
  }
  return (organization?.webBase || location.origin) + "/record" + suffix;
}

export function teamNotetakerURL(search = "", hash = "") {
  const notes = new URL(organization.notesBaseURL);
  if (notes.origin === organization.webBase) {
    return organization.webBase + "/notetaker-meetings" + search + hash;
  }
  // The branded host's legacy /reel library now sends readers to two products.
  if (notes.pathname === "/reel" || notes.pathname === "/reel/") {
    return notes.origin + "/notetaker" + search + hash;
  }
  return notes.href + search + (hash || "#meetings");
}

for (const link of globalThis.document?.querySelectorAll("a[data-meeting-capture]") || []) {
  link.href = meetingCaptureURL(link.dataset.meetingCapture || undefined);
}

if (organization) {
  const library = organization.notesBaseURL;
  for (const link of document.querySelectorAll("a[data-library]")) link.href = library + link.dataset.library;
  for (const link of document.querySelectorAll("a[data-recorder]")) link.href = organization.webBase + "/record" + link.dataset.recorder;
}
