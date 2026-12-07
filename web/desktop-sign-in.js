import { organization } from "./organization.js?v=20261121-public-signup";
import { loadAuth, observeReelAccount } from "./reel/firebase.js?v=20261121-public-signup";

const params = new URLSearchParams(location.hash.slice(1));
history.replaceState(null, "", location.pathname + location.search);
const status = document.getElementById("status");
const proceed = document.getElementById("continue");
const choose = document.getElementById("choose");
const safeValue = /^[A-Za-z0-9_-]{43}$/;
const client = organization?.googleClientID;
const valid = window.top === window && /^[A-Za-z0-9_-]+\.apps\.googleusercontent\.com$/.test(client ?? "")
  && params.get("project") === organization.projectID
  && ["state", "challenge", "nonce"].every(key => params.getAll(key).length === 1 && safeValue.test(params.get(key)));

if (!valid) {
  status.textContent = "Open sign-in from Notetaker on your Mac.";
} else {
  const scheme = client.split(".").reverse().join(".");
  const redirect = scheme + ":/oauthredirect";
  let selected = null;
  let finished = false;
  const started = Date.now();

  function authorize(account) {
    if (finished) return;
    if (Date.now() - started > 5 * 60_000) {
      status.textContent = "This sign-in expired. Start again from Notetaker.";
      proceed.hidden = choose.hidden = true;
      return;
    }
    const subject = account?.providerData.find(entry => entry.providerId === "google.com")?.uid;
    // Firebase-generated UIDs and Google subjects fit this alphabet. Unusual identifiers use the chooser.
    if (account && (!/^[A-Za-z0-9_-]{1,128}$/.test(account.uid) || !/^[A-Za-z0-9_-]{1,255}$/.test(subject ?? ""))) {
      status.textContent = "Continue by choosing your Google account.";
      proceed.hidden = true;
      return;
    }
    const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
    const state = params.get("state");
    url.search = new URLSearchParams({
      client_id: client, redirect_uri: redirect, response_type: "code", scope: "openid email profile",
      state: account ? [state, account.uid, subject].join(".") : state, nonce: params.get("nonce"),
      code_challenge: params.get("challenge"), code_challenge_method: "S256",
      prompt: account ? "none" : "select_account", hd: organization.allowedEmailDomain,
    });
    if (account) url.searchParams.set("login_hint", subject);
    finished = true;
    location.replace(url.href);
  }

  choose.hidden = false;
  choose.onclick = () => authorize(null);
  try {
    const { am, auth } = await loadAuth();
    observeReelAccount(am, auth, user => {
      selected = user;
      const linked = !!user?.providerData.some(entry => entry.providerId === "google.com");
      proceed.hidden = !linked;
      status.textContent = linked ? `Continue as ${user.email} on this Mac.` : "Choose the Google account to use on this Mac.";
    });
    proceed.onclick = () => {
      if (selected && auth.currentUser === selected) authorize(selected);
    };
  } catch {
    status.textContent = "Your workspace session is unavailable. Choose a Google account to continue.";
  }
}
