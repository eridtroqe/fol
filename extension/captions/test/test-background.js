// Test-only worker: fakes both translation endpoints, then loads the real handler.
self.fetch = async (url, init) => {
  const u = new URL(url);
  if (u.pathname.endsWith("/translate") && init && init.method === "POST") {
    const b = JSON.parse(init.body); // LibreTranslate
    const body = JSON.stringify({ translatedText: "[lt:" + b.target + "] " + b.q, detectedLanguage: { language: "en", confidence: 90 } });
    return new Response(body, { headers: { "content-type": "application/json" } });
  }
  const q = u.searchParams.get("q"); // Google gtx
  const tl = u.searchParams.get("tl");
  const body = JSON.stringify([[["[" + tl + "] " + q, q, null, null]], null, "en"]);
  return new Response(body, { headers: { "content-type": "application/json" } });
};
importScripts("translate.js");
