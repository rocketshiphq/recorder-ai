import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { deleteApp, initializeApp } from "firebase/app";
import { connectAuthEmulator, initializeAuth, inMemoryPersistence, signInWithCustomToken } from "firebase/auth";
import { initializeTestEnvironment, assertFails, assertSucceeds } from "@firebase/rules-unit-testing";
import { addDoc, collection, connectFirestoreEmulator, doc, getDoc, getDocs, getFirestore, increment, serverTimestamp, setDoc, Timestamp, updateDoc } from "firebase/firestore";
import { connectStorageEmulator, getBytes, getStorage, ref, updateMetadata, uploadString } from "firebase/storage";
import { renderedRules } from "./organization-rules.mjs";

const projectId = "demo-reel-protected-grant";
const bucket = projectId + ".appspot.com";
const id = "syntheticshare0001";
const key = "a".repeat(32);
const room = `${id}-${key}`;
const mediaPath = `reel/v/${id}/k/${key}/video.mp4`;
const legacyPublicId = "legacypublicshare01";
const allowedLegacyId = "allowedlegacyshare01";
const sha256 = value => createHash("sha256").update(value).digest("hex");
const protectedConfig = {
  protectedShareUnlock: true,
  protectedShareServiceURL: "https://record.northwind.example",
  protectedShareRules: true,
  legacyCreateOwnerHashes: Object.fromEntries([id, legacyPublicId, allowedLegacyId].map(recording => [sha256(recording), sha256("owner")])),
};
let env;

before(async () => {
  env = await initializeTestEnvironment({
    projectId,
    firestore: { rules: renderedRules("firestore.rules", protectedConfig) },
    storage: { rules: renderedRules("storage.rules", protectedConfig) },
  });
});
after(async () => { await env.cleanup(); });

test("staged Firebase rules require an unexpired matching grant on both direct surfaces", async () => {
  const expiry = Date.now() + 60_000;
  await env.withSecurityRulesDisabled(async (admin) => {
    const db = admin.firestore();
    await uploadString(ref(admin.storage("gs://" + bucket), mediaPath), "media", "raw", { customMetadata: { ownerUid: "owner" } });
    await setDoc(doc(db, "protectedShareRooms", id), { room, ownerUid: "owner" });
    await setDoc(doc(db, "protectedShareRooms", id, "viewers", "signed-in"), { room, expiresAt: Timestamp.fromMillis(expiry) });
    for (const id of [room, "publicrecording001"]) {
      await setDoc(doc(db, "videos", id), { ownerUid: "owner", views: 0, createdAt: Timestamp.now() });
      await setDoc(doc(db, "videos", id, "comments", "comment"), { text: "Synthetic comment" });
      await setDoc(doc(db, "videos", id, "reactions", "reaction"), { emoji: "👍" });
    }
  });

  async function check(context, allowed, directMedia = assertFails) {
    await directMedia(getBytes(ref(context.storage("gs://" + bucket), mediaPath)));
    const db = context.firestore();
    await allowed(getDoc(doc(db, "videos", room)));
    await allowed(getDocs(collection(db, "videos", room, "comments")));
    await allowed(getDocs(collection(db, "videos", room, "reactions")));
    await allowed(updateDoc(doc(db, "videos", room), { views: increment(1) }));
  }

  const anonymous = env.unauthenticatedContext();
  await check(anonymous, assertFails);
  await assertSucceeds(getDoc(doc(anonymous.firestore(), "videos", "publicrecording001")));
  await check(env.authenticatedContext("viewer", { reelShareRoom: room, reelShareExpiresMillis: expiry }), assertSucceeds);
  const viewer = initializeApp({ projectId, apiKey: "fixture-api-key", storageBucket: bucket }, "scoped-viewer");
  try {
    const auth = initializeAuth(viewer, { persistence: inMemoryPersistence });
    connectAuthEmulator(auth, "http://" + process.env.FIREBASE_AUTH_EMULATOR_HOST, { disableWarnings: true });
    const firestore = getFirestore(viewer);
    const firestoreAddress = new URL("http://" + process.env.FIRESTORE_EMULATOR_HOST);
    connectFirestoreEmulator(firestore, firestoreAddress.hostname, Number(firestoreAddress.port));
    const storage = getStorage(viewer);
    const storageAddress = new URL("http://" + process.env.FIREBASE_STORAGE_EMULATOR_HOST);
    connectStorageEmulator(storage, storageAddress.hostname, Number(storageAddress.port));

    const signer = "fixture-share-signer@" + projectId + ".iam.gserviceaccount.com";
    const now = Math.floor(Date.now() / 1000);
    const base64 = data => Buffer.from(JSON.stringify(data)).toString("base64url");
    const payload = {
      iss: signer, sub: signer, aud: "https://identitytoolkit.googleapis.com/google.identity.identitytoolkit.v1.IdentityToolkit",
      iat: now, exp: now + 60, uid: "fixture-recording-viewer",
      claims: { reelShareRoom: room, reelShareExpiresMillis: expiry },
    };
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const message = base64({ alg: "RS256", typ: "JWT" }) + "." + base64(payload);
    const signature = sign("RSA-SHA256", Buffer.from(message), privateKey).toString("base64url");
    await signInWithCustomToken(auth, message + "." + signature);
    await check({ firestore: () => firestore, storage: () => storage }, assertSucceeds);
  } finally { await deleteApp(viewer); }
  await check(env.authenticatedContext("viewer", { reelShareRoom: room, reelShareExpiresMillis: expiry - 120_000 }), assertFails);
  await check(env.authenticatedContext("viewer", { reelShareRoom: `${id}-${"b".repeat(32)}`, reelShareExpiresMillis: expiry }), assertFails);
  const owner = env.authenticatedContext("owner", { email: "owner@northwind.example", email_verified: true });
  await check(owner, assertSucceeds, assertSucceeds);
  const signedIn = env.authenticatedContext("signed-in", { email: "viewer@northwind.example", email_verified: true });
  await check(signedIn, assertSucceeds);
  const message = { text: "Synthetic verified-account comment", uid: "signed-in", name: "Synthetic reader",
    t: null, photoURL: null, createdAt: serverTimestamp() };
  await assertSucceeds(addDoc(collection(signedIn.firestore(), "videos", room, "comments"), message));
  const syntheticViewer = env.authenticatedContext("viewer", { reelShareRoom: room, reelShareExpiresMillis: expiry });
  await assertFails(addDoc(collection(syntheticViewer.firestore(), "videos", room, "comments"), message));
  await assertFails(setDoc(doc(signedIn.firestore(), "protectedShareRooms", id), { room }));
  await assertFails(setDoc(doc(signedIn.firestore(), "protectedShareRooms", id, "viewers", "signed-in"), { room }));
  const newRoom = `${id}-${"b".repeat(32)}`;
  await setDoc(doc(owner.firestore(), "videos", newRoom), { ownerUid: "owner", views: 0, createdAt: Timestamp.now() });
  await assertSucceeds(setDoc(doc(owner.firestore(), "protectedShareRooms", id), { room: newRoom, ownerUid: "owner" }));
  await check(env.authenticatedContext("viewer", { reelShareRoom: room, reelShareExpiresMillis: expiry }), assertFails);
  await check(signedIn, assertFails);
  await assertFails(addDoc(collection(signedIn.firestore(), "videos", room, "comments"), message));
  await check(owner, assertSucceeds, assertSucceeds);
});

test("the activated storage publisher resolves a sparse file only through the verified owner probe", async t => {
  const { GoogleAuthProvider, signInWithCredential } = await import("firebase/auth");
  const { StorageClient } = await import("../../web/reel/cloud.js");
  const { CLOUD, File } = await import("../../web/reel/core.js");
  const publisher = initializeApp({ projectId, apiKey: "fixture-api-key", storageBucket: bucket }, "sparse-publisher");
  try {
    const auth = initializeAuth(publisher, { persistence: inMemoryPersistence });
    connectAuthEmulator(auth, "http://" + process.env.FIREBASE_AUTH_EMULATOR_HOST, { disableWarnings: true });
    const credential = GoogleAuthProvider.credential(JSON.stringify({
      sub: "sparse-real-owner", email: "publisher@northwind.example", email_verified: true, name: "Sparse fixture",
    }));
    const { user } = await signInWithCredential(auth, credential);
    const token = await user.getIdToken();
    const recording = "sparserecording001";
    await env.withSecurityRulesDisabled(async context => {
      await uploadString(ref(context.storage("gs://" + bucket), `reel/v/${recording}/k/${key}/video.mp4`),
        "media", "raw", { customMetadata: { ownerUid: user.uid } });
    });
    const actualFetch = globalThis.fetch;
    const ownerProbe = "https://gateway.example.test/protected-share/owner-object";
    const ownerAccess = "https://gateway.example.test/protected-share/owner-access";
    const requests = [];
    let whitelist = true;
    t.mock.method(globalThis, "fetch", async (url, options) => {
      if (url === ownerAccess) {
        const payload = JSON.parse(options.body);
        requests.push(payload);
        assert.equal(options.headers.Authorization, "Bearer " + token);
        return new Response(null, { status: 204 });
      }
      if (url === ownerProbe) {
        const payload = JSON.parse(options.body);
        requests.push(payload);
        if (!whitelist) return new Response("{}", { status: 403 });
        assert.equal(options.headers.Authorization, "Bearer " + token);
        return new Response(JSON.stringify({ exists: payload.file === File.video }));
      }
      const result = await actualFetch(url, options);
      requests.push({ operation: options.method, status: result.status });
      return result;
    });

    const client = new StorageClient({ uid: user.uid, getIdToken: () => user.getIdToken() }, {
      ...CLOUD, projectID: projectId, bucket, protectedShareUnlock: true, meetingServiceURL: "https://gateway.example.test",
      storageOrigin: "http://" + process.env.FIREBASE_STORAGE_EMULATOR_HOST,
    }, "1".repeat(32));
    assert.equal(await client.exists(recording, File.video, key), true);
    assert.deepEqual(requests.splice(0), [{ operation: "GET", status: 200 }]);
    assert.equal(await client.exists(recording, File.thumbnail, key), false);
    assert.deepEqual(requests.splice(0), [{ operation: "GET", status: 403 },
      { id: recording, key, file: File.thumbnail, nonce: "1".repeat(32) }]);
    await client.setExpiry(new Date(0), recording, File.thumbnail, key);
    assert.deepEqual(requests.splice(0), [{ id: recording, key, file: File.thumbnail, nonce: "1".repeat(32), expiresAt: "0" }]);
    whitelist = false;
    await assert.rejects(client.exists(recording, File.thumbnail, key), /HTTP 403/);
  } finally { await deleteApp(publisher); }
});


test("activated metadata writes require a fresh publisher protocol marker and keep existing public shares readable", async () => {
  const publicId = legacyPublicId;
  const publicMetadata = `reel/v/${publicId}/meta.json`;
  const newKeyed = `reel/v/${publicId}/k/${key}/meta.json`;
  const owner = env.authenticatedContext("owner", { email: "owner@northwind.example", email_verified: true });
  const ownerStorage = owner.storage("gs://" + bucket);
  const anonymousStorage = env.unauthenticatedContext().storage("gs://" + bucket);
  const firstProtocol = "1:" + "a".repeat(32);
  const nextProtocol = "1:" + "b".repeat(32);
  await env.withSecurityRulesDisabled(async context => {
    await uploadString(ref(context.storage("gs://" + bucket), publicMetadata), "public", "raw", { customMetadata: { ownerUid: "owner" } });
  });
  const publicRef = ref(ownerStorage, publicMetadata);
  const keyedRef = ref(ownerStorage, newKeyed);
  await assertSucceeds(getBytes(ref(anonymousStorage, publicMetadata)));
  await assertFails(uploadString(publicRef, "old stalled locked stub", "raw", { customMetadata: { ownerUid: "owner" } }));
  await assertFails(uploadString(keyedRef, "old keyed meta", "raw", { customMetadata: { ownerUid: "owner" } }));
  await assertSucceeds(uploadString(publicRef, "updated public", "raw", { customMetadata: { ownerUid: "owner", reelShareProtocol: firstProtocol } }));
  await assertFails(updateMetadata(publicRef, { customMetadata: { ownerUid: "owner", expiresAt: "0" } }));
  await assertFails(updateMetadata(publicRef, { customMetadata: { ownerUid: "owner", expiresAt: "0", reelShareProtocol: firstProtocol } }));
  await assertSucceeds(uploadString(publicRef, "updated again", "raw", { customMetadata: { ownerUid: "owner", reelShareProtocol: nextProtocol } }));
  await assertSucceeds(uploadString(keyedRef, "protected", "raw", { customMetadata: { ownerUid: "owner", reelShareProtocol: firstProtocol } }));
  await assertSucceeds(getBytes(ref(anonymousStorage, publicMetadata)));
  await assertFails(getBytes(ref(anonymousStorage, newKeyed)));
});

test("activated legacy creates require the mapped owner and r2 creates require the bound nonce", async () => {
  const member = uid => env.authenticatedContext(uid, { email: `${uid}@northwind.example`, email_verified: true });
  const nonce = "9".repeat(32);
  const r2Id = "r2" + sha256(`reel-owner-v2:owner:${nonce}`).slice(0, 38);
  const protocol = "1:" + "c".repeat(32);

  async function check(verify, uid, recording, recordingNonce) {
    const user = member(uid);
    const binding = recordingNonce === undefined ? {} : { recordingNonce };
    for (const suffix of ["", `-${key}`]) {
      await verify(setDoc(doc(user.firestore(), "videos", recording + suffix), {
        ownerUid: uid, views: 0, createdAt: Timestamp.now(), ...binding,
      }));
      const path = `reel/v/${recording}/${suffix ? `k/${key}/` : ""}meta.json`;
      await verify(uploadString(ref(user.storage("gs://" + bucket), path), "synthetic", "raw", {
        customMetadata: { ownerUid: uid, reelShareProtocol: protocol, ...binding },
      }));
    }
  }

  await check(assertFails, "foreign", allowedLegacyId);
  await check(assertFails, "owner", "unmappedlegacyshare01");
  await check(assertSucceeds, "owner", allowedLegacyId);
  await check(assertFails, "foreign", r2Id, nonce);
  await check(assertFails, "owner", r2Id, "8".repeat(32));
  await check(assertSucceeds, "owner", r2Id, nonce);
});

test("the legacy create map does not change existing owner updates or public reads", async () => {
  const recording = "grandfatheredshare01";
  const path = `reel/v/${recording}/meta.json`;
  await env.withSecurityRulesDisabled(async context => {
    await setDoc(doc(context.firestore(), "videos", recording), { ownerUid: "owner", views: 0, createdAt: Timestamp.now() });
    await uploadString(ref(context.storage("gs://" + bucket), path), "original", "raw", { customMetadata: { ownerUid: "owner" } });
  });
  const owner = env.authenticatedContext("owner", { email: "owner@northwind.example", email_verified: true });
  const foreign = env.authenticatedContext("foreign", { email: "foreign@northwind.example", email_verified: true });
  const viewer = env.unauthenticatedContext();
  const update = { titleOverride: "Edited legacy title" };
  const metadata = { customMetadata: { ownerUid: "owner", reelShareProtocol: "1:" + "d".repeat(32) } };
  await assertFails(updateDoc(doc(foreign.firestore(), "videos", recording), update));
  await assertFails(uploadString(ref(foreign.storage("gs://" + bucket), path), "foreign", "raw", metadata));
  await assertSucceeds(updateDoc(doc(owner.firestore(), "videos", recording), update));
  await assertSucceeds(uploadString(ref(owner.storage("gs://" + bucket), path), "updated", "raw", metadata));
  assert.equal((await getDoc(doc(viewer.firestore(), "videos", recording))).data().titleOverride, update.titleOverride);
  assert.equal(Buffer.from(await getBytes(ref(viewer.storage("gs://" + bucket), path))).toString(), "updated");
});

test("the opt-in publisher can stage room pointers before hardening existing reads and writes", async () => {
  const stageProject = "demo-reel-protected-stage";
  const stagedConfig = { ...protectedConfig, protectedShareRules: false };
  const staged = await initializeTestEnvironment({
    projectId: stageProject,
    firestore: { rules: renderedRules("firestore.rules", stagedConfig) },
    storage: { rules: renderedRules("storage.rules", stagedConfig) },
  });
  try {
    const member = uid => staged.authenticatedContext(uid, { email: `${uid}@northwind.example`, email_verified: true });
    const owner = member("owner");
    const foreign = member("foreign");
    const viewer = staged.unauthenticatedContext();
    const roomData = { ownerUid: "owner", views: 0, createdAt: Timestamp.now() };
    const ownerDb = owner.firestore();
    const foreignDb = foreign.firestore();
    const ownerPointer = doc(ownerDb, "protectedShareRooms", id);
    const foreignPointer = doc(foreignDb, "protectedShareRooms", id);
    const ownerStorage = owner.storage(`gs://${stageProject}.appspot.com`);
    const foreignStorage = foreign.storage(`gs://${stageProject}.appspot.com`);
    const viewerStorage = viewer.storage(`gs://${stageProject}.appspot.com`);

    await assertFails(setDoc(doc(foreignDb, "videos", room), { ...roomData, ownerUid: "foreign" }));
    await assertFails(uploadString(ref(foreignStorage, mediaPath), "foreign", "raw", { customMetadata: { ownerUid: "foreign" } }));
    await assertSucceeds(setDoc(doc(ownerDb, "videos", room), roomData));
    await assertSucceeds(uploadString(ref(ownerStorage, mediaPath), "existing media", "raw", { customMetadata: { ownerUid: "owner" } }));
    await assertFails(setDoc(foreignPointer, { room, ownerUid: "foreign" }));
    await assertSucceeds(setDoc(ownerPointer, { room, ownerUid: "owner" }));
    await assertSucceeds(getDoc(doc(viewer.firestore(), "videos", room)));
    assert.equal(Buffer.from(await getBytes(ref(viewerStorage, mediaPath))).toString(), "existing media");

    const nextRoom = `${id}-${"e".repeat(32)}`;
    await assertSucceeds(setDoc(doc(ownerDb, "videos", nextRoom), roomData));
    await assertFails(updateDoc(foreignPointer, { room: nextRoom, ownerUid: "foreign" }));
    await assertSucceeds(updateDoc(ownerPointer, { room: nextRoom }));
    assert.equal((await getDoc(ownerPointer)).data().room, nextRoom);
  } finally { await staged.cleanup(); }
});

test("older organization clients can only write ordinary unmarked public files during rollout", async () => {
  const compatibility = await initializeTestEnvironment({
    projectId: "demo-reel-compatible-uploads",
    storage: { rules: renderedRules("storage.rules", { ...protectedConfig, allowOlderPublicUploads: true }) },
  });
  try {
    const member = uid => compatibility.authenticatedContext(uid, { email: uid + "@northwind.example", email_verified: true }).storage("gs://demo-reel-compatible-uploads.appspot.com");
    const owner = member("owner");
    const nonce = "2".repeat(32);
    const share = "r2" + sha256("reel-owner-v2:owner:" + nonce).slice(0, 38);
    const path = "reel/v/" + share + "/";
    const write = (file, extra = {}, actor = owner) => uploadString(ref(actor, path + file), "fixture", "raw",
      { customMetadata: { ownerUid: "owner", recordingNonce: nonce, ...extra } });
    await assertSucceeds(write("video.mp4"));
    await assertSucceeds(write("meta.json"));
    await assertSucceeds(write("meta.json"));
    await assertFails(write("meta.json", {}, member("other")));
    await assertFails(write("meta.json", {expiresAt: "12345"}));
    await assertFails(write("k/" + key + "/video.mp4"));
    const marker = {reelShareProtocol: "1:" + "3".repeat(32)};
    await assertSucceeds(write("k/" + key + "/video.mp4", marker));
    await assertSucceeds(write("meta.json", marker));
    await assertFails(write("meta.json"));
    await assertFails(write("meta.json", marker));
  } finally { await compatibility.cleanup(); }
});
