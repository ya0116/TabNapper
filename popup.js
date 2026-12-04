import {
  getSettings, saveSettings, hostOf, isWeb, blockReason, trySleep,
  sleepOthers, wakeAll, sleepCurrent, updateBadge, jsHeapMB,
  getSessions, saveSession, restoreSession, deleteSession
} from "./shared.js";

const $ = id => document.getElementById(id);
const gb = b => (b / 1073741824).toFixed(1);
const mem = new Map(); // tabId -> MB
let sortBy = "idle";

function idleText(tab) {
  if (!tab.lastAccessed) return "";
  const m = Math.floor((Date.now() - tab.lastAccessed) / 60000);
  if (m < 1) return "used just now";
  if (m < 60) return `idle ${m} min`;
  const h = Math.floor(m / 60);
  return h < 24 ? `idle ${h} h` : `idle ${Math.floor(h / 24)} d`;
}

function flash(msg) {
  $("status").textContent = msg;
  clearTimeout(flash.t);
  flash.t = setTimeout(() => ($("status").textContent = ""), 4000);
}

async function renderRam() {
  try {
    const { capacity, availableCapacity } = await chrome.system.memory.getInfo();
    const used = capacity - availableCapacity;
    const pct = (used / capacity) * 100;
    $("ramText").textContent = `${gb(used)} of ${gb(capacity)} GB`;
    $("ramFill").style.width = `${pct}%`;
    $("ramFill").classList.toggle("high", pct > 80);
  } catch {
    $("ram").hidden = true;
  }
}

async function loadMemory(tabs) {
  await Promise.all(tabs.filter(t => !t.discarded && isWeb(t.url)).map(async t => {
    const mb = await jsHeapMB(t.id);
    if (mb != null) mem.set(t.id, mb);
  }));
  const total = [...mem.values()].reduce((a, b) => a + b, 0);
  $("memTotal").textContent = total
    ? `Awake tabs hold about ${total} MB of page memory. Sleeping tabs hold almost none.`
    : "";
}

function tabRow(tab, s) {
  const li = document.createElement("li");
  const reason = blockReason(tab, s);
  if (tab.discarded) li.className = "asleep";

  const fav = document.createElement("img");
  fav.className = "fav";
  fav.alt = "";
  if (tab.favIconUrl && /^(https?|data):/.test(tab.favIconUrl)) fav.src = tab.favIconUrl;

  const text = document.createElement("div");
  text.className = "text";
  text.title = "Switch to this tab";
  const title = document.createElement("div");
  title.className = "title";
  title.textContent = tab.title || tab.url;

  const sub = document.createElement("div");
  sub.className = "sub";
  sub.textContent = [hostOf(tab.url), reason || idleText(tab)].filter(Boolean).join(", ");
  if (mem.has(tab.id)) {
    const mb = mem.get(tab.id);
    const m = document.createElement("span");
    m.className = "mem" + (mb >= 300 ? " heavy" : "");
    m.textContent = `, ~${mb} MB`;
    sub.append(m);
  }
  text.append(title, sub);
  text.addEventListener("click", async () => {
    await chrome.tabs.update(tab.id, { active: true });
    await chrome.windows.update(tab.windowId, { focused: true });
  });
  li.append(fav, text);

  if (!reason) {
    const btn = document.createElement("button");
    btn.className = "small";
    btn.textContent = "Sleep";
    btn.addEventListener("click", async () => {
      const r = await trySleep(tab, await getSettings());
      if (r === "form") flash("Kept awake: this tab has unsaved form input.");
      await updateBadge();
      render();
    });
    li.append(btn);
  }
  return li;
}

function renderTabs(tabs, s) {
  const sorted = [...tabs].sort((a, b) =>
    (a.discarded - b.discarded) ||
    (sortBy === "memory"
      ? (mem.get(b.id) || 0) - (mem.get(a.id) || 0)
      : (a.lastAccessed || 0) - (b.lastAccessed || 0)));
  $("tabs").replaceChildren(...sorted.map(t => tabRow(t, s)));
}

async function renderSessions() {
  const sessions = await getSessions();
  const ul = $("sessions");
  if (!sessions.length) {
    const li = document.createElement("li");
    li.className = "empty";
    li.textContent = "Save a window to reopen its tabs later.";
    ul.replaceChildren(li);
    return;
  }
  ul.replaceChildren(...sessions.map(x => {
    const li = document.createElement("li");
    const text = document.createElement("div");
    text.className = "text";
    const title = document.createElement("div");
    title.className = "title";
    title.textContent = x.tabs.slice(0, 3).map(t => hostOf(t.url)).join(", ");
    const sub = document.createElement("div");
    sub.className = "sub";
    sub.textContent = `${x.tabs.length} tabs, ${new Date(x.created).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })}`;
    text.append(title, sub);

    const open = document.createElement("button");
    open.className = "small";
    open.textContent = "Restore";
    open.addEventListener("click", () => restoreSession(x.id));
    const del = document.createElement("button");
    del.className = "small";
    del.textContent = "Delete";
    del.addEventListener("click", async () => { await deleteSession(x.id); renderSessions(); });
    li.append(text, open, del);
    return li;
  }));
}

async function render() {
  const s = await getSettings();
  const tabs = await chrome.tabs.query({});
  const [current] = await chrome.tabs.query({ active: true, currentWindow: true });
  const asleep = tabs.filter(t => t.discarded).length;

  $("enabled").checked = s.enabled;
  $("minutes").value = String(s.minutes);
  $("summary").textContent = `${tabs.length} tabs open, ${asleep} asleep`;
  for (const el of document.querySelectorAll("[data-setting]")) {
    const v = s[el.dataset.setting];
    if (el.type === "checkbox") el.checked = v; else el.value = String(v);
  }

  const host = current && isWeb(current.url) ? hostOf(current.url) : "";
  $("keepSite").disabled = !host;
  $("keepSite").checked = !!host && s.whitelist.includes(host);
  $("keepSiteLabel").textContent = host ? `Never sleep ${host}` : "Open a website to keep it awake";

  renderTabs(tabs, s);
  loadMemory(tabs).then(() => renderTabs(tabs, s));

  $("wlBox").hidden = s.whitelist.length === 0;
  $("wl").replaceChildren(...s.whitelist.map(h => {
    const li = document.createElement("li");
    const span = document.createElement("div");
    span.className = "text";
    span.textContent = h;
    const btn = document.createElement("button");
    btn.className = "small";
    btn.textContent = "Remove";
    btn.addEventListener("click", async () => {
      await saveSettings({ whitelist: s.whitelist.filter(x => x !== h) });
      render();
    });
    li.append(span, btn);
    return li;
  }));

  const { napped = 0 } = await chrome.storage.local.get("napped");
  $("napped").textContent = napped
    ? `${napped} tabs put to sleep so far. Sleeping tabs reload when you open them.`
    : "Sleeping tabs reload when you open them.";
}

/* Events */

$("enabled").addEventListener("change", e => saveSettings({ enabled: e.target.checked }));
$("minutes").addEventListener("change", e => saveSettings({ minutes: Number(e.target.value) }));
$("sortBy").addEventListener("change", async e => {
  sortBy = e.target.value;
  await chrome.storage.local.set({ sortBy });
  render();
});

for (const el of document.querySelectorAll("[data-setting]")) {
  el.addEventListener("change", () =>
    saveSettings({ [el.dataset.setting]: el.type === "checkbox" ? el.checked : Number(el.value) }));
}

$("keepSite").addEventListener("change", async e => {
  const s = await getSettings();
  const [current] = await chrome.tabs.query({ active: true, currentWindow: true });
  const host = hostOf(current.url);
  const set = new Set(s.whitelist);
  e.target.checked ? set.add(host) : set.delete(host);
  await saveSettings({ whitelist: [...set] });
  render();
});

$("sleepCurrent").addEventListener("click", async () => {
  const win = await chrome.windows.getCurrent();
  const r = await chrome.runtime.sendMessage({ type: "sleep-current", windowId: win.id });
  if (r === "slept") return flash("Tab is asleep.");
  flash({
    form: "Kept awake: this tab has unsaved form input.",
    system: "Chrome pages and new tabs can't be put to sleep.",
    failed: "Chrome couldn't put this tab to sleep."
  }[r]);
});

$("sleepAll").addEventListener("click", async () => {
  const { slept, protectedForms } = await sleepOthers();
  flash(`Put ${slept} tabs to sleep.` + (protectedForms ? ` Kept ${protectedForms} awake because of unsaved form input.` : ""));
  mem.clear();
  await renderRam();
  render();
});

$("wakeAll").addEventListener("click", async () => {
  const n = await wakeAll();
  flash(n ? `Woke ${n} tabs.` : "No sleeping tabs to wake.");
  render();
});

$("saveSession").addEventListener("click", async () => {
  const win = await chrome.windows.getCurrent();
  const x = await saveSession(win.id, false);
  flash(x ? `Saved ${x.tabs.length} tabs.` : "No web pages to save in this window.");
  renderSessions();
});

$("saveClose").addEventListener("click", async () => {
  const win = await chrome.windows.getCurrent();
  const x = await saveSession(win.id, true);
  flash(x ? `Saved and closed ${x.tabs.length - 1} tabs. Restore them from Sessions.` : "No web pages to save in this window.");
  renderSessions();
  render();
});

$("shortcuts").addEventListener("click", () => chrome.tabs.create({ url: "chrome://extensions/shortcuts" }));

(async () => {
  ({ sortBy = "idle" } = await chrome.storage.local.get("sortBy"));
  $("sortBy").value = sortBy;
  renderRam();
  render();
  renderSessions();
})();

// Keep the panel current as tabs change.
let pending;
function refresh() {
  clearTimeout(pending);
  pending = setTimeout(() => { renderRam(); render(); }, 250);
}
chrome.tabs.onActivated.addListener(refresh);
chrome.tabs.onRemoved.addListener(refresh);
chrome.tabs.onCreated.addListener(refresh);
chrome.tabs.onUpdated.addListener((_id, info) => {
  if ("discarded" in info || info.status === "complete" || "title" in info || "audible" in info) refresh();
});
setInterval(renderRam, 5000);
