import { getSettings, trySleep, canSleep, sleepOthers, wakeAll, sleepCurrent, updateBadge } from "./shared.js";

async function sweep() {
  const s = await getSettings();

  // A sleeping tab can't reload offline, so don't sleep anything then.
  if (!s.enabled || !navigator.onLine) return updateBadge();

  const now = Date.now();
  const tabs = await chrome.tabs.query({});

  // 1. Timer: sleep tabs idle longer than the chosen limit.
  const limit = s.minutes * 60 * 1000;
  for (const tab of tabs) {
    if (tab.lastAccessed && now - tab.lastAccessed >= limit) await trySleep(tab, s);
  }

  // 2. Low memory: sleep the longest-idle tabs early, up to 5 per minute.
  if (s.lowMemory) {
    try {
      const { capacity, availableCapacity } = await chrome.system.memory.getInfo();
      if (availableCapacity / capacity < s.lowMemoryPct / 100) {
        const fresh = await chrome.tabs.query({ discarded: false });
        const candidates = fresh
          .filter(t => canSleep(t, s))
          .sort((a, b) => (a.lastAccessed || 0) - (b.lastAccessed || 0));
        let n = 0;
        for (const t of candidates) {
          if (n >= 5) break;
          if ((await trySleep(t, s)) === "slept") n++;
        }
      }
    } catch {}
  }

  await updateBadge();
}

// Open as a side panel so it stays open while you switch tabs.
chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});

// Do tab-switching work here, not in the panel.
chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  if (msg?.type === "sleep-current") {
    chrome.tabs.query({ active: true, windowId: msg.windowId })
      .then(([tab]) => sleepCurrent(tab))
      .then(reply);
    return true;
  }
});

function setup() {
  chrome.alarms.create("sweep", { periodInMinutes: 1 });
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({ id: "sleep-current", title: "Sleep this tab", contexts: ["page", "frame", "selection", "link", "image"] });
    chrome.contextMenus.create({ id: "sleep-others", title: "Sleep other tabs", contexts: ["page", "frame", "selection", "link", "image"] });
  });
  updateBadge();
}

chrome.runtime.onInstalled.addListener(setup);
chrome.runtime.onStartup.addListener(setup);
chrome.alarms.onAlarm.addListener(a => { if (a.name === "sweep") sweep(); });

chrome.commands.onCommand.addListener(async (command, tab) => {
  const windowId = tab?.windowId ?? (await chrome.windows.getCurrent()).id;
  if (command === "sleep-current") await sleepCurrent(tab);
  if (command === "sleep-others") await sleepOthers(windowId);
  if (command === "wake-all") await wakeAll(windowId);
});

chrome.tabs.onRemoved.addListener(() => updateBadge());
chrome.tabs.onUpdated.addListener((_id, info) => {
  if ("discarded" in info || info.status === "complete") updateBadge();
});

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId === "sleep-current") await sleepCurrent(tab);
  if (info.menuItemId === "sleep-others") await sleepOthers(tab.windowId);
});
