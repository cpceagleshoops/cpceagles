// Runs on The Nest. Passes Game Film messages between the Film Room and the page.
// The page does every read and write with the coach's own sign-in; this script only carries messages.
(() => {
  if (window.__efcBridge) return;
  window.__efcBridge = true;
  const alive = () => { try { return !!chrome.runtime.id; } catch { return false; } };
  const pending = new Map();
  let req = 1e9 + Math.floor(Math.random() * 1e9), ready = false;
  const post = (m) => window.postMessage({ nestFilm: "addon", ...m }, location.origin);
  const tellSw = (m) => { if (alive()) chrome.runtime.sendMessage(m).catch(() => {}); };

  window.addEventListener("message", (e) => {
    if (e.source !== window || e.origin !== location.origin) return;
    const m = e.data; if (!m || typeof m !== "object" || m.nestFilm !== "page") return;
    if (m.type === "ready") { ready = true; tellSw({ type: "bridge:ready" }); }
    else if (m.type === "off") { ready = false; tellSw({ type: "bridge:off" }); }
    else if (m.type === "reply" && pending.has(m.req)) { const f = pending.get(m.req); pending.delete(m.req); f(m); }
  });

  chrome.runtime.onMessage.addListener((msg, sender, reply) => {
    if (sender.id !== chrome.runtime.id || !msg) return false;
    if (msg.type === "bridge:ping") { reply({ ok: true, ready }); return false; }
    if (msg.type === "bridge:tell") { post(msg.msg); reply({ ok: true }); return false; }
    if (msg.type !== "bridge:call") return false;
    if (!ready) { reply({ ok: false, notReady: true }); return false; }
    const id = req++;
    const t = setTimeout(() => { pending.delete(id); reply({ ok: false, timeout: true }); }, 30000);
    pending.set(id, (r) => { clearTimeout(t); const { nestFilm, type, req: _, ...rest } = r; reply(rest); });
    post({ ...msg.msg, req: id });
    return true;
  });

  // The page listens for this as soon as it loads, and shows Game Film once it hears it.
  post({ type: "hello" });
})();
