// Test-only worker: fakes the translation endpoint, then loads the real handler.
self.sent = []; // every text that would have left the computer
self.fetch = async (url) => {
  const u = new URL(url);
  const q = u.searchParams.get("q"); // Google gtx
  const tl = u.searchParams.get("tl");
  self.sent.push(q);
  const body = JSON.stringify([[["[" + tl + "] " + q, q, null, null]], null, "en"]);
  return new Response(body, { headers: { "content-type": "application/json" } });
};
importScripts("translate.js");
