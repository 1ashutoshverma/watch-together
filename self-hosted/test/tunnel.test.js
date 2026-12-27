const test = require("node:test");
const assert = require("node:assert");
const { parseTunnelUrl } = require("../src/tunnel");

test("parseTunnelUrl finds trycloudflare URL", () => {
  assert.equal(parseTunnelUrl("2026 INF |  https://quiet-river-12ab.trycloudflare.com  |"), "https://quiet-river-12ab.trycloudflare.com");
  assert.equal(parseTunnelUrl("INF Starting tunnel https://api.cloudflare.com"), null);
});

test("parseTunnelUrl finds localhost.run URL", () => {
  assert.equal(parseTunnelUrl("abc123.lhr.life tunneled with tls termination, https://6336901f5db094.app.lhr.life", "lhr"), "https://6336901f5db094.app.lhr.life");
  assert.equal(parseTunnelUrl("The free tier is busy, so 6336901f5db094.app.lhr.life is being slowed", "lhr"), null);
  assert.equal(parseTunnelUrl("https://quiet-river-12ab.trycloudflare.com", "lhr"), null);
});
