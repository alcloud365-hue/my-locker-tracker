// ============================================================
//  My Locker Tracker — Google Sheets edition
//  Each locker is its own Google Sheet in your Drive.
//  The app reads AND writes those sheets, so edits made in the
//  app and edits made directly in Google Sheets stay in sync.
//  Share a locker by sharing its Sheet with a Gmail user.
//
//  Scopes:
//   - drive.file     : create the per-locker Sheets + a small
//                      registry file; manage sharing on them.
//   - spreadsheets   : read/write the rows inside each Sheet.
//  Nothing is stored on any server we run — only in Google Drive.
// ============================================================

const CFG = window.LOCKER_CONFIG || {};
const CLIENT_ID = CFG.GOOGLE_CLIENT_ID || "";
const FOLDER_NAME = CFG.APP_FOLDER_NAME || "Locker Tracker Data";
const DATA_FILE_NAME = CFG.DATA_FILE_NAME || "locker-tracker-data.json";
const SCOPES =
  "https://www.googleapis.com/auth/drive.file " +
  "https://www.googleapis.com/auth/spreadsheets " +
  "openid email profile";
const API = "https://www.googleapis.com/drive/v3";
const UPLOAD = "https://www.googleapis.com/upload/drive/v3";
const SHEETS = "https://sheets.googleapis.com/v4/spreadsheets";
const SHEET_MIME = "application/vnd.google-apps.spreadsheet";
const HEADER = ["Item", "Status", "Inside Date", "Outside Date", "Notes", "Photo"];

// ---------- state ----------
// Registry (saved as JSON in Drive): security (PIN), users, lockers.
// Items are NOT saved here — they live in each locker's Sheet and
// are loaded into state.items at runtime.
let state = { security: null, users: [], lockers: [] };
let items = [];                 // runtime items read from the sheets
let folderId = null, dataFileId = null;
const sheetTitleCache = new Map(); // sheetId -> first tab title
let currentView = "home", currentLocker = null;
let editingId = null, editingUserId = null, editingLockerName = null;

// ---------- auth ----------
let tokenClient = null, accessToken = null, tokenExpiry = 0, authResolve = null, authReject = null;

// ---------- PIN ----------
let pinMode = "enter";
let pinBuffer = "";
let pinFirstEntry = "";

const $ = (id) => document.getElementById(id);

// ============================================================
//  Boot
// ============================================================
window.addEventListener("DOMContentLoaded", () => {
  if (!CLIENT_ID || CLIENT_ID === "PASTE_YOUR_CLIENT_ID_HERE") {
    $("config-warning").hidden = false;
    $("signin-btn").disabled = true;
  }
  wireUi();
  registerServiceWorker();
  waitForGsi().then(initAuth).catch(() => { $("config-warning").hidden = false; });
});

function waitForGsi(tries = 40) {
  return new Promise((res, rej) => {
    const c = () => (window.google && google.accounts && google.accounts.oauth2) ? res()
      : (tries-- <= 0 ? rej(new Error("GSI")) : setTimeout(c, 100));
    c();
  });
}
function initAuth() {
  if (!CLIENT_ID || CLIENT_ID === "PASTE_YOUR_CLIENT_ID_HERE") return;
  tokenClient = google.accounts.oauth2.initTokenClient({
    client_id: CLIENT_ID, scope: SCOPES,
    callback: (r) => {
      if (r.error) { if (authReject) authReject(r); return; }
      accessToken = r.access_token;
      tokenExpiry = Date.now() + (Number(r.expires_in || 3600) - 60) * 1000;
      if (authResolve) authResolve(accessToken);
    },
  });
}
function requestToken() {
  return new Promise((res, rej) => { authResolve = res; authReject = rej; tokenClient.requestAccessToken({ prompt: accessToken ? "" : "consent" }); });
}
async function getToken() { return (accessToken && Date.now() < tokenExpiry) ? accessToken : requestToken(); }

// ============================================================
//  Generic Google API fetch (Drive + Sheets)
// ============================================================
async function apiFetch(url, opts = {}, retry = true) {
  const token = await getToken();
  opts.headers = Object.assign({}, opts.headers, { Authorization: "Bearer " + token });
  const res = await fetch(url, opts);
  if (res.status === 401 && retry) { accessToken = null; return apiFetch(url, opts, false); }
  if (!res.ok) throw new Error(`API ${res.status}: ${(await res.text().catch(() => "")).slice(0, 200)}`);
  return res;
}

// ---------- Drive: registry file + folder + sharing ----------
async function findFile(name, mimeType) {
  let q = `name='${name.replace(/'/g, "\\'")}' and trashed=false`;
  if (mimeType) q += ` and mimeType='${mimeType}'`;
  const res = await apiFetch(`${API}/files?q=${encodeURIComponent(q)}&spaces=drive&fields=files(id,name)`);
  const j = await res.json();
  return (j.files && j.files[0]) || null;
}
async function createFileMeta(meta) {
  const res = await apiFetch(`${API}/files?fields=id`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(meta) });
  return (await res.json()).id;
}
async function uploadMedia(id, body, type) {
  await apiFetch(`${UPLOAD}/files/${id}?uploadType=media`, { method: "PATCH", headers: { "Content-Type": type }, body });
}
async function ensureFolder() {
  if (folderId) return folderId;
  const f = await findFile(FOLDER_NAME, "application/vnd.google-apps.folder");
  folderId = f ? f.id : await createFileMeta({ name: FOLDER_NAME, mimeType: "application/vnd.google-apps.folder" });
  return folderId;
}
async function loadData() {
  await ensureFolder();
  const f = await findFile(DATA_FILE_NAME, "application/json");
  if (!f) {
    dataFileId = await createFileMeta({ name: DATA_FILE_NAME, parents: [folderId], mimeType: "application/json" });
    state = { security: null, users: [], lockers: [] };
    await saveData();
    return;
  }
  dataFileId = f.id;
  const res = await apiFetch(`${API}/files/${dataFileId}?alt=media`);
  const j = await res.json().catch(() => ({}));
  state = {
    security: j.security || null,
    users: j.users || [],
    // migrate: old versions stored plain box-name strings
    lockers: (j.lockers || []).map((l) => typeof l === "string" ? { name: l, sheetId: "", sheetUrl: "" } : l),
  };
}
async function saveData() { if (dataFileId) await uploadMedia(dataFileId, JSON.stringify(state), "application/json"); }

async function shareFile(id, email, role) {
  await apiFetch(`${API}/files/${id}/permissions?sendNotificationEmail=true&fields=id`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ role, type: "user", emailAddress: email }),
  });
}
async function listPermissions(id) {
  try {
    const res = await apiFetch(`${API}/files/${id}/permissions?fields=permissions(id,emailAddress,role,type,displayName)`);
    const j = await res.json();
    return (j.permissions || []).filter((p) => p.type === "user");
  } catch (_) { return []; }
}
async function unsharePermission(fileId, permId) {
  await apiFetch(`${API}/files/${fileId}/permissions/${permId}`, { method: "DELETE" });
}

// ---------- Sheets: read / write rows ----------
async function sheetTitle(sheetId) {
  if (sheetTitleCache.has(sheetId)) return sheetTitleCache.get(sheetId);
  try {
    const res = await apiFetch(`${SHEETS}/${sheetId}?fields=sheets.properties(title)`);
    const j = await res.json();
    const t = (j.sheets && j.sheets[0] && j.sheets[0].properties.title) || "Sheet1";
    sheetTitleCache.set(sheetId, t);
    return t;
  } catch (_) { return "Sheet1"; }
}
async function sheetRead(sheetId) {
  const t = await sheetTitle(sheetId);
  const res = await apiFetch(`${SHEETS}/${sheetId}/values/${encodeURIComponent(t + "!A1:F100000")}`);
  const j = await res.json();
  return j.values || [];
}
async function sheetWrite(sheetId, values) {
  const t = await sheetTitle(sheetId);
  await apiFetch(`${SHEETS}/${sheetId}/values/${encodeURIComponent(t + "!A1")}?valueInputOption=RAW`, {
    method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ values }),
  });
  // wipe any rows left below the new data (when the list shrank)
  await apiFetch(`${SHEETS}/${sheetId}/values/${encodeURIComponent(t + "!A" + (values.length + 1) + ":F100000")}:clear`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: "{}",
  }).catch(() => {});
}

function parseSheetId(input) {
  const s = (input || "").trim();
  const m = s.match(/\/d\/([a-zA-Z0-9-_]+)/);
  if (m) return m[1];
  if (/^[a-zA-Z0-9-_]{20,}$/.test(s)) return s; // looks like a bare ID
  return "";
}
function sheetEditUrl(id) { return `https://docs.google.com/spreadsheets/d/${id}/edit`; }

// ---------- load all lockers' items ----------
function rowToItem(r, lockerName) {
  const name = (r[0] || "").toString().trim();
  if (!name) return null;
  const status = (r[1] || "").toString().trim() === "Taken out" ? "Taken out" : "In box";
  return {
    id: "it_" + Math.random().toString(36).slice(2, 10),
    locker: lockerName, name, status,
    insideDate: (r[2] || "").toString(), outsideDate: (r[3] || "").toString(),
    notes: (r[4] || "").toString(), photo: (r[5] || "").toString(),
  };
}
function itemToRow(it) {
  return [it.name, it.status, it.insideDate || "", it.outsideDate || "", it.notes || "", it.photo || ""];
}
async function loadAllItems() {
  items = [];
  for (const lk of state.lockers) {
    if (!lk.sheetId) continue;
    try {
      const rows = await sheetRead(lk.sheetId);
      const start = rows[0] && (rows[0][0] || "").toString().toLowerCase() === "item" ? 1 : 0;
      for (const r of rows.slice(start)) { const it = rowToItem(r, lk.name); if (it) items.push(it); }
    } catch (e) {
      console.error("read sheet failed", lk.name, e);
      toast(`Couldn't read "${lk.name}" sheet. Is it still shared with you?`);
    }
  }
}
async function writeLockerSheet(lockerName) {
  const lk = state.lockers.find((l) => l.name === lockerName);
  if (!lk || !lk.sheetId) return;
  const rows = items.filter((i) => i.locker === lockerName).map(itemToRow);
  await sheetWrite(lk.sheetId, [HEADER, ...rows]);
}

// ============================================================
//  Sign in / out
// ============================================================
async function signIn() {
  try {
    setSync("Connecting to Google…");
    await getToken();
    await loadData();
    setSync("Reading your boxes…");
    await loadAllItems();
    setSync("");
    $("auth-screen").hidden = true;
    startPinFlow();
  } catch (e) {
    console.error(e);
    setSync("");
    const detail = (e && (e.error || e.message)) ? String(e.error || e.message) : "unknown error";
    const w = $("config-warning");
    w.hidden = false;
    w.textContent = "Sign-in failed: " + detail + " — see SETUP.md.";
    toast("Sign-in failed: " + detail);
  }
}
function signOut() {
  if (accessToken && window.google) { try { google.accounts.oauth2.revoke(accessToken, () => {}); } catch (_) {} }
  accessToken = null; tokenExpiry = 0;
  state = { security: null, users: [], lockers: [] };
  items = []; sheetTitleCache.clear();
  imgCache.forEach((u) => { if (u.startsWith("blob:")) URL.revokeObjectURL(u); }); imgCache.clear();
  folderId = dataFileId = null;
  $("app-screen").hidden = true; $("pin-screen").hidden = true; $("auth-screen").hidden = false;
}

// ============================================================
//  PIN lock
// ============================================================
async function sha256Hex(str) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(str));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
function randomSalt() { return [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join(""); }

function startPinFlow() {
  pinBuffer = ""; pinFirstEntry = "";
  pinMode = state.security ? "enter" : "create";
  $("pin-screen").hidden = false; $("app-screen").hidden = true;
  $("pin-forgot").hidden = pinMode !== "enter";
  renderPinScreen();
}
function renderPinScreen() {
  const titles = { enter: ["Local Phone Validation PIN", "Enter your 6-digit code to open the app."],
                   reset: ["Enter current PIN", "Verify your current PIN to set a new one."],
                   create: ["Create a PIN", "Choose a 6-digit code to lock the app."],
                   confirm: ["Confirm your PIN", "Re-enter the same 6 digits."] };
  $("pin-title").textContent = titles[pinMode][0];
  $("pin-sub").textContent = titles[pinMode][1];
  $("pin-error").hidden = true;
  updatePinDots();
}
function updatePinDots() {
  [...$("pin-dots").children].forEach((d, i) => d.classList.toggle("filled", i < pinBuffer.length));
}
function pinKey(k) {
  if (k === "back") { pinBuffer = pinBuffer.slice(0, -1); updatePinDots(); return; }
  if (k === "reset") { pinBuffer = ""; updatePinDots(); return; }
  if (pinBuffer.length >= 6) return;
  pinBuffer += k; updatePinDots();
  if (pinBuffer.length === 6) setTimeout(submitPin, 120);
}
async function submitPin() {
  const entry = pinBuffer; pinBuffer = "";
  if (pinMode === "enter") {
    const ok = state.security && (await sha256Hex(state.security.salt + entry)) === state.security.hash;
    if (ok) return enterApp();
    $("pin-error").hidden = false; updatePinDots();
  } else if (pinMode === "reset") {
    const ok = state.security && (await sha256Hex(state.security.salt + entry)) === state.security.hash;
    if (ok) { pinMode = "create"; pinFirstEntry = ""; renderPinScreen(); }
    else { $("pin-error").hidden = false; $("pin-error").textContent = "Incorrect current PIN."; updatePinDots(); }
  } else if (pinMode === "create") {
    pinFirstEntry = entry; pinMode = "confirm"; renderPinScreen();
  } else if (pinMode === "confirm") {
    if (entry === pinFirstEntry) {
      const salt = randomSalt();
      state.security = { salt, hash: await sha256Hex(salt + entry) };
      try { await saveData(); } catch (_) {}
      enterApp();
    } else { pinMode = "create"; pinFirstEntry = ""; renderPinScreen(); $("pin-error").hidden = false; $("pin-error").textContent = "PINs didn't match. Start again."; }
  }
}
function resetPin() {
  pinBuffer = ""; pinFirstEntry = "";
  // require the current PIN before allowing a new one
  pinMode = state.security ? "reset" : "create";
  $("pin-forgot").hidden = true; renderPinScreen();
}
function lockApp() { $("app-screen").hidden = true; startPinFlow(); }

function enterApp() {
  $("pin-screen").hidden = true; $("app-screen").hidden = false;
  $("pin-error").textContent = "Incorrect PIN. Try again.";
  showView("home");
}

// ============================================================
//  Navigation / router
// ============================================================
const VIEWS = ["home", "configure", "access", "locker", "report"];
function showView(name) {
  currentView = name;
  VIEWS.forEach((v) => { const el = $("view-" + v); if (el) el.hidden = v !== name; });
  const titles = { home: "My Locker Tracker", configure: "Configure", access: "Access Safe Deposit Box", locker: currentLocker || "Safe Deposit Box", report: "PDF Report" };
  $("view-title").textContent = titles[name];
  $("back-btn").hidden = name === "home";
  refresh();
}
function goBack() {
  if (currentView === "locker") showView("access");
  else showView("home");
}
function refresh() {
  if (currentView === "home") renderHome();
  else if (currentView === "configure") renderConfigure();
  else if (currentView === "access") renderAccessLockers();
  else if (currentView === "locker") renderLockerView();
  else if (currentView === "report") renderReport();
}

// ============================================================
//  Home
// ============================================================
function renderHome() {
  const total = items.length;
  const inCt = items.filter((i) => i.status === "In box").length;
  const lk = state.lockers.length;
  $("home-summary").textContent = lk
    ? `${total} items · ${inCt} in box · ${total - inCt} taken out · ${lk} box${lk !== 1 ? "es" : ""}`
    : "No boxes yet — open Configure ▸ Safe Deposit Boxes to add your first one.";
}

// ============================================================
//  Configure (Users / Lockers / Items)
// ============================================================
let configTab = "lockers";
function renderConfigure() {
  document.querySelectorAll(".tab").forEach((t) => t.classList.toggle("active", t.dataset.tab === configTab));
  $("tab-users").hidden = configTab !== "users";
  $("tab-lockers").hidden = configTab !== "lockers";
  $("tab-items").hidden = configTab !== "items";
  if (configTab === "users") renderUsers();
  else if (configTab === "lockers") renderLockers();
  else renderConfigItems();
}

function renderUsers() {
  $("users-count").textContent = `${state.users.length} user${state.users.length !== 1 ? "s" : ""}`;
  const box = $("users-list"); box.innerHTML = "";
  state.users.forEach((u) => {
    const row = document.createElement("div"); row.className = "row"; row.onclick = () => openUserDialog(u.id);
    row.innerHTML = `<div class="row-main"><span class="row-title">${esc(u.name)}</span><span class="row-sub">${esc(u.email)}${u.phone ? " · " + esc(u.phone) : ""}</span></div><span class="row-badge">${esc(u.role || "")}</span>`;
    box.appendChild(row);
  });
  if (!state.users.length) box.innerHTML = `<p class="muted small">No users yet. Add the family members you'll share Safe Deposit Boxes with, so you can pick them quickly when sharing.</p>`;
}

function renderLockers() {
  $("lockers-count").textContent = `${state.lockers.length} Safe Deposit Box${state.lockers.length !== 1 ? "es" : ""}`;
  const box = $("lockers-list"); box.innerHTML = "";
  state.lockers.forEach((lk) => {
    const count = items.filter((i) => i.locker === lk.name).length;
    const row = document.createElement("div"); row.className = "row"; row.onclick = () => openLockerDialog(lk.name);
    row.innerHTML = `<div class="row-main"><span class="row-title">${esc(lk.name)}</span><span class="row-sub">${lk.address ? esc(lk.address) + " · " : ""}${count} item${count !== 1 ? "s" : ""}${lk.sheetId ? "" : " · no sheet yet"}</span></div><span class="row-badge">Edit</span>`;
    box.appendChild(row);
  });
  if (!state.lockers.length) box.innerHTML = `<p class="muted small">No Safe Deposit Boxes yet. Add one, e.g. "Truist Bank" — the app creates a Google Sheet for it.</p>`;
}

function renderConfigItems() {
  fillLockerFilter($("cfg-locker-filter"));
  const lf = $("cfg-locker-filter").value, sf = $("cfg-status-filter").value;
  renderItemsInto($("cfg-items-grid"), filterItems(lf, sf));
}

// ============================================================
//  Access Locker
// ============================================================
function renderAccessLockers() {
  const box = $("access-lockers"); box.innerHTML = "";
  if (!state.lockers.length) { box.innerHTML = `<p class="muted">No Safe Deposit Boxes yet. Add one in Configure ▸ Safe Deposit Boxes.</p>`; return; }
  state.lockers.forEach((lk) => {
    const list = items.filter((i) => i.locker === lk.name);
    const inCt = list.filter((i) => i.status === "In box").length;
    const card = document.createElement("div"); card.className = "locker-card"; card.onclick = () => { currentLocker = lk.name; showView("locker"); };
    card.innerHTML = `<div class="lk-name">🗄️ ${esc(lk.name)}</div>${lk.address ? `<div class="lk-addr">${esc(lk.address)}</div>` : ""}<div class="lk-meta">${list.length} items · ${inCt} in box · ${list.length - inCt} taken out</div>`;
    box.appendChild(card);
  });
}

function renderLockerView() {
  $("view-title").textContent = currentLocker || "Safe Deposit Box";
  const lk = state.lockers.find((l) => l.name === currentLocker);
  const openBtn = $("open-sheet-btn");
  if (lk && lk.sheetId) { openBtn.hidden = false; openBtn.href = lk.sheetUrl || sheetEditUrl(lk.sheetId); }
  else openBtn.hidden = true;
  const sf = $("locker-status-filter").value;
  let list = items.filter((i) => i.locker === currentLocker);
  if (sf !== "__all__") list = list.filter((i) => i.status === sf);
  $("locker-empty").hidden = list.length !== 0;
  renderItemsInto($("locker-items-grid"), list);
}

// ============================================================
//  Shared item rendering
// ============================================================
function driveIdFromUrl(u) {
  const m = u.match(/\/d\/([a-zA-Z0-9_-]{20,})/) || u.match(/[?&]id=([a-zA-Z0-9_-]{20,})/) || u.match(/\/file\/d\/([a-zA-Z0-9_-]{20,})/);
  return m ? m[1] : "";
}
const imgCache = new Map();  // photo key -> displayable src (objectURL or direct URL)
// Resolve any stored photo (Drive link/id or direct URL) to something an <img> can show.
// For Drive files the app owns, fetch the bytes with our token (works even when private).
async function resolvePhotoSrc(photo) {
  if (!photo) return "";
  if (imgCache.has(photo)) return imgCache.get(photo);
  // direct image URL
  if (/^https?:\/\/.+\.(png|jpe?g|gif|webp|bmp|svg)(\?|#|$)/i.test(photo)) { imgCache.set(photo, photo); return photo; }
  const id = driveIdFromUrl(photo) || (/^[a-zA-Z0-9_-]{25,}$/.test(photo) ? photo : "");
  if (id) {
    try {
      const res = await apiFetch(`${API}/files/${id}?alt=media`);
      const url = URL.createObjectURL(await res.blob());
      imgCache.set(photo, url);
      return url;
    } catch (_) {
      const t = `https://drive.google.com/thumbnail?id=${id}&sz=w400`;  // fallback for links we don't own
      imgCache.set(photo, t);
      return t;
    }
  }
  return "";
}
function renderItemsInto(grid, list) {
  grid.innerHTML = "";
  list.sort((a, b) => (a.locker || "").localeCompare(b.locker || "", undefined, { numeric: true }) || a.name.localeCompare(b.name));
  for (const it of list) {
    const inL = it.status === "In box";
    const dl = inL ? (it.insideDate ? `Placed: ${it.insideDate}` : "") : (it.outsideDate ? `Taken out: ${it.outsideDate}` : "");
    const card = document.createElement("div"); card.className = "item-card"; card.onclick = () => openItemDialog(it.id);
    const photoLink = it.photo && /^https?:\/\//i.test(it.photo)
      ? `<a class="item-photo" href="${esc(it.photo)}" target="_blank" rel="noopener" onclick="event.stopPropagation()">📷</a>` : "";
    card.innerHTML = `
      <div class="item-thumb">💍</div>
      <div class="item-body">
        <p class="item-name">${esc(it.name)} ${photoLink}</p>
        <div class="item-meta"><span>${esc(it.locker || "—")}</span><span class="badge ${inL ? "in" : "out"}">${inL ? "In box" : "Taken out"}</span></div>
        ${dl ? `<div class="item-date">${esc(dl)}</div>` : ""}
      </div>`;
    grid.appendChild(card);
    if (it.photo) {
      const thumbEl = card.querySelector(".item-thumb");
      resolvePhotoSrc(it.photo).then((src) => {
        if (!src) return;
        const img = new Image(); img.alt = ""; img.loading = "lazy";
        img.onload = () => { thumbEl.textContent = ""; thumbEl.appendChild(img); };
        img.src = src;
      }).catch(() => {});
    }
  }
}

// ============================================================
//  Item dialog
// ============================================================
let pendingPhotoFile = null;
function fillBoxSelect(selectedName) {
  const sel = $("f-locker");
  const names = state.lockers.map((l) => l.name);
  sel.innerHTML = names.length
    ? names.map((n) => `<option value="${esc(n)}">${esc(n)}</option>`).join("")
    : `<option value="">(add a Safe Deposit Box first)</option>`;
  if (selectedName && names.includes(selectedName)) sel.value = selectedName;
}
function fillItemNameOptions(box) {
  const dl = $("item-name-options");
  const names = [...new Set(items.filter((i) => i.locker === box).map((i) => i.name))];
  dl.innerHTML = names.map((n) => `<option value="${esc(n)}">`).join("");
}
function openItemDialog(id, defaultLocker) {
  editingId = id || null;
  const it = id ? items.find((x) => x.id === id) : null;
  $("dialog-title").textContent = it ? "Edit item" : "Add item";
  $("f-name").value = it ? it.name : "";
  fillBoxSelect(it ? it.locker : (defaultLocker || currentLocker || (state.lockers[0] && state.lockers[0].name) || ""));
  fillItemNameOptions($("f-locker").value);
  $("f-notes").value = it ? (it.notes || "") : "";
  $("f-photo-link").value = it ? (it.photo || "") : "";
  // action: existing taken-out -> "take"; existing in-box -> "place"; new item -> "new"
  $("f-status").value = it ? (it.status === "Taken out" ? "take" : "place") : "new";
  pendingPhotoFile = null;
  $("f-photo-file").value = "";
  showDialogPhotoPreview(it ? it.photo : "");
  togglePhotoSection();
  $("delete-item-btn").hidden = !it;
  updateDateHint();
  $("item-dialog").showModal();
}
function togglePhotoSection() {
  // Photo options appear only for "New Item to list"
  $("photo-section").hidden = $("f-status").value !== "new";
}
function showDialogPhotoPreview(photo) {
  const img = $("photo-preview-img"), box = $("photo-preview");
  if (!photo) { box.hidden = true; img.removeAttribute("src"); return; }
  resolvePhotoSrc(photo).then((src) => {
    if (!src) { box.hidden = true; return; }
    img.onerror = () => { box.hidden = true; };
    img.src = src; box.hidden = false;
  }).catch(() => { box.hidden = true; });
}
function setPendingPhoto(fileOrBlob, objectUrl) {
  pendingPhotoFile = fileOrBlob;
  const img = $("photo-preview-img");
  img.onerror = null;
  img.src = objectUrl || URL.createObjectURL(fileOrBlob);
  $("photo-preview").hidden = false;
}
// ---- in-app camera (getUserMedia) ----
let camStream = null, itemDialogWasOpen = false;
async function openCamera() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    return toast("This browser can't open the camera. Use Choose a Local File instead.");
  }
  // bring the camera fully to the front: close the item dialog first, then
  // open the camera as the only modal so the permission prompt shows on top.
  itemDialogWasOpen = $("item-dialog").open;
  if (itemDialogWasOpen) $("item-dialog").close();
  $("camera-dialog").showModal();
  try {
    camStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment" }, audio: false });
    $("cam-video").srcObject = camStream;
  } catch (err) {
    console.error(err);
    closeCamera();
    toast("Camera permission denied or no camera found. Use Choose a Local File instead.");
  }
}
function closeCamera() {
  if (camStream) { camStream.getTracks().forEach((t) => t.stop()); camStream = null; }
  $("cam-video").srcObject = null;
  if ($("camera-dialog").open) $("camera-dialog").close();
  if (itemDialogWasOpen) { itemDialogWasOpen = false; if (!$("item-dialog").open) $("item-dialog").showModal(); }
}
function capturePhoto() {
  const v = $("cam-video"), c = $("cam-canvas");
  c.width = v.videoWidth || 640; c.height = v.videoHeight || 480;
  c.getContext("2d").drawImage(v, 0, 0, c.width, c.height);
  c.toBlob((blob) => {
    if (!blob) return toast("Couldn't capture the photo.");
    const file = new File([blob], `photo-${Date.now()}.jpg`, { type: "image/jpeg" });
    setPendingPhoto(file, URL.createObjectURL(blob));
    closeCamera();
  }, "image/jpeg", 0.9);
}
function updateDateHint() {
  const a = $("f-status").value;
  const msg = a === "take"
    ? `Taken-out date will be set to today (${today()}).`
    : `In-box (placed) date will be set to today (${today()}).`;
  $("date-hint").textContent = msg;
}
function lockerBySheet(name) { return state.lockers.find((l) => l.name === name); }

function findExistingItem(box, name) {
  const key = name.trim().toLowerCase();
  return items.find((i) => i.locker === box && i.name.trim().toLowerCase() === key) || null;
}
function maybeWarnAlready() {
  const a = $("f-status").value;
  const t = editingId ? items.find((x) => x.id === editingId) : findExistingItem($("f-locker").value.trim(), $("f-name").value.trim());
  if (!t) return;
  if (a === "take" && t.status === "Taken out") {
    alert(`"${t.name}" was already taken out on ${t.outsideDate || "an earlier date"}.`);
  } else if (a === "place" && t.status === "In box") {
    alert(`This item is already placed in${t.insideDate ? " (since " + t.insideDate + ")" : ""}.`);
  }
}
function addPhotoByLink() {
  const u = prompt("Paste a photo link (Google Drive share link or direct image URL):", $("f-photo-link").value || "");
  if (u === null) return;
  const url = u.trim();
  $("f-photo-link").value = url;
  pendingPhotoFile = null;
  showDialogPhotoPreview(url);
}
async function saveItem(e) {
  e.preventDefault();
  const name = $("f-name").value.trim(), locker = $("f-locker").value.trim();
  if (!name || !locker) return toast("Pick a Safe Deposit Box and enter an item name.");
  if (!lockerBySheet(locker) || !lockerBySheet(locker).sheetId) {
    return toast(`Create the Safe Deposit Box "${locker}" first (Configure ▸ Safe Deposit Boxes) so it has a Google Sheet.`);
  }
  const action = $("f-status").value;                 // place | take | new
  const status = action === "take" ? "Taken out" : "In box";
  const notes = $("f-notes").value.trim();

  // one row per item: Placing in / Taking out act on the existing item;
  // only "New Item to list" creates a new row.
  let target = editingId ? items.find((x) => x.id === editingId) : null;
  if (!target && action !== "new") target = findExistingItem(locker, name);

  // pop up if the item is already in that state
  if (action === "take" && target && target.status === "Taken out") {
    if (!confirm(`"${target.name}" was already taken out on ${target.outsideDate || "an earlier date"}.\n\nUpdate the taken-out date to today anyway?`)) return;
  }
  if (action === "place" && target && target.status === "In box") {
    if (!confirm(`This item is already placed in${target.insideDate ? " (since " + target.insideDate + ")" : ""}.\n\nUpdate the placed-in date to today anyway?`)) return;
  }

  const btn = $("item-form").querySelector('button[type=submit]'); btn.disabled = true; btn.textContent = "Saving…";
  const touched = new Set();
  try {
    let photo = $("f-photo-link").value.trim();
    if (pendingPhotoFile) { setSync("Uploading photo…"); const lk = lockerBySheet(locker); photo = await uploadPhoto(pendingPhotoFile, lk && lk.folderId); setSync(""); }
    if (target) {
      const oldLocker = target.locker;
      target.name = name; target.locker = locker; target.status = status; target.notes = notes;
      if (photo) target.photo = photo;
      if (action === "take") target.outsideDate = today(); else target.insideDate = today();
      touched.add(locker); if (oldLocker !== locker) touched.add(oldLocker);
    } else {
      items.push({ id: "it_" + Math.random().toString(36).slice(2, 10), name, locker, status, notes, photo,
        insideDate: action === "take" ? "" : today(), outsideDate: action === "take" ? today() : "" });
      touched.add(locker);
    }
    for (const lkName of touched) await writeLockerSheet(lkName);
    $("item-dialog").close(); refresh(); toast("Saved to the Google Sheet");
  } catch (err) { console.error(err); setSync(""); toast("Could not save to the sheet. Check your connection / access."); }
  finally { btn.disabled = false; btn.textContent = "Save"; }
}
async function uploadPhoto(file, parentId) {
  if (!parentId) { await ensureFolder(); parentId = folderId; }
  const id = await createFileMeta({ name: `photo-${Date.now()}-${file.name || "img.jpg"}`, parents: [parentId], mimeType: file.type || "image/jpeg" });
  await uploadMedia(id, file, file.type || "image/jpeg");
  return `https://drive.google.com/file/d/${id}/view`;
}
async function deleteItem() {
  if (!editingId || !confirm("Delete this item from the sheet?")) return;
  const it = items.find((x) => x.id === editingId); if (!it) return;
  const locker = it.locker;
  items = items.filter((x) => x.id !== editingId);
  try { await writeLockerSheet(locker); $("item-dialog").close(); refresh(); toast("Deleted"); }
  catch (err) { console.error(err); toast("Could not update the sheet."); }
}

// ============================================================
//  User dialog (address book for quick sharing)
// ============================================================
function openUserDialog(id) {
  editingUserId = id || null;
  const u = id ? state.users.find((x) => x.id === id) : null;
  $("user-dialog-title").textContent = u ? "Edit user" : "Add user";
  $("u-name").value = u ? u.name : ""; $("u-email").value = u ? u.email : ""; $("u-phone").value = u ? (u.phone || "") : ""; $("u-role").value = u ? (u.role || "Viewer") : "Viewer";
  $("delete-user-btn").hidden = !u;
  $("user-dialog").showModal();
}
async function saveUser(e) {
  e.preventDefault();
  const name = $("u-name").value.trim(), email = $("u-email").value.trim(), phone = $("u-phone").value.trim(), role = $("u-role").value;
  if (!name || !email) return;
  if (editingUserId) { const u = state.users.find((x) => x.id === editingUserId); Object.assign(u, { name, email, phone, role }); }
  else state.users.push({ id: "u_" + Date.now(), name, email, phone, role });
  await saveData(); $("user-dialog").close(); renderUsers(); toast("Saved");
}
async function deleteUser() {
  if (!editingUserId) return;
  state.users = state.users.filter((x) => x.id !== editingUserId);
  await saveData(); $("user-dialog").close(); renderUsers(); toast("Removed");
}

// ============================================================
//  Locker dialog (create / link Sheet, share, rename, delete)
// ============================================================
function openLockerDialog(name) {
  editingLockerName = name || null;
  const lk = name ? state.lockers.find((l) => l.name === name) : null;
  $("locker-dialog-title").textContent = name ? "Edit Safe Deposit Box" : "Add Safe Deposit Box";
  $("l-name").value = name || "";
  $("l-address").value = lk ? (lk.address || "") : "";
  // add-mode source options
  $("l-create-opts").hidden = !!lk;
  [...document.getElementsByName("l-source")].forEach((r) => (r.checked = r.value === "new"));
  $("l-url").hidden = true; $("l-url").value = "";
  // manage-mode (existing locker with a sheet)
  const manage = $("l-manage");
  if (lk && lk.sheetId) {
    manage.hidden = false;
    $("l-open").href = lk.sheetUrl || sheetEditUrl(lk.sheetId);
    $("l-share-email").value = ""; fillShareUserList();
    renderShareList(lk);
  } else { manage.hidden = true; }
  $("delete-locker-btn").hidden = !name;
  $("locker-dialog").showModal();
}
function fillShareUserList() {
  const dl = $("share-user-options");
  if (dl) dl.innerHTML = state.users.map((u) => `<option value="${esc(u.email)}">${esc(u.name)}</option>`).join("");
}
function shareTargetId(lk) { return lk.folderId || lk.sheetId; }  // share the whole folder when we have one
async function renderShareList(lk) {
  const box = $("l-share-list"); box.innerHTML = `<p class="muted small">Loading who has access…</p>`;
  const perms = await listPermissions(shareTargetId(lk));
  box.innerHTML = "";
  const others = perms.filter((p) => p.role !== "owner");
  if (!others.length) { box.innerHTML = `<p class="muted small">Not shared with anyone yet.</p>`; return; }
  others.forEach((p) => {
    const row = document.createElement("div"); row.className = "row";
    row.innerHTML = `<div class="row-main"><span class="row-title">${esc(p.emailAddress || p.displayName || "user")}</span><span class="row-sub">${p.role === "writer" ? "Can edit" : "View only"}</span></div><button class="btn btn-ghost btn-sm" type="button">Remove</button>`;
    row.querySelector("button").onclick = async () => {
      if (!confirm(`Stop sharing "${lk.name}" with ${p.emailAddress}?`)) return;
      try { await unsharePermission(shareTargetId(lk), p.id); renderShareList(lk); toast("Access removed"); }
      catch (_) { toast("Couldn't remove access (is this one you created in the app?)."); }
    };
    box.appendChild(row);
  });
}
async function shareLocker() {
  const lk = state.lockers.find((l) => l.name === editingLockerName); if (!lk || !shareTargetId(lk)) return;
  const email = $("l-share-email").value.trim(); const role = $("l-share-role").value;
  if (!email) return;
  const btn = $("l-share-btn"); btn.disabled = true; btn.textContent = "Sharing…";
  try {
    await shareFile(shareTargetId(lk), email, role);   // sharing the folder shares its sheet + photos
    $("l-share-email").value = ""; renderShareList(lk);
    toast(`Shared "${lk.name}" with ${email}`);
  } catch (err) { console.error(err); toast("Couldn't share. You can only share boxes you created in the app."); }
  finally { btn.disabled = false; btn.textContent = "Share"; }
}
async function saveLocker(e) {
  e.preventDefault();
  const newName = $("l-name").value.trim(); if (!newName) return;
  const address = $("l-address").value.trim();
  const btn = $("locker-form").querySelector('button[type=submit]'); btn.disabled = true; btn.textContent = "Saving…";
  try {
    if (editingLockerName) {
      // rename / update address
      const lk = state.lockers.find((l) => l.name === editingLockerName);
      if (lk && newName !== editingLockerName && state.lockers.some((l) => l.name === newName)) { toast("A Safe Deposit Box with that name already exists."); return; }
      if (lk) {
        if (newName !== editingLockerName) {
          items.forEach((it) => { if (it.locker === editingLockerName) it.locker = newName; });
          lk.name = newName;
          if (lk.sheetId) { try { await apiFetch(`${API}/files/${lk.sheetId}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: newName }) }); } catch (_) {} }
        }
        lk.address = address;
        await saveData();
      }
    } else {
      if (state.lockers.some((l) => l.name === newName)) { toast("A Safe Deposit Box with that name already exists."); return; }
      const source = [...document.getElementsByName("l-source")].find((r) => r.checked).value;
      let sheetId = "", sheetUrl = "", boxFolderId = "";
      setSync("Setting up the Google Sheet…");
      if (source === "link") {
        sheetId = parseSheetId($("l-url").value);
        if (!sheetId) { toast("That doesn't look like a Google Sheet URL."); setSync(""); return; }
        sheetUrl = sheetEditUrl(sheetId);
        // make sure we can read it; seed a header if it's empty
        const rows = await sheetRead(sheetId).catch(() => { throw new Error("no access"); });
        if (!rows.length) await sheetWrite(sheetId, [HEADER]);
      } else {
        await ensureFolder();
        // one folder per box: Safe-Deposit-Box-<name>-<year>, holding the sheet + photos
        const yr = new Date().getFullYear();
        const safe = newName.replace(/[\\/:*?"<>|]+/g, "").replace(/\s+/g, "_");
        boxFolderId = await createFileMeta({ name: `Safe-Deposit-Box-${safe}-${yr}`, mimeType: "application/vnd.google-apps.folder", parents: [folderId] });
        sheetId = await createFileMeta({ name: newName, mimeType: SHEET_MIME, parents: [boxFolderId] });
        sheetTitleCache.set(sheetId, "Sheet1");
        sheetUrl = sheetEditUrl(sheetId);
        await sheetWrite(sheetId, [HEADER]);
      }
      state.lockers.push({ name: newName, sheetId, sheetUrl, address, folderId: boxFolderId });
      await saveData();
      // load any rows from a linked sheet
      const lk = state.lockers.find((l) => l.name === newName);
      try { const rows = await sheetRead(lk.sheetId); const start = rows[0] && (rows[0][0] || "").toString().toLowerCase() === "item" ? 1 : 0; for (const r of rows.slice(start)) { const it = rowToItem(r, newName); if (it) items.push(it); } } catch (_) {}
      setSync("");
    }
    $("locker-dialog").close(); refresh(); toast("Saved");
  } catch (err) {
    console.error(err); setSync("");
    toast(err.message === "no access" ? "Can't open that sheet — make sure it's shared with this Google account." : "Couldn't save the Safe Deposit Box.");
  } finally { btn.disabled = false; btn.textContent = "Save"; }
}
async function deleteLocker() {
  if (!editingLockerName) return;
  const count = items.filter((i) => i.locker === editingLockerName).length;
  const msg = `Remove Safe Deposit Box "${editingLockerName}" from the app?\n\nIts Google Sheet (with ${count} item${count !== 1 ? "s" : ""}) stays in your Drive — this only removes it from the app. Delete the Sheet in Google Drive if you want it gone for good.`;
  if (!confirm(msg)) return;
  items = items.filter((i) => i.locker !== editingLockerName);
  state.lockers = state.lockers.filter((l) => l.name !== editingLockerName);
  await saveData(); $("locker-dialog").close(); refresh(); toast("Safe Deposit Box removed from app");
}

// ============================================================
//  PDF report
// ============================================================
function renderReport() {
  fillLockerFilter($("report-scope"));
  const scope = $("report-scope").value, sf = $("report-status").value;
  const names = (scope === "__all__" ? state.lockers.map((l) => l.name) : [scope]);
  const out = $("report-output");
  const now = new Date();
  let html = `<h2>Safe Deposit Box Inventory Report</h2><div class="report-meta">Generated ${now.toLocaleDateString()} ${now.toLocaleTimeString()} · ${scope === "__all__" ? "All boxes" : esc(scope)} · ${sf === "__all__" ? "All items" : esc(sf)}</div>`;
  let grand = 0;
  for (const n of names) {
    let list = items.filter((i) => i.locker === n);
    if (sf !== "__all__") list = list.filter((i) => i.status === sf);
    if (!list.length) continue;
    list.sort((a, b) => a.name.localeCompare(b.name));
    grand += list.length;
    html += `<div class="report-locker">${esc(n)} — ${list.length} item${list.length !== 1 ? "s" : ""}</div>`;
    html += `<table class="report-table"><thead><tr><th>#</th><th>Item</th><th>Status</th><th>Placed</th><th>Taken out</th><th>Notes</th></tr></thead><tbody>`;
    list.forEach((it, i) => {
      const inL = it.status === "In box";
      html += `<tr><td>${i + 1}</td><td>${esc(it.name)}</td><td class="${inL ? "r-in" : "r-out"}">${inL ? "In box" : "Taken out"}</td><td>${esc(it.insideDate || "")}</td><td>${esc(it.outsideDate || "")}</td><td>${esc(it.notes || "")}</td></tr>`;
    });
    html += `</tbody></table>`;
  }
  if (!grand) html += `<p class="muted">No items match this selection.</p>`;
  else html += `<p class="report-meta" style="margin-top:16px">Total: ${grand} item${grand !== 1 ? "s" : ""}</p>`;
  out.innerHTML = html;
}

// ============================================================
//  Import from JSON → writes into a locker's Sheet
// ============================================================
async function importFromFile(e) {
  const file = e.target.files[0]; e.target.value = ""; if (!file) return;
  let parsed; try { parsed = JSON.parse(await file.text()); } catch (_) { return toast("That file isn't valid JSON."); }
  const incoming = Array.isArray(parsed) ? parsed : (parsed.items || []);
  if (!incoming.length) return toast("No items found in that file.");
  let target = ($("cfg-locker-filter").value !== "__all__" ? $("cfg-locker-filter").value : "") || (incoming[0].locker || "");
  target = (prompt("Import into which Safe Deposit Box? (must already exist in Configure ▸ Safe Deposit Boxes)", target) || "").trim();
  if (!target) return;
  const lk = lockerBySheet(target);
  if (!lk || !lk.sheetId) return toast(`Create the Safe Deposit Box "${target}" first so it has a Google Sheet.`);
  if (!confirm(`Import ${incoming.length} item(s) into "${target}"? Duplicates (same name) are skipped.`)) return;
  const seen = new Set(items.filter((i) => i.locker === target).map((i) => i.name.toLowerCase()));
  let added = 0;
  for (const raw of incoming) {
    const name = (raw.name || "").trim(); if (!name) continue;
    const key = name.toLowerCase(); if (seen.has(key)) continue; seen.add(key);
    items.push({ id: "it_" + Math.random().toString(36).slice(2, 10), name, locker: target,
      status: raw.status === "Taken out" ? "Taken out" : "In box", notes: (raw.notes || "").trim(),
      insideDate: raw.insideDate || "", outsideDate: raw.outsideDate || "", photo: raw.photo || raw.detail || "" });
    added++;
  }
  try { setSync("Writing to the sheet…"); await writeLockerSheet(target); setSync(""); refresh(); toast(`Imported ${added} item(s)${added < incoming.length ? ` (${incoming.length - added} skipped)` : ""}.`); }
  catch (err) { console.error(err); setSync(""); toast("Couldn't write to the sheet."); }
}

// ============================================================
//  Helpers
// ============================================================
function filterItems(lf, sf) {
  let list = items.slice();
  if (lf && lf !== "__all__") list = list.filter((i) => i.locker === lf);
  if (sf && sf !== "__all__") list = list.filter((i) => i.status === sf);
  return list;
}
function fillLockerFilter(sel) {
  const prev = sel.value, names = state.lockers.map((l) => l.name);
  sel.innerHTML = '<option value="__all__">All boxes</option>' + names.map((l) => `<option value="${esc(l)}">${esc(l)}</option>`).join("");
  if ([...sel.options].some((o) => o.value === prev)) sel.value = prev;
}

function wireUi() {
  $("signin-btn").onclick = signIn;
  $("signout-btn").onclick = signOut;
  $("lock-btn").onclick = lockApp;
  $("back-btn").onclick = goBack;
  $("pin-forgot").onclick = resetPin;
  document.querySelectorAll("#keypad button").forEach((b) => (b.onclick = () => pinKey(b.dataset.k)));
  document.addEventListener("keydown", (e) => {
    if ($("pin-screen").hidden) return;
    if (/^[0-9]$/.test(e.key)) pinKey(e.key);
    else if (e.key === "Backspace") pinKey("back");
  });
  document.querySelectorAll(".home-tile").forEach((t) => (t.onclick = () => showView(t.dataset.go)));
  document.querySelectorAll(".tab").forEach((t) => (t.onclick = () => { configTab = t.dataset.tab; renderConfigure(); }));
  $("add-user-btn").onclick = () => openUserDialog(null);
  $("add-locker-btn").onclick = () => openLockerDialog(null);
  $("add-item-cfg-btn").onclick = () => openItemDialog(null, $("cfg-locker-filter").value !== "__all__" ? $("cfg-locker-filter").value : "");
  $("cfg-locker-filter").onchange = renderConfigItems;
  $("cfg-status-filter").onchange = renderConfigItems;
  $("import-btn").onclick = () => $("import-file").click();
  $("import-file").onchange = importFromFile;
  $("locker-status-filter").onchange = renderLockerView;
  $("add-item-access-btn").onclick = () => openItemDialog(null, currentLocker);
  $("report-scope").onchange = renderReport;
  $("report-status").onchange = renderReport;
  $("print-btn").onclick = () => window.print();
  // item dialog
  $("item-form").onsubmit = saveItem;
  $("cancel-btn").onclick = () => $("item-dialog").close();
  $("delete-item-btn").onclick = deleteItem;
  $("f-status").onchange = () => { updateDateHint(); maybeWarnAlready(); togglePhotoSection(); };
  $("f-name").onchange = maybeWarnAlready;
  $("f-locker").onchange = () => { fillItemNameOptions($("f-locker").value); maybeWarnAlready(); };
  $("choose-file-btn").onclick = () => $("f-photo-file").click();
  $("take-photo-btn").onclick = openCamera;   // asks camera permission at this moment
  $("add-link-btn").onclick = addPhotoByLink;
  $("f-photo-file").onchange = (e) => {
    const f = e.target.files[0]; if (!f) return;
    setPendingPhoto(f);
  };
  $("cam-capture").onclick = capturePhoto;
  $("cam-cancel").onclick = closeCamera;
  // user dialog
  $("user-form").onsubmit = saveUser;
  $("user-cancel-btn").onclick = () => $("user-dialog").close();
  $("delete-user-btn").onclick = deleteUser;
  // locker dialog
  $("locker-form").onsubmit = saveLocker;
  $("locker-cancel-btn").onclick = () => $("locker-dialog").close();
  $("delete-locker-btn").onclick = deleteLocker;
  $("l-share-btn").onclick = shareLocker;
  [...document.getElementsByName("l-source")].forEach((r) => (r.onchange = () => { $("l-url").hidden = r.value !== "link" ? true : !(r.checked); const link = [...document.getElementsByName("l-source")].find((x) => x.checked).value === "link"; $("l-url").hidden = !link; }));
}

function setSync(m) { $("sync-status").textContent = m; }
let toastTimer = null;
function toast(m) { const t = $("toast"); t.textContent = m; t.hidden = false; clearTimeout(toastTimer); toastTimer = setTimeout(() => (t.hidden = true), 2600); }
function today() { return new Date().toISOString().slice(0, 10); }
function esc(s) { return String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c])); }
function registerServiceWorker() { if ("serviceWorker" in navigator) navigator.serviceWorker.register("service-worker.js").catch(() => {}); }
