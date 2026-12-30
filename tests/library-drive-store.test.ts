import assert from "node:assert/strict";
import test from "node:test";

import { createLibraryDriveStore } from "../src/components/library-drive-store.ts";

const LOGIN = { serverUrl: "https://dav.example.com/", username: "reader", password: " p ", plainHttpAccepted: false };
const ACCOUNT = { server_url: LOGIN.serverUrl, username: "reader", plain_http_accepted: false };

/** A backend whose connection attempts end when the test says so. */
function backend() {
  const attempts: { resolve: () => void; reject: (code: string) => void }[] = [];
  const fake = {
    saved: null as typeof ACCOUNT | null,
    statusFails: false,
    calls: [] as string[],
    lastArgs: undefined as Record<string, unknown> | undefined,
    attempts,
  };
  const store = createLibraryDriveStore((command, args) => {
    fake.calls.push(command);
    if (command === "library_drive_status") {
      return fake.statusFails ? Promise.reject(new Error("database is locked")) : Promise.resolve(fake.saved);
    }
    if (command === "library_drive_disconnect") {
      fake.saved = null;
      return Promise.resolve(null);
    }
    fake.lastArgs = args;
    return new Promise((resolve, reject) => {
      attempts.push({
        resolve: () => { fake.saved = ACCOUNT; resolve(null); },
        reject: (code) => reject(new Error(`LIBRARY_DRIVE_${code}`)),
      });
    });
  });
  return { fake, store };
}

test("a connection is shown once it is saved, with the password as typed", async () => {
  const { fake, store } = backend();
  await store.refresh();
  const connecting = store.connect(LOGIN);
  assert.equal(store.get().connecting, true);
  fake.attempts[0].resolve();
  assert.equal(await connecting, true);
  assert.deepEqual(store.get(), { account: ACCOUNT, connecting: false, errorKey: null });
  assert.equal(fake.lastArgs?.password, " p ");
});

test("a failed attempt keeps the form and says why", async () => {
  const { fake, store } = backend();
  await store.refresh();
  const connecting = store.connect(LOGIN);
  fake.attempts[0].reject("AUTH");
  assert.equal(await connecting, false);
  assert.deepEqual(store.get(), { account: null, connecting: false, errorKey: "libraryDrive.error.auth" });
});

test("a cancel frees the form at once, and the late answer changes nothing", async () => {
  const { fake, store } = backend();
  await store.refresh();
  const first = store.connect(LOGIN);
  const cancelled = store.disconnect();
  assert.equal(store.get().connecting, false);
  await cancelled;

  const second = store.connect(LOGIN);
  fake.attempts[0].reject("OFFLINE");
  assert.equal(await first, false);
  assert.deepEqual(store.get(), { account: null, connecting: true, errorKey: null });
  fake.attempts[1].resolve();
  assert.equal(await second, true);
  assert.deepEqual(store.get().account, ACCOUNT);
});

test("an attempt overtaken elsewhere says nothing and reads the account again", async () => {
  const { fake, store } = backend();
  await store.refresh();
  const connecting = store.connect(LOGIN);
  fake.saved = ACCOUNT;
  fake.attempts[0].reject("SUPERSEDED");
  await connecting;
  assert.deepEqual(store.get(), { account: ACCOUNT, connecting: false, errorKey: null });
});

test("an account that cannot be read is not taken for no account", async () => {
  const { fake, store } = backend();
  fake.statusFails = true;
  await store.refresh();
  assert.deepEqual(store.get(), { account: undefined, connecting: false, errorKey: "libraryDrive.error.generic" });
  fake.statusFails = false;
  fake.saved = ACCOUNT;
  await store.refresh();
  assert.deepEqual(store.get(), { account: ACCOUNT, connecting: false, errorKey: null });
});

test("a page opened again still says how the attempt ended, until it is left", async () => {
  const { fake, store } = backend();
  await store.refresh();
  const connecting = store.connect(LOGIN);
  store.forgetError(); // the page is closed while connecting
  fake.attempts[0].reject("AUTH");
  await connecting;
  await store.refresh(); // and opened again
  assert.equal(store.get().errorKey, "libraryDrive.error.auth");
  store.forgetError();
  assert.equal(store.get().errorKey, null);
});

test("a cancel's own reading does not wipe the next attempt's error", async () => {
  const { fake, store } = backend();
  await store.refresh();
  void store.connect(LOGIN);
  const cancelled = store.disconnect();
  const second = store.connect(LOGIN);
  fake.attempts[1].reject("CONFIG");
  await second;
  await cancelled;
  assert.equal(store.get().errorKey, "libraryDrive.error.config");
});
