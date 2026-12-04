export const DEFAULTS = {
  enabled: true,
  minutes: 30,
  skipPinned: true,
  skipAudible: true,
  protectForms: true,
  lowMemory: true,
  lowMemoryPct: 15,
  whitelist: []
};

export const isWeb = url => /^https?:/.test(url || "");

export function getSettings() {
  return chrome.storage.sync.get(DEFAULTS);
}

export function saveSettings(patch) {
  return chrome.storage.sync.set(patch);
}

export function hostOf(url) {
  try { return new URL(url).hostname; } catch { return ""; }
}

// Returns why a tab can't sleep, or null if it can.
export function blockReason(tab, s) {
  if (tab.discarded) return "Asleep";
  if (tab.active) return "In view";
  if (s.skipPinned && tab.pinned) return "Pinned";
  if (s.skipAudible && tab.audible) return "Playing audio";
  if (!isWeb(tab.url)) return "System page";
  if (s.whitelist.includes(hostOf(tab.url))) return "Always awake";
  if (tab.autoDiscardable === false) return "Protected";
  return null;
}

export function canSleep(tab, s) {
  return blockReason(tab, s) === null;
}

// True if the page has form fields the user changed but hasn't submitted.
export async function hasUnsavedInput(tabId) {
  try {
    const [res] = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => {
        const skip = new Set(["hidden", "submit", "button", "reset", "image", "file", "search"]);
        for (const el of document.querySelectorAll("input, textarea, select")) {
          if (el.tagName === "SELECT") {
            for (const o of el.options) if (o.selected !== o.defaultSelected) return true;
            continue;
          }
          if (skip.has(el.type)) continue;
          if (el.type === "checkbox" || el.type === "radio") {
            if (el.checked !== el.defaultChecked) return true;
            continue;
          }
          if (el.value !== el.defaultValue) return true;
        }
        const a = document.activeElement;
        return !!(a && a.isContentEditable && a.textContent.trim());
      }
    });
    return !!res?.result;
  } catch {
    return false;
  }
}

// Approximate JavaScript heap of a tab in MB (Chrome rounds this value).
export async function jsHeapMB(tabId) {
  try {
    const [res] = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => (performance.memory ? performance.memory.usedJSHeapSize : null)
    });
    return res?.result ? Math.round(res.result / 1048576) : null;
  } catch {
    return null;
  }
}

async function recordNap() {
  const { napped = 0 } = await chrome.storage.local.get("napped");
  await chrome.storage.local.set({ napped: napped + 1 });
}

// Sleeps a tab if allowed. Returns "slept", "form", or "skipped".
export async function trySleep(tab, s) {
  if (!canSleep(tab, s)) return "skipped";
  if (s.protectForms && await hasUnsavedInput(tab.id)) return "form";
  try {
    const t = await chrome.tabs.discard(tab.id);
    if (!t) return "skipped";
    await recordNap();
    return "slept";
  } catch {
    return "skipped";
  }
}

export async function sleepOthers(windowId) {
  const s = await getSettings();
  const tabs = await chrome.tabs.query(windowId ? { windowId } : {});
  let slept = 0, protectedForms = 0;
  for (const t of tabs) {
    const r = await trySleep(t, s);
    if (r === "slept") slept++;
    if (r === "form") protectedForms++;
  }
  await updateBadge();
  return { slept, protectedForms };
}

export async function wakeAll(windowId) {
  const tabs = await chrome.tabs.query(windowId ? { windowId, discarded: true } : { discarded: true });
  for (const t of tabs) {
    try { await chrome.tabs.reload(t.id); } catch {}
  }
  await updateBadge();
  return tabs.length;
}

export async function updateBadge() {
  const tabs = await chrome.tabs.query({ discarded: true });
  await chrome.action.setBadgeBackgroundColor({ color: "#2B3A67" });
  await chrome.action.setBadgeText({ text: tabs.length ? String(tabs.length) : "" });
}

/* Sessions */

export async function getSessions() {
  const { sessions = [] } = await chrome.storage.local.get("sessions");
  return sessions;
}

export async function saveSession(windowId, closeAfter = false) {
  const tabs = (await chrome.tabs.query({ windowId })).filter(t => isWeb(t.url));
  if (!tabs.length) return null;
  const session = {
    id: Date.now().toString(36),
    created: Date.now(),
    tabs: tabs.map(t => ({ url: t.url, title: t.title || t.url, pinned: t.pinned }))
  };
  const sessions = await getSessions();
  sessions.unshift(session);
  await chrome.storage.local.set({ sessions: sessions.slice(0, 50) });
  if (closeAfter) {
    const toClose = tabs.filter(t => !t.active).map(t => t.id);
    if (toClose.length) await chrome.tabs.remove(toClose);
  }
  return session;
}

export async function restoreSession(id) {
  const session = (await getSessions()).find(x => x.id === id);
  if (!session) return;
  const win = await chrome.windows.create({ url: session.tabs.map(t => t.url) });
  // Keep restored background tabs asleep so they don't all load at once.
  for (const t of win.tabs || []) {
    if (t.active) continue;
    try { await chrome.tabs.discard(t.id); } catch {}
  }
  for (const [i, t] of session.tabs.entries()) {
    if (t.pinned && win.tabs?.[i]) {
      try { await chrome.tabs.update(win.tabs[i].id, { pinned: true }); } catch {}
    }
  }
}

export async function deleteSession(id) {
  const sessions = (await getSessions()).filter(x => x.id !== id);
  await chrome.storage.local.set({ sessions });
}

// Sleeps the tab you're looking at. Chrome can't discard the active tab,
// so this switches to your most recently used awake tab first.
export async function sleepCurrent(tab) {
  if (!tab || !isWeb(tab.url)) return "system";
  const s = await getSettings();
  if (s.protectForms && await hasUnsavedInput(tab.id)) return "form";
  const others = (await chrome.tabs.query({ windowId: tab.windowId }))
    .filter(t => t.id !== tab.id)
    .sort((a, b) => (a.discarded - b.discarded) || ((b.lastAccessed || 0) - (a.lastAccessed || 0)));
  if (others.length) {
    await chrome.tabs.update(others[0].id, { active: true });
  } else {
    await chrome.tabs.create({ windowId: tab.windowId });
  }
  try {
    await chrome.tabs.discard(tab.id);
    await recordNap();
    await updateBadge();
    return "slept";
  } catch {
    return "failed";
  }
}
