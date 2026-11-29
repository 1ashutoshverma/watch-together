const test = require("node:test");
const assert = require("node:assert");
const { createCookieChoice, resolveSpec } = require("../src/ytcookies");

const NO_CHROME = "/nonexistent-chrome-root";

const fakeRun = (works) => (cmd, args, opts, cb) => {
  const spec = args[args.indexOf("--cookies-from-browser") + 1];
  works.includes(spec) ? cb(null, "jNQXAC9IVRw\n") : cb(new Error("bot"), "");
};

test("auto mode tries profiles in order and keeps the first that works", async () => {
  const tried = [];
  const run = (cmd, args, opts, cb) => {
    tried.push(args[args.indexOf("--cookies-from-browser") + 1]);
    fakeRun(["chrome:Profile 3"])(cmd, args, opts, cb);
  };
  const c = createCookieChoice("chrome", { profiles: () => ["Default", "Profile 3", "Profile 8"], run, chromeRoot: NO_CHROME, info: {} });
  assert.deepEqual(c.args(), [], "nothing until checked");
  await c.ready;
  assert.deepEqual(tried, ["chrome:Default", "chrome:Profile 3"]);
  assert.deepEqual(c.args(), ["--cookies-from-browser", "chrome:Profile 3"]);
});

test("explicit profile is used as-is without probing; empty means no cookies", async () => {
  let probed = false;
  const run = () => (probed = true);
  const c = createCookieChoice("chrome:Default", { run, chromeRoot: NO_CHROME, info: {} });
  await c.ready;
  assert.deepEqual(c.args(), ["--cookies-from-browser", "chrome:Default"]);
  assert.equal(probed, false);
  assert.deepEqual(createCookieChoice("", { chromeRoot: NO_CHROME, info: {} }).args(), []);
});

test("auto mode with no working profile leaves cookies off", async () => {
  const c = createCookieChoice("chrome", { profiles: () => ["Default"], run: fakeRun([]), chromeRoot: NO_CHROME, info: {} });
  assert.equal(await c.ready, "");
  assert.deepEqual(c.args(), []);
});

test("profile display names map to Chrome profile folders", () => {
  const info = { Default: { name: "92" }, "Profile 8": { name: "1a" } };
  assert.equal(resolveSpec("chrome:92", info), "chrome:Default");
  assert.equal(resolveSpec("chrome:1A", info), "chrome:Profile 8");
  assert.equal(resolveSpec("chrome:Default", info), "chrome:Default");
  assert.equal(resolveSpec("firefox", info), "firefox");
  assert.deepEqual(createCookieChoice("chrome:92", { info, chromeRoot: NO_CHROME }).args(), ["--cookies-from-browser", "chrome:Default"]);
});

test("chrome profiles use a private copy of the profile's real Cookies file (not add-on cookie jars)", async () => {
  const fs = require("fs");
  const os = require("os");
  const path = require("path");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wt-chrome-"));
  const copyRoot = fs.mkdtempSync(path.join(os.tmpdir(), "wt-copies-"));
  fs.mkdirSync(path.join(root, "Default", "Storage", "ext", "glic", "x"), { recursive: true });
  fs.writeFileSync(path.join(root, "Default", "Cookies"), "REAL");
  fs.writeFileSync(path.join(root, "Default", "Storage", "ext", "glic", "x", "Cookies"), "ADDON"); // newer, must be ignored
  const c = createCookieChoice("chrome:Default", { chromeRoot: root, copyRoot, info: { Default: { name: "92" } } });
  const args = c.args();
  assert.equal(args[0], "--cookies-from-browser");
  assert.match(args[1], /^chrome:/);
  const dir = args[1].slice("chrome:".length);
  assert.ok(dir.startsWith(copyRoot), "points at the private copy");
  assert.deepEqual(fs.readdirSync(dir), ["Cookies"]);
  assert.equal(fs.readFileSync(path.join(dir, "Cookies"), "utf8"), "REAL");
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  assert.deepEqual(createCookieChoice("chrome:92", { chromeRoot: root, copyRoot, info: { Default: { name: "92" } } }).args(), args);
});

test("resolveSpec matches a profile shown as 'Ashutosh (92)' by whole word only", () => {
  const info = { Default: { name: "admin (x)" }, "Profile 4": { name: "Ashutosh (92)" }, "Profile 5": { name: "Ashutosh (192)" } };
  assert.equal(resolveSpec("chrome:92", info), "chrome:Profile 4");
  assert.equal(resolveSpec("chrome:Profile 4", info), "chrome:Profile 4");
});

test("resolveSpec leaves ambiguous or unknown names alone", () => {
  const info = { A: { name: "Work (92)" }, B: { name: "Home (92)" } };
  assert.equal(resolveSpec("chrome:92", info), "chrome:92");
  assert.equal(resolveSpec("chrome:77", info), "chrome:77");
});
