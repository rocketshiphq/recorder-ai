// Firebase settings shared by the viewer (/v/<id>) and the browser recorder (/record).
// The API key is a public client identifier; access is enforced by the Storage and Firestore
// rules. Keep in sync with Sources/ReelCore/ShareLinks.swift (CloudConfig.default).
import { CLOUD } from "./core.js?v=20261110-delivery1";

import { organization, publicSignup } from "../organization.js?v=20261202-notetaker-entry";
import { internalEmail } from "./organization.js?v=20261121-public-signup";

const deployment = { ...CLOUD, ...organization };
export const BUCKET = deployment.bucket;
export const isOrganizationEmail = email => internalEmail(email, deployment.allowedEmailDomain);
export const FB_VERSION = "12.19.0";
export const FB_CDN = "https://www.gstatic.com/firebasejs/" + FB_VERSION + "/";
export const FIREBASE_CONFIG = {
  apiKey: deployment.apiKey,
  authDomain: deployment.authDomain,
  projectId: deployment.projectID,
  storageBucket: BUCKET,
};
export const DOMAIN = "@" + deployment.allowedEmailDomain;
export const googleAccountLabel = publicSignup ? "a verified Google account" : `your ${deployment.allowedEmailDomain} Google account`;

export function googleSignInProvider(am, parameters = { prompt: "select_account" }) {
  const provider = new am.GoogleAuthProvider();
  provider.setCustomParameters(publicSignup ? parameters : { ...parameters, hd: deployment.allowedEmailDomain });
  return provider;
}

/** Only use the verified Google session in public deployments. The backend independently verifies the token. */
export function observeReelAccount(am, auth, receive) {
  let generation = 0;
  return am.onAuthStateChanged(auth, candidate => {
    const expected = ++generation;
    if (!candidate) return receive(null);
    if (!publicSignup) return receive(candidate.emailVerified && isOrganizationEmail(candidate.email) ? candidate : null, candidate);
    // Clear the previous account before awaiting this session's token.
    receive(null);
    if (!candidate.emailVerified || !candidate.email) return receive(null, candidate);
    Promise.resolve().then(() => candidate.getIdTokenResult()).then(result => {
      if (expected === generation) receive(result?.signInProvider === "google.com" ? candidate : null, candidate);
    }, () => {
      if (expected === generation) receive(null, candidate);
    });
  });
}

// Local emulators, only when served from localhost with ?emulator=1 (tests).
export const EMU = typeof location !== "undefined" &&
  (location.hostname === "localhost" || location.hostname === "127.0.0.1") &&
  new URLSearchParams(location.search).get("emulator") === "1";
export const STORAGE_ORIGIN = EMU ? "http://127.0.0.1:9199" : CLOUD.storageOrigin;

/** CloudConfig for core.js request builders (emulators run as project demo-reel). */
export const CLOUD_CONFIG = EMU
  ? { ...deployment, projectID: "demo-reel", storageOrigin: "http://127.0.0.1:9199", firestoreOrigin: "http://127.0.0.1:8080",
      viewerBase: location.origin, viewerPath: "v" }
  : deployment;

/** firebase-app + firebase-auth from gstatic, with the emulator wired up when testing. */
export async function loadAuth() {
  if (!organization) throw new Error("Cloud sign-in is not configured.");
  const [appM, am] = await Promise.all([
    import(FB_CDN + "firebase-app.js"),
    import(FB_CDN + "firebase-auth.js"),
  ]);
  const app = appM.initializeApp(EMU ? { ...FIREBASE_CONFIG, projectId: "demo-reel" } : FIREBASE_CONFIG);
  const auth = am.getAuth(app);
  if (EMU && !auth.emulatorConfig) am.connectAuthEmulator(auth, "http://127.0.0.1:9099", { disableWarnings: true });
  return { app, auth, am };
}

/** Bind identity and token retrieval to the same Firebase user across auth changes. */
export function sessionSnapshot(selectedUser) {
  if (!selectedUser) return null;
  return { uid: selectedUser.uid, email: selectedUser.email, displayName: selectedUser.displayName,
    getIdToken: () => selectedUser.getIdToken() };
}
