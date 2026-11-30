// Service worker: keeps recording state, re-injects the recorder after navigations and
// uploads the finished recording to the M10 BrowseEmAll API.
const DEFAULT_STATE = { recording: false, tabId: null, steps: [], name: "", startUrl: "", testIdAttributes: [] };

async function getState() {
  const { state } = await chrome.storage.session.get("state");
  return state ?? { ...DEFAULT_STATE };
}

async function setState(patch) {
  const state = { ...(await getState()), ...patch };
  await chrome.storage.session.set({ state });
  return state;
}

async function inject(tabId, testIdAttributes) {
  await chrome.scripting.executeScript({ target: { tabId }, world: "MAIN", files: ["page-bundle.js"] });
  await chrome.scripting.executeScript({
    target: { tabId },
    world: "MAIN",
    func: (attrs) => window.__m10 && window.__m10.recorder.start({ testIdAttributes: attrs, toolbar: true, initialMode: "record" }),
    args: [testIdAttributes],
  });
}

async function api(path, init = {}) {
  const { settings } = await chrome.storage.local.get("settings");
  if (!settings?.apiUrl || !settings?.token) throw new Error("Set the API URL and access token in the extension popup first.");
  const res = await fetch(settings.apiUrl.replace(/\/+$/, "") + path, {
    ...init,
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${settings.token}`, ...(init.headers ?? {}) },
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `Request failed (${res.status})`);
  return body;
}

async function stopAndSave() {
  const state = await getState();
  if (!state.recording) return { ok: false, error: "Not recording" };
  await setState({ recording: false });
  if (state.tabId !== null) {
    await chrome.scripting
      .executeScript({ target: { tabId: state.tabId }, world: "MAIN", func: () => window.__m10 && window.__m10.recorder.stop() })
      .catch(() => undefined);
  }
  if (!state.steps.length) return { ok: false, error: "No steps were recorded" };
  const { test } = await api("/recorder/tests", { method: "POST", body: JSON.stringify({ name: state.name, startUrl: state.startUrl }) });
  await api(`/recorder/tests/${test.id}`, { method: "PUT", body: JSON.stringify({ steps: state.steps }) });
  await setState({ steps: [] });
  return { ok: true, testId: test.id, steps: state.steps.length };
}

async function handle(message, sender) {
  if (message.kind === "recorder") {
    const state = await getState();
    if (!state.recording || sender.tab?.id !== state.tabId) return undefined;
    const m = message.msg;
    if (m.type === "step") state.steps.push(m.step);
    else if (m.type === "stepUpdate") Object.assign(state.steps.find((s) => s.id === m.stepId) ?? {}, m.patch);
    else if (m.type === "remove") state.steps = state.steps.filter((s) => !m.stepIds.includes(s.id));
    else if (m.type === "stop") {
      const result = await stopAndSave().catch((e) => ({ ok: false, error: e.message }));
      await chrome.storage.session.set({ lastResult: result });
      return undefined;
    }
    await setState({ steps: state.steps });
    return undefined;
  }
  if (message.kind === "start") {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id || !/^https?:/.test(tab.url ?? "")) return { ok: false, error: "Open a web page first" };
    let testIdAttributes = [];
    try {
      testIdAttributes = (await api("/settings")).settings.testIdAttributes ?? [];
    } catch (e) {
      return { ok: false, error: e.message };
    }
    await setState({
      recording: true,
      tabId: tab.id,
      steps: [],
      name: message.name || `Recording ${new Date().toLocaleString()}`,
      startUrl: tab.url,
      testIdAttributes,
    });
    await inject(tab.id, testIdAttributes);
    return { ok: true };
  }
  if (message.kind === "stop") return stopAndSave().catch((e) => ({ ok: false, error: e.message }));
  if (message.kind === "status") {
    const state = await getState();
    return { recording: state.recording, steps: state.steps.length, name: state.name };
  }
  return undefined;
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  handle(message, sender).then(sendResponse);
  return true;
});

// Re-inject the recorder after full-page navigations in the recorded tab
// (navigations caused by recorded clicks are implicit and not recorded as steps).
chrome.webNavigation.onCompleted.addListener(async (details) => {
  if (details.frameId !== 0) return;
  const state = await getState();
  if (state.recording && details.tabId === state.tabId) {
    await inject(details.tabId, state.testIdAttributes).catch(() => undefined);
  }
});
