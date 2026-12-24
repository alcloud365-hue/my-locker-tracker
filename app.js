// ============================================================
//  Locker Tracker — privacy-first PWA
//  Data lives ONLY in the signed-in user's Google Drive
//  (drive.file scope). No server. Nothing leaves the account.
// ============================================================

const CFG = window.LOCKER_CONFIG || {};
const CLIENT_ID = CFG.GOOGLE_CLIENT_ID || "";
const FOLDER_NAME = CFG.APP_FOLDER_NAME || "Locker Tracker Data";
const DATA_FILE_NAME = CFG.DATA_FILE_NAME || "locker-tracker-data.json";
const SCOPES = "https://www.googleapis.com/auth/drive.file openid email profile";
const API = "https://www.googleapis.com/drive/v3";
const UPLOAD = "https://www.googleapis.com/upload/drive/v3";

// ---------- state ----------
let state = { security: null, users: [], lockers: [], items: [] };
let folderId = null, dataFileId = null;
let currentView = "home", currentLocker = null;
let editingId = null, editingUserId = null, editingLockerName = null;
let pendingPhoto = { file: null, remove: false };
const imageUrlCache = new Map();

// ---------- auth ----------
let tokenClient = null, accessToken = null, tokenExpiry = 0, authResolve = null, authReject = null;

// ---------- PIN ----------
let pinMode = "enter";      // 'enter' | 'create' | 'confirm'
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
//  Drive REST
// ============================================================
async function driveFetch(url, opts = {}, retry = true) {
  const token = await getToken();
  opts.headers = Object.assign({}, opts.headers, { Authorization: "Bearer " + token });
  const res = await fetch(url, opts);
  if (res.status === 401 && retry) { accessToken = null; return driveFetch(url, opts, false); }
  if (!res.ok) throw new Error(`Drive ${res.status}: ${(await res.text().catch(() => "")).slice(0, 180)}`);
  return res;
}
async function findFile(name, mimeType) {
  let q = `name='${name.replace(/'/g, "\\'")}' and trashed=false`;
  if (mimeType) q += ` and mimeType='${mimeType}'`;
  const res = await driveFetch(`${API}/files?q=${encodeURIComponent(q)}&spaces=drive&fields=files(id,name)`);
  const j = await res.json();
  return (j.files && j.files[0]) || null;
}
async function createFileMeta(meta) {
  const res = await driveFetch(`${API}/files?fields=id`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(meta) });
  return (await res.json()).id;
}
async function uploadMedia(id, body, type) {
  await driveFetch(`${UPLOAD}/files/${id}?uploadType=media`, { method: "PATCH", headers: { "Content-Type": type }, body });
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
    state = { security: null, users: [], lockers: [], items: [] };
    await saveData();
    return;
  }
  dataFileId = f.id;
  const res = await driveFetch(`${API}/files/${dataFileId}?alt=media`);
  const j = await res.json().catch(() => ({}));
  state = { security: j.security || null, users: j.users || [], lockers: j.lockers || [], items: j.items || [] };
}
async function saveData() { if (dataFileId) await uploadMedia(dataFileId, JSON.stringify(state), "application/json"); }
async function uploadImage(file) {
  await ensureFolder();
  const id = await createFileMeta({ name: `img-${Date.now()}-${file.name}`, parents: [folderId], mimeType: file.type || "image/jpeg" });
  await uploadMedia(id, file, file.type || "image/jpeg");
  return id;
}
async function deleteDriveFile(id) { try { await driveFetch(`${API}/files/${id}`, { method: "DELETE" }); } catch (_) {} }
async function getImageUrl(id) {
  if (imageUrlCache.has(id)) return imageUrlCache.get(id);
  const res = await driveFetch(`${API}/files/${id}?alt=media`);
  const url = URL.createObjectURL(await res.blob());
  imageUrlCache.set(id, url);
  return url;
}

// ============================================================
//  Sign in / out
// ============================================================
async function signIn() {
  try {
    setSync("Connecting to Google Drive…");
    await getToken();
    await loadData();
    setSync("");
    $("auth-screen").hidden = true;
    startPinFlow();
  } catch (e) { console.error(e); setSync(""); toast("Sign-in failed. See SETUP.md for first-run setup."); }
}
function signOut() {
  if (accessToken && window.google) { try { google.accounts.oauth2.revoke(accessToken, () => {}); } catch (_) {} }
  accessToken = null; tokenExpiry = 0;
  state = { security: null, users: [], lockers: [], items: [] };
  folderId = dataFileId = null;
  imageUrlCache.forEach((u) => URL.revokeObjectURL(u)); imageUrlCache.clear();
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
  const titles = { enter: ["Enter your PIN", "6-digit code to open the app."],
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
  if (!confirm("Reset your 6-digit PIN? You're already signed in with Google, so you'll just choose a new one.")) return;
  state.security = null; pinMode = "create"; pinFirstEntry = ""; pinBuffer = "";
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
  const titles = { home: "My Locker Tracker", configure: "Configure", access: "Access Locker", locker: currentLocker || "Locker", report: "PDF Report" };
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
  const total = state.items.length;
  const inCt = state.items.filter((i) => i.status === "In locker").length;
  const lk = allLockerNames().length;
  $("home-summary").textContent = total
    ? `${total} items · ${inCt} in locker · ${total - inCt} taken out · ${lk} locker${lk !== 1 ? "s" : ""}`
    : "No items yet — open Configure ▸ Items to add your first, or ⤓ Import.";
}

// ============================================================
//  Configure (Users / Lockers / Items)
// ============================================================
let configTab = "users";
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
    row.innerHTML = `<div class="row-main"><span class="row-title">${esc(u.name)}</span><span class="row-sub">${esc(u.email)}</span></div><span class="row-badge">${esc(u.role || "")}</span>`;
    box.appendChild(row);
  });
  if (!state.users.length) box.innerHTML = `<p class="muted small">No users yet. Add the family members who should have access.</p>`;
}

function renderLockers() {
  const names = allLockerNames();
  $("lockers-count").textContent = `${names.length} locker${names.length !== 1 ? "s" : ""}`;
  const box = $("lockers-list"); box.innerHTML = "";
  names.forEach((n) => {
    const count = state.items.filter((i) => i.locker === n).length;
    const row = document.createElement("div"); row.className = "row"; row.onclick = () => openLockerDialog(n);
    row.innerHTML = `<div class="row-main"><span class="row-title">${esc(n)}</span><span class="row-sub">${count} item${count !== 1 ? "s" : ""}</span></div><span class="row-badge">Edit</span>`;
    box.appendChild(row);
  });
  if (!names.length) box.innerHTML = `<p class="muted small">No lockers yet. Add one, e.g. "Truist Bank".</p>`;
}

function renderConfigItems() {
  fillLockerFilter($("cfg-locker-filter"));
  const lf = $("cfg-locker-filter").value, sf = $("cfg-status-filter").value;
  let items = filterItems(lf, sf);
  renderItemsInto($("cfg-items-grid"), items);
}

// ============================================================
//  Access Locker
// ============================================================
function renderAccessLockers() {
  const box = $("access-lockers"); box.innerHTML = "";
  const names = allLockerNames();
  if (!names.length) { box.innerHTML = `<p class="muted">No lockers yet. Add one in Configure ▸ Lockers.</p>`; return; }
  names.forEach((n) => {
    const items = state.items.filter((i) => i.locker === n);
    const inCt = items.filter((i) => i.status === "In locker").length;
    const card = document.createElement("div"); card.className = "locker-card"; card.onclick = () => { currentLocker = n; showView("locker"); };
    card.innerHTML = `<div class="lk-name">🗄️ ${esc(n)}</div><div class="lk-meta">${items.length} items · ${inCt} in locker · ${items.length - inCt} taken out</div>`;
    box.appendChild(card);
  });
}

function renderLockerView() {
  $("view-title").textContent = currentLocker || "Locker";
  const sf = $("locker-status-filter").value;
  let items = state.items.filter((i) => i.locker === currentLocker);
  if (sf !== "__all__") items = items.filter((i) => i.status === sf);
  $("locker-empty").hidden = items.length !== 0;
  renderItemsInto($("locker-items-grid"), items);
}

// ============================================================
//  Shared item rendering
// ============================================================
function renderItemsInto(grid, items) {
  grid.innerHTML = "";
  items.sort((a, b) => (a.locker || "").localeCompare(b.locker || "", undefined, { numeric: true }) || a.name.localeCompare(b.name));
  for (const it of items) {
    const inL = it.status === "In locker";
    const dl = inL ? (it.insideDate ? `Placed: ${it.insideDate}` : "") : (it.outsideDate ? `Taken out: ${it.outsideDate}` : "");
    const card = document.createElement("div"); card.className = "item-card"; card.onclick = () => openItemDialog(it.id);
    card.innerHTML = `
      <div class="item-thumb">${it.imageFileId ? "" : "💍"}</div>
      <div class="item-body">
        <p class="item-name">${esc(it.name)}</p>
        <div class="item-meta"><span>${esc(it.locker || "—")}</span><span class="badge ${inL ? "in" : "out"}">${inL ? "In locker" : "Taken out"}</span></div>
        ${dl ? `<div class="item-date">${esc(dl)}</div>` : ""}
      </div>`;
    grid.appendChild(card);
    if (it.imageFileId) {
      const thumb = card.querySelector(".item-thumb");
      getImageUrl(it.imageFileId).then((u) => { thumb.innerHTML = `<img src="${u}" alt="${esc(it.name)}" style="width:100%;height:100%;object-fit:cover" />`; }).catch(() => { thumb.textContent = "💍"; });
    }
  }
}

// ============================================================
//  Item dialog
// ============================================================
function openItemDialog(id, defaultLocker) {
  editingId = id || null;
  pendingPhoto = { file: null, remove: false };
  const it = id ? state.items.find((x) => x.id === id) : null;
  $("dialog-title").textContent = it ? "Edit item" : "Add item";
  $("f-name").value = it ? it.name : "";
  $("f-locker").value = it ? it.locker : (defaultLocker || (currentLocker || ""));
  $("f-notes").value = it ? (it.notes || "") : "";
  const status = it ? it.status : "In locker";
  [...document.getElementsByName("status")].forEach((r) => (r.checked = r.value === status));
  $("delete-item-btn").hidden = !it;
  fillDatalist();
  updateDateHint();
  const prev = $("photo-preview"), img = $("photo-preview-img");
  $("f-photo").value = "";
  if (it && it.imageFileId) { prev.hidden = false; getImageUrl(it.imageFileId).then((u) => (img.src = u)); }
  else { prev.hidden = true; img.removeAttribute("src"); }
  $("item-dialog").showModal();
}
function updateDateHint() {
  const s = [...document.getElementsByName("status")].find((r) => r.checked)?.value;
  $("date-hint").textContent = `${s === "Taken out" ? "Outside (taken out)" : "Inside (placed)"} date will be set to today (${today()}) if the status changes.`;
}
async function saveItem(e) {
  e.preventDefault();
  const name = $("f-name").value.trim(), locker = $("f-locker").value.trim();
  if (!name || !locker) return;
  const status = [...document.getElementsByName("status")].find((r) => r.checked).value;
  const btn = $("item-form").querySelector('button[type=submit]'); btn.disabled = true; btn.textContent = "Saving…";
  try {
    let imageFileId = editingId ? (state.items.find((x) => x.id === editingId)?.imageFileId || null) : null;
    if (pendingPhoto.remove && imageFileId) { await deleteDriveFile(imageFileId); imageUrlCache.delete(imageFileId); imageFileId = null; }
    if (pendingPhoto.file) { if (imageFileId) { await deleteDriveFile(imageFileId); imageUrlCache.delete(imageFileId); } imageFileId = await uploadImage(pendingPhoto.file); }
    if (editingId) {
      const it = state.items.find((x) => x.id === editingId); const was = it.status;
      it.name = name; it.locker = locker; it.status = status; it.notes = $("f-notes").value.trim(); it.imageFileId = imageFileId;
      if (status !== was) { if (status === "Taken out") it.outsideDate = today(); else it.insideDate = today(); }
    } else {
      state.items.push({ id: "it_" + Date.now() + "_" + Math.random().toString(36).slice(2, 7), name, locker, status, notes: $("f-notes").value.trim(), imageFileId, insideDate: status === "In locker" ? today() : "", outsideDate: status === "Taken out" ? today() : "" });
    }
    if (!state.lockers.includes(locker)) state.lockers.push(locker);
    await saveData(); $("item-dialog").close(); refresh(); toast("Saved to your Google Drive");
  } catch (err) { console.error(err); toast("Could not save. Check connection."); }
  finally { btn.disabled = false; btn.textContent = "Save"; }
}
async function deleteItem() {
  if (!editingId || !confirm("Delete this item?")) return;
  const idx = state.items.findIndex((x) => x.id === editingId); if (idx < 0) return;
  const it = state.items[idx];
  if (it.imageFileId) { await deleteDriveFile(it.imageFileId); imageUrlCache.delete(it.imageFileId); }
  state.items.splice(idx, 1); await saveData(); $("item-dialog").close(); refresh(); toast("Deleted");
}

// ============================================================
//  User dialog
// ============================================================
function openUserDialog(id) {
  editingUserId = id || null;
  const u = id ? state.users.find((x) => x.id === id) : null;
  $("user-dialog-title").textContent = u ? "Edit user" : "Add user";
  $("u-name").value = u ? u.name : ""; $("u-email").value = u ? u.email : ""; $("u-role").value = u ? (u.role || "Viewer") : "Viewer";
  $("delete-user-btn").hidden = !u;
  $("user-dialog").showModal();
}
async function saveUser(e) {
  e.preventDefault();
  const name = $("u-name").value.trim(), email = $("u-email").value.trim(), role = $("u-role").value;
  if (!name || !email) return;
  if (editingUserId) { const u = state.users.find((x) => x.id === editingUserId); Object.assign(u, { name, email, role }); }
  else state.users.push({ id: "u_" + Date.now(), name, email, role });
  await saveData(); $("user-dialog").close(); renderUsers(); toast("Saved");
}
async function deleteUser() {
  if (!editingUserId) return;
  state.users = state.users.filter((x) => x.id !== editingUserId);
  await saveData(); $("user-dialog").close(); renderUsers(); toast("Removed");
}

// ============================================================
//  Locker dialog (add / rename / delete)
// ============================================================
function openLockerDialog(name) {
  editingLockerName = name || null;
  $("locker-dialog-title").textContent = name ? "Edit locker" : "Add locker";
  $("l-name").value = name || "";
  $("delete-locker-btn").hidden = !name;
  $("locker-dialog").showModal();
}
async function saveLocker(e) {
  e.preventDefault();
  const newName = $("l-name").value.trim(); if (!newName) return;
  if (editingLockerName) {
    if (newName !== editingLockerName) {
      state.items.forEach((it) => { if (it.locker === editingLockerName) it.locker = newName; });
      state.lockers = state.lockers.map((l) => (l === editingLockerName ? newName : l));
    }
  } else if (!allLockerNames().includes(newName)) {
    state.lockers.push(newName);
  }
  if (!state.lockers.includes(newName)) state.lockers.push(newName);
  await saveData(); $("locker-dialog").close(); refresh(); toast("Saved");
}
async function deleteLocker() {
  if (!editingLockerName) return;
  const count = state.items.filter((i) => i.locker === editingLockerName).length;
  const msg = count ? `Delete locker "${editingLockerName}" and its ${count} item(s)? This cannot be undone.` : `Delete locker "${editingLockerName}"?`;
  if (!confirm(msg)) return;
  const toDel = state.items.filter((i) => i.locker === editingLockerName);
  for (const it of toDel) { if (it.imageFileId) { await deleteDriveFile(it.imageFileId); imageUrlCache.delete(it.imageFileId); } }
  state.items = state.items.filter((i) => i.locker !== editingLockerName);
  state.lockers = state.lockers.filter((l) => l !== editingLockerName);
  await saveData(); $("locker-dialog").close(); refresh(); toast("Locker deleted");
}

// ============================================================
//  PDF report
// ============================================================
function renderReport() {
  fillLockerFilter($("report-scope"));
  const scope = $("report-scope").value, sf = $("report-status").value;
  const names = (scope === "__all__" ? allLockerNames() : [scope]);
  const out = $("report-output");
  const now = new Date();
  let html = `<h2>Locker Inventory Report</h2><div class="report-meta">Generated ${now.toLocaleDateString()} ${now.toLocaleTimeString()} · ${scope === "__all__" ? "All lockers" : esc(scope)} · ${sf === "__all__" ? "All items" : esc(sf)}</div>`;
  let grand = 0;
  for (const n of names) {
    let items = state.items.filter((i) => i.locker === n);
    if (sf !== "__all__") items = items.filter((i) => i.status === sf);
    if (!items.length) continue;
    items.sort((a, b) => a.name.localeCompare(b.name));
    grand += items.length;
    html += `<div class="report-locker">${esc(n)} — ${items.length} item${items.length !== 1 ? "s" : ""}</div>`;
    html += `<table class="report-table"><thead><tr><th>#</th><th>Item</th><th>Status</th><th>Placed</th><th>Taken out</th><th>Notes</th></tr></thead><tbody>`;
    items.forEach((it, i) => {
      const inL = it.status === "In locker";
      html += `<tr><td>${i + 1}</td><td>${esc(it.name)}</td><td class="${inL ? "r-in" : "r-out"}">${inL ? "In locker" : "Taken out"}</td><td>${esc(it.insideDate || "")}</td><td>${esc(it.outsideDate || "")}</td><td>${esc(it.notes || "")}</td></tr>`;
    });
    html += `</tbody></table>`;
  }
  if (!grand) html += `<p class="muted">No items match this selection.</p>`;
  else html += `<p class="report-meta" style="margin-top:16px">Total: ${grand} item${grand !== 1 ? "s" : ""}</p>`;
  out.innerHTML = html;
}

// ============================================================
//  Import from JSON
// ============================================================
async function importFromFile(e) {
  const file = e.target.files[0]; e.target.value = ""; if (!file) return;
  let parsed; try { parsed = JSON.parse(await file.text()); } catch (_) { return toast("That file isn't valid JSON."); }
  const incoming = Array.isArray(parsed) ? parsed : (parsed.items || []);
  if (!incoming.length) return toast("No items found in that file.");
  if (!confirm(`Import ${incoming.length} item(s)? Existing items are kept; duplicates (same name + locker) are skipped.`)) return;
  const seen = new Set(state.items.map((i) => (i.name + "|" + i.locker).toLowerCase()));
  let added = 0;
  for (const raw of incoming) {
    const name = (raw.name || "").trim(); const locker = (raw.locker || "Truist Bank").trim();
    if (!name) continue; const key = (name + "|" + locker).toLowerCase(); if (seen.has(key)) continue; seen.add(key);
    state.items.push({ id: "it_" + Date.now() + "_" + Math.random().toString(36).slice(2, 7), name, locker,
      status: raw.status === "Taken out" ? "Taken out" : "In locker", notes: (raw.notes || "").trim(),
      insideDate: raw.insideDate || "", outsideDate: raw.outsideDate || "", imageFileId: null });
    if (!state.lockers.includes(locker)) state.lockers.push(locker);
    added++;
  }
  try { await saveData(); refresh(); toast(`Imported ${added} item(s)${added < incoming.length ? ` (${incoming.length - added} skipped)` : ""}.`); }
  catch (err) { console.error(err); toast("Saved locally but couldn't sync."); }
}

// ============================================================
//  Helpers
// ============================================================
function allLockerNames() {
  const s = new Set(state.lockers); state.items.forEach((i) => i.locker && s.add(i.locker));
  return [...s].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
}
function filterItems(lf, sf) {
  let items = state.items.slice();
  if (lf && lf !== "__all__") items = items.filter((i) => i.locker === lf);
  if (sf && sf !== "__all__") items = items.filter((i) => i.status === sf);
  return items;
}
function fillLockerFilter(sel) {
  const prev = sel.value, names = allLockerNames();
  sel.innerHTML = '<option value="__all__">All lockers</option>' + names.map((l) => `<option value="${esc(l)}">${esc(l)}</option>`).join("");
  if ([...sel.options].some((o) => o.value === prev)) sel.value = prev;
}
function fillDatalist() { $("locker-options").innerHTML = allLockerNames().map((l) => `<option value="${esc(l)}">`).join(""); }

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
  // home tiles
  document.querySelectorAll(".home-tile").forEach((t) => (t.onclick = () => showView(t.dataset.go)));
  // tabs
  document.querySelectorAll(".tab").forEach((t) => (t.onclick = () => { configTab = t.dataset.tab; renderConfigure(); }));
  // configure actions
  $("add-user-btn").onclick = () => openUserDialog(null);
  $("add-locker-btn").onclick = () => openLockerDialog(null);
  $("add-item-cfg-btn").onclick = () => openItemDialog(null, $("cfg-locker-filter").value !== "__all__" ? $("cfg-locker-filter").value : "");
  $("cfg-locker-filter").onchange = renderConfigItems;
  $("cfg-status-filter").onchange = renderConfigItems;
  $("import-btn").onclick = () => $("import-file").click();
  $("import-file").onchange = importFromFile;
  // access
  $("locker-status-filter").onchange = renderLockerView;
  $("add-item-access-btn").onclick = () => openItemDialog(null, currentLocker);
  // report
  $("report-scope").onchange = renderReport;
  $("report-status").onchange = renderReport;
  $("print-btn").onclick = () => window.print();
  // dialogs
  $("item-form").onsubmit = saveItem;
  $("cancel-btn").onclick = () => $("item-dialog").close();
  $("delete-item-btn").onclick = deleteItem;
  [...document.getElementsByName("status")].forEach((r) => (r.onchange = updateDateHint));
  $("f-photo").onchange = (e) => { const f = e.target.files[0]; if (!f) return; pendingPhoto = { file: f, remove: false }; $("photo-preview-img").src = URL.createObjectURL(f); $("photo-preview").hidden = false; };
  $("remove-photo").onclick = () => { pendingPhoto = { file: null, remove: true }; $("photo-preview").hidden = true; $("f-photo").value = ""; };
  $("user-form").onsubmit = saveUser;
  $("user-cancel-btn").onclick = () => $("user-dialog").close();
  $("delete-user-btn").onclick = deleteUser;
  $("locker-form").onsubmit = saveLocker;
  $("locker-cancel-btn").onclick = () => $("locker-dialog").close();
  $("delete-locker-btn").onclick = deleteLocker;
}

function setSync(m) { $("sync-status").textContent = m; }
let toastTimer = null;
function toast(m) { const t = $("toast"); t.textContent = m; t.hidden = false; clearTimeout(toastTimer); toastTimer = setTimeout(() => (t.hidden = true), 2600); }
function today() { return new Date().toISOString().slice(0, 10); }
function esc(s) { return String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c])); }
function registerServiceWorker() { if ("serviceWorker" in navigator) navigator.serviceWorker.register("service-worker.js").catch(() => {}); }
