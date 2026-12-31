import assert from "node:assert/strict";
import { test } from "node:test";
import { discoverFeeds, publicIPv4, publisherText } from "../src/publisher.js";
import { previewOPML } from "../src/opml.js";

test("publisher access rejects private destinations and restricted content", () => {
  for (const address of ["127.0.0.1", "192.168.1.9", "169.254.169.254", "0.0.0.0", "100.64.0.1", "::1"]) {
    assert.throws(() => publicIPv4([{ address }]), /public IPv4/u);
  }
  assert.throws(() => publicIPv4([{ address: "93.184.215.14" }, { address: "10.0.0.1" }]));
  assert.equal(publicIPv4([{ address: "93.184.215.14" }]), "93.184.215.14");
  const headers = { "content-type": "text/html; charset=utf-8" };
  assert.equal(publisherText({ statusCode: 402, headers }).state, "access_restricted");
  assert.equal(publisherText({ statusCode: 200, headers, body: '<script>{"isAccessibleForFree":"false"}</script>' }).state, "access_restricted");
  const result = publisherText({ statusCode: 200, headers,
    body: `<nav>Navigation</nav><article><script>Bad script</script><p>${"Body text ".repeat(40)}</p></article>` });
  assert.equal(result.state, "available");
  assert.doesNotMatch(result.content, /Navigation|Bad script/u);
});

test("feed discovery resolves advertised links against the final page and checks distinct public candidates", async () => {
  const requested = [];
  const result = await discoverFeeds("https://example.test", async url => {
    requested.push(url);
    if (url === "https://example.test/") return {
      statusCode: 200, headers: { "content-type": "text/html; charset=utf-8" }, url: "https://example.test/site/",
      body: `<html><head><base href="../public/"><link rel="Alternate" type="application/rss+xml" href="news.xml" title="News">
        <link rel="alternate" type="application/rss+xml" href="news.xml#repeat" title="News">
        <link rel="alternate" type="application/atom+xml; charset=UTF-8" href="https://feeds.example.test/atom">
        <link rel="alternate" type="application/rss+xml" href="http://example.test/insecure">
        <link rel="alternate" type="application/rss+xml" href="https://127.0.0.1/rss">
        <link rel="alternate" type="application/rss+xml" href="https://user:secret@example.test/rss">
        <link rel="alternate" type="application/javascript" href="ignore.js"></head></html>`
    };
    if (url === "https://example.test/public/news.xml") return {
      statusCode: 200, url: "https://cdn.example.test/news.xml", body: '<?xml version="1.0"?><rss version="2.0"><channel/></rss>'
    };
    return { statusCode: 200, url, body: "<html>Error page</html>" };
  });
  assert.deepEqual(requested, ["https://example.test/", "https://example.test/public/news.xml", "https://feeds.example.test/atom"]);
  assert.equal(result.candidates[0].state, "reachable_feed");
  assert.equal(result.candidates[0].finalUrl, "https://cdn.example.test/news.xml");
  assert.equal(result.candidates[1].state, "feed_not_recognized");
  assert.equal(result.ignoredLinks, 3);
  await assert.rejects(discoverFeeds("https://127.0.0.1/feed", () => assert.fail("No request expected")), /public HTTPS/u);
});

test("feed discovery accepts direct links and limits checks to five advertised feeds", async () => {
  const direct = await discoverFeeds("https://example.test/feed", async url => ({
    statusCode: 200, headers: { "content-type": "application/atom+xml" }, url, body: '<feed xmlns="http://www.w3.org/2005/Atom" />'
  }));
  assert.equal(direct.candidates[0].format, "feed");
  let fetched = 0;
  const many = await discoverFeeds("https://example.test/", async url => {
    if (++fetched === 1) return { statusCode: 200, url, headers: { "content-type": "text/html" },
      body: `<head>${Array.from({ length: 7 }, (_, i) => `<link rel="alternate" type="application/rss+xml" href="/rss/${i}">`).join("")}</head>` };
    return { statusCode: 503, url };
  });
  assert.equal(fetched, 6);
  assert.equal(many.omittedCandidates, 2);
  assert.ok(many.candidates.every(candidate => candidate.state === "http_error"));
});

test("OPML preview recognizes nested folders and duplicate subscriptions", () => {
  const input = '<opml><body><outline text="Tech"><outline text="Example" xmlUrl="https://example.test/rss"/></outline></body></opml>';
  assert.deepEqual(previewOPML(input, [{ url: "https://example.test/rss" }]).subscriptions, [{
    title: "Example", url: "https://example.test/rss", folders: ["Tech"], state: "already_subscribed"
  }]);
  const ambiguous = previewOPML(input, [], [{ id: "first", title: "Tech" }, { id: "second", title: "TECH" }]);
  assert.deepEqual(ambiguous.subscriptions[0].destination, { status: "ambiguous_folder", folderIds: ["first", "second"] });
  assert.throws(() => previewOPML("<!DOCTYPE opml><opml><body/></opml>", []), /DTDs/u);
});
