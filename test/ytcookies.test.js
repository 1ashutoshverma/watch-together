const test = require("node:test");
const assert = require("node:assert");
const { createCookieChoice, resolveSpec } = require("../src/ytcookies");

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
  const c = createCookieChoice("chrome", { profiles: () => ["Default", "Profile 3", "Profile 8"], run });
  assert.deepEqual(c.args(), [], "nothing until checked");
  await c.ready;
  assert.deepEqual(tried, ["chrome:Default", "chrome:Profile 3"]);
  assert.deepEqual(c.args(), ["--cookies-from-browser", "chrome:Profile 3"]);
});

test("explicit profile is used as-is without probing; empty means no cookies", async () => {
  let probed = false;
  const run = () => (probed = true);
  const c = createCookieChoice("chrome:Default", { run });
  await c.ready;
  assert.deepEqual(c.args(), ["--cookies-from-browser", "chrome:Default"]);
  assert.equal(probed, false);
  assert.deepEqual(createCookieChoice("").args(), []);
});

test("auto mode with no working profile leaves cookies off", async () => {
  const c = createCookieChoice("chrome", { profiles: () => ["Default"], run: fakeRun([]) });
  assert.equal(await c.ready, "");
  assert.deepEqual(c.args(), []);
});

test("profile display names map to Chrome profile folders", () => {
  const info = { Default: { name: "92" }, "Profile 8": { name: "1a" } };
  assert.equal(resolveSpec("chrome:92", info), "chrome:Default");
  assert.equal(resolveSpec("chrome:1A", info), "chrome:Profile 8");
  assert.equal(resolveSpec("chrome:Default", info), "chrome:Default");
  assert.equal(resolveSpec("firefox", info), "firefox");
  assert.deepEqual(createCookieChoice("chrome:92", { info }).args(), ["--cookies-from-browser", "chrome:Default"]);
});
