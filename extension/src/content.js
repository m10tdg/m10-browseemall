// Isolated-world bridge: the recorder runs in the page's main world and posts messages;
// forward them to the service worker, which keeps the recorded steps.
window.addEventListener("message", (event) => {
  if (event.source !== window || !event.data || !event.data.__m10Recorder) return;
  chrome.runtime.sendMessage({ kind: "recorder", msg: event.data.__m10Recorder }).catch(() => undefined);
});
