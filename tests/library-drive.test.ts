import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { isPlainHttp, libraryDriveErrorKey, libraryDriveOffered } from "../src/components/library-drive.ts";

const en = JSON.parse(readFileSync(new URL("../src/i18n/en.json", import.meta.url), "utf8")) as Record<string, string>;

test("the drive is not offered until it is ready", () => {
  assert.equal(libraryDriveOffered(), false);
});

test("a wrong password and a missing permission are told apart", () => {
  const auth = libraryDriveErrorKey("LIBRARY_DRIVE_AUTH");
  const forbidden = libraryDriveErrorKey("LIBRARY_DRIVE_FORBIDDEN");
  assert.equal(auth, "libraryDrive.error.auth");
  assert.equal(forbidden, "libraryDrive.error.forbidden");
});

test("every code the connection can answer with has a sentence of its own", () => {
  const codes = ["AUTH", "FORBIDDEN", "NOT_FOUND", "OFFLINE", "INTERRUPTED", "THROTTLED", "SERVER_ERROR", "PROTOCOL", "CONFIG", "PLAIN_HTTP"];
  const keys = codes.map((code) => libraryDriveErrorKey(`Error: LIBRARY_DRIVE_${code}`));
  assert.equal(new Set(keys).size, codes.length);
  for (const key of keys) assert.ok(key && en[key], String(key));
});

test("an overtaken attempt says nothing; anything unknown gets the general sentence", () => {
  assert.equal(libraryDriveErrorKey("LIBRARY_DRIVE_SUPERSEDED"), null);
  assert.equal(libraryDriveErrorKey("database is locked"), "libraryDrive.error.generic");
});

test("only http:// asks for the warning", () => {
  assert.equal(isPlainHttp("HTTP://192.168.1.20:5244/dav"), true);
  assert.equal(isPlainHttp("https://dav.example.com/"), false);
  assert.equal(isPlainHttp("192.168.1.20:5244/dav"), false);
});
