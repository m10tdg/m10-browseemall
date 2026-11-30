const $ = (id) => document.getElementById(id);

function msg(text, cls = "muted") {
  $("msg").className = cls;
  $("msg").textContent = text;
}

async function refresh() {
  const status = await chrome.runtime.sendMessage({ kind: "status" });
  $("idle").hidden = status.recording;
  $("rec").hidden = !status.recording;
  $("count").textContent = String(status.steps);
  $("recName").textContent = status.name;
  const { lastResult } = await chrome.storage.session.get("lastResult");
  if (lastResult && !status.recording) {
    msg(lastResult.ok ? `Saved ${lastResult.steps} steps to M10.` : lastResult.error, lastResult.ok ? "ok" : "err");
    await chrome.storage.session.remove("lastResult");
  }
}

chrome.storage.local.get("settings").then(({ settings }) => {
  $("apiUrl").value = settings?.apiUrl ?? "http://localhost:4007";
  $("token").value = settings?.token ?? "";
});

$("save").onclick = async () => {
  await chrome.storage.local.set({ settings: { apiUrl: $("apiUrl").value.trim(), token: $("token").value.trim() } });
  msg("Connection saved.", "ok");
};

$("start").onclick = async () => {
  const res = await chrome.runtime.sendMessage({ kind: "start", name: $("name").value.trim() });
  if (!res.ok) return msg(res.error, "err");
  msg("Recording. Interact with the page.");
  refresh();
};

$("stop").onclick = async () => {
  msg("Saving...");
  const res = await chrome.runtime.sendMessage({ kind: "stop" });
  msg(res.ok ? `Saved ${res.steps} steps to M10.` : res.error, res.ok ? "ok" : "err");
  refresh();
};

refresh();
setInterval(refresh, 1500);
