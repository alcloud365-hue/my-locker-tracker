// My Locker Tracker
//
// Each safe deposit box is a Google Sheet in the user's Drive. The app and
// Google Sheets can both edit it, so the app never rewrites a whole Sheet: it
// re-reads the Sheet, finds the one row it needs, and changes only that row.
//
// A small JSON file in Drive (the registry) remembers the boxes, users and PIN.
//
// Google permissions:
//   drive.file    create and share the box folders, Sheets and photos
//   spreadsheets  read and change rows, including Sheets shared by family
//   drive.metadata.readonly  find boxes under "Shared with me" (names only, optional)

const CFG = window.LOCKER_CONFIG || {};
const CLIENT_ID = CFG.GOOGLE_CLIENT_ID || "";
const FOLDER_NAME = CFG.APP_FOLDER_NAME || "Locker Tracker Data";
const DATA_FILE_NAME = CFG.DATA_FILE_NAME || "locker-tracker-data.json";
const DRIVE_SCOPE = "https://www.googleapis.com/auth/drive.file";
const SHEETS_SCOPE = "https://www.googleapis.com/auth/spreadsheets";
const FIND_SCOPE = "https://www.googleapis.com/auth/drive.metadata.readonly";
const API = "https://www.googleapis.com/drive/v3";
const UPLOAD = "https://www.googleapis.com/upload/drive/v3";
const SHEETS = "https://sheets.googleapis.com/v4/spreadsheets";
const APP_LINK = CFG.APP_LINK || location.origin + location.pathname;     // the address given to people a box is shared with
const FOLDER_MIME = "application/vnd.google-apps.folder";
const SHEET_MIME = "application/vnd.google-apps.spreadsheet";
const HEADER = ["Valuable", "Status", "Inside Date", "Outside Date", "Notes", "Photo"];
const IN = "In Safe", OUT = "Checked-Out", ALL = "";
// Sheets and import files from earlier versions say "Taken out".
const readStatus = (s) => (/^(taken|checked)[ -]?out$/i.test(String(s ?? "").trim()) ? OUT : IN);

const $ = (id) => document.getElementById(id);
const icon = (name) => `<svg class="ico" aria-hidden="true"><use href="#i-${name}" /></svg>`;

let state = emptyState();        // registry: { security, users, lockers }
let items = [];                  // every row of every Sheet
let folderId = null, dataFileId = null;
let unlocked = false;
let myEmail = "", isNewUser = false;
function emptyState() { return { security: null, users: [], lockers: [] }; }

// ============================================================
//  Google sign-in
// ============================================================
let tokenClient = null, accessToken = null, tokenExpiry = 0, tokenWait = null, askAccount = false, canFindShared = false;

function initAuth() {
  tokenClient = google.accounts.oauth2.initTokenClient({
    client_id: CLIENT_ID,
    scope: `${DRIVE_SCOPE} ${SHEETS_SCOPE} ${FIND_SCOPE} openid email profile`,
    callback: (r) => {
      if (r.error) return tokenWait?.reject(new Error(r.error));
      if (!google.accounts.oauth2.hasGrantedAllScopes(r, DRIVE_SCOPE, SHEETS_SCOPE)) return tokenWait?.reject(new Error("missing_scope"));
      canFindShared = google.accounts.oauth2.hasGrantedAllScopes(r, FIND_SCOPE);
      accessToken = r.access_token;
      tokenExpiry = Date.now() + (Number(r.expires_in || 3600) - 60) * 1000;
      tokenWait?.resolve(accessToken);
    },
    error_callback: (e) => tokenWait?.reject(new Error(e.type || "popup_failed")),
  });
}
const tokenIsFresh = () => Boolean(accessToken) && Date.now() < tokenExpiry;
function getToken() {
  if (tokenIsFresh()) return Promise.resolve(accessToken);
  if (tokenWait) return tokenWait.promise;          // one sign-in window at a time
  const wait = {};
  wait.promise = new Promise((resolve, reject) => { wait.resolve = resolve; wait.reject = reject; });
  tokenWait = wait;
  const done = () => { if (tokenWait === wait) tokenWait = null; };
  wait.promise.then(done, done);
  tokenClient.requestAccessToken({ prompt: askAccount ? "select_account" : "" });
  return wait.promise;
}

async function apiFetch(url, opts = {}, retry = true) {
  const token = await getToken();
  const res = await fetch(url, { ...opts, headers: { ...opts.headers, Authorization: "Bearer " + token } });
  if (res.status === 401 && retry) { accessToken = null; return apiFetch(url, opts, false); }
  if (!res.ok) {
    const err = new Error(`API ${res.status}: ${(await res.text().catch(() => "")).slice(0, 600)}`);
    err.status = res.status;
    throw err;
  }
  return res;
}
const sendJson = (method, data) => ({ method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(data) });

// Turns an error into a sentence that says what to do about it.
function explain(e, fallback) {
  const m = String(e?.message || e || "");
  if (e?.friendly) return m;
  console.error(e);
  if (/popup_closed/.test(m)) return "The Google window was closed before sign-in finished. Please try again.";
  if (/popup_failed/.test(m)) return "Your browser blocked the Google window. Allow pop-ups for this site and try again.";
  if (/missing_scope/.test(m)) return "Google needs both permissions. Sign in again and tick all the boxes for Google Drive and Google Sheets.";
  if (/access_denied/.test(m)) return "Google did not allow this account. Add its Gmail address under Test users in Google Cloud, then try again.";
  if (/SERVICE_DISABLED|has not been used in project/.test(m)) return `Turn on the Google ${/sheets/i.test(m) ? "Sheets" : "Drive"} API in your Google Cloud project, wait a minute, then try again.`;
  if (e?.status === 403) return "This Google account can view this but not change it. Ask the owner for edit access.";
  if (e?.status === 404) return "Google can't find this file. It may have been deleted, or it is no longer shared with you.";
  if (e instanceof TypeError || !navigator.onLine) return "No connection to Google. Check your internet and try again.";
  return fallback;
}
function friendly(message) { const e = new Error(message); e.friendly = true; return e; }

// ============================================================
//  Drive
// ============================================================
async function findFile(name, mimeType) {
  const q = `name='${name.replace(/[\\']/g, "\\$&")}' and trashed=false and mimeType='${mimeType}'`;
  const res = await apiFetch(`${API}/files?q=${encodeURIComponent(q)}&spaces=drive&orderBy=createdTime&fields=files(id)`);
  return (await res.json()).files?.[0]?.id || null;
}
async function createFile(meta) { return (await (await apiFetch(`${API}/files?fields=id`, sendJson("POST", meta))).json()).id; }
async function uploadMedia(id, body, type) { await apiFetch(`${UPLOAD}/files/${id}?uploadType=media`, { method: "PATCH", headers: { "Content-Type": type }, body }); }
async function ensureFolder() {
  folderId ||= await findFile(FOLDER_NAME, FOLDER_MIME) || await createFile({ name: FOLDER_NAME, mimeType: FOLDER_MIME });
  return folderId;
}
async function loadRegistry() {
  await ensureFolder();
  dataFileId = await findFile(DATA_FILE_NAME, "application/json");
  if (!dataFileId) {
    dataFileId = await createFile({ name: DATA_FILE_NAME, parents: [folderId], mimeType: "application/json" });
    state = emptyState();
    isNewUser = true;
    return saveRegistry();
  }
  const text = await (await apiFetch(`${API}/files/${dataFileId}?alt=media`)).text();
  let j = {};
  // A damaged file must stop here: carrying on would save an empty list over it.
  if (text.trim()) { try { j = JSON.parse(text); } catch { throw friendly("The app's data file in Google Drive can't be read. Nothing was changed."); } }
  state = {
    security: j.security || null,
    users: j.users || [],
    lockers: (j.lockers || []).map((l) => (typeof l === "string" ? { name: l, sheetId: "", address: "" } : l)),
  };
}
const saveRegistry = () => uploadMedia(dataFileId, JSON.stringify({ ...state, lockers: state.lockers.filter((b) => !b.shared) }), "application/json");   // shared boxes are looked up each time
// Applies a change to the registry, and undoes it if Drive doesn't accept it.
async function changeRegistry(change) {
  const before = structuredClone(state);
  change();
  try { await saveRegistry(); } catch (e) { state = before; throw e; }
}
const boxNamed = (name) => state.lockers.find((l) => l.name === name);
const boxNumber = (b) => (b.number ? `Safe Box Number ${b.number}` : "");

// ============================================================
//  Finding boxes in Drive
// ============================================================
// Names in Drive: MyLT_Safe-Deposit-Box-<name>-<year> / MyLT_Active_<name>.
// Deleting a box renames them to Old_MyLT_Safe-Deposit-Box-... / MyLT_Deleted_<name>,
// so a deleted box also disappears for the people it was shared with.
const ACTIVE = "MyLT_Active_", DELETED = "MyLT_Deleted_", FOLDER = "MyLT_Safe-Deposit-Box-", OLD_FOLDER = "Old_MyLT_";
const FIRST_FOLDER = "Safe-Deposit-Box-";      // folders made before the MyLT_ prefix
const GROUPS = [["owner", "My Active Safebox", "You have no boxes of your own yet. Use Add Box to make one."], ["writer", "My Shared Safebox", "Nobody has shared a box with you as an Access user."], ["reader", "My Viewonly Safebox", "Nobody has shared a box with you as a View user."]];
const roleOf = (b) => (b.shared || !b.folderId ? b.role || "writer" : "owner");
const canChange = (b) => Boolean(b?.sheetId) && roleOf(b) !== "reader";
// The address and number travel with the Sheet, so people it is shared with see them too.
const describe = (b) => `Address: ${b.address || ""}\nSafe Box Number: ${b.number || ""}`;
const readDescription = (d = "") => ({ address: (d.match(/^Address: (.*)$/m) || [])[1] || "", number: (d.match(/^Safe Box Number: (.*)$/m) || [])[1] || "" });
const labelSheet = (b) => apiFetch(`${API}/files/${b.sheetId}`, sendJson("PATCH", { name: ACTIVE + b.name, description: describe(b) }));

async function listFiles(q) {
  const files = [];
  let page = "";
  do {
    const j = await (await apiFetch(`${API}/files?q=${encodeURIComponent(q)}&pageSize=200&fields=nextPageToken,files(id,name,description,modifiedTime,ownedByMe,parents,capabilities(canEdit),owners(emailAddress))${page && "&pageToken=" + page}`)).json();
    files.push(...(j.files || []));
    page = j.nextPageToken || "";
  } while (page);
  return files;
}
let lastFind = 0;
const deletedHere = new Set(), loaded = new Set();     // Sheet ids: deleted in this session, contents already read
async function findBoxes() {
  lastFind = Date.now();
  const sheets = `mimeType='${SHEET_MIME}' and trashed=false and name contains '${ACTIVE}'`;
  const found = new Map();
  const add = (list) => list.forEach((f) => found.set(f.id, f));
  // Sheets inside a shared folder are not always in the first answer, so those folders are searched too.
  const inFolders = async () => {
    const folders = await listFiles(`mimeType='${FOLDER_MIME}' and trashed=false and sharedWithMe=true and (name contains '${FOLDER}' or name contains '${FIRST_FOLDER}')`);
    const groups = [];
    for (let i = 0; i < folders.length; i += 20) groups.push(folders.slice(i, i + 20).map((f) => `'${f.id}' in parents`).join(" or "));
    await Promise.all(groups.map((g) => listFiles(`${sheets} and (${g})`).then(add)));
  };
  await Promise.all([listFiles(sheets).then(add), canFindShared && inFolders()]);
  // Google's search can still list a box for a while after it was deleted here.
  const files = [...found.values()].filter((f) => f.name.startsWith(ACTIVE) && !deletedHere.has(f.id));
  const taken = new Set();
  const unique = (name, owner) => {
    let n = name;
    if (taken.has(n.toLowerCase())) n = `${name} (${owner ? owner.split("@")[0] : "2"})`;
    for (let i = 2; taken.has(n.toLowerCase()); i++) n = `${name} (${i})`;
    taken.add(n.toLowerCase());
    return n;
  };

  const theirs = files.filter((f) => !f.ownedByMe);
  // A box once added by link is now found by itself, so the saved link is no longer needed.
  const keep = state.lockers.filter((b) => !b.shared && !(!b.folderId && theirs.some((f) => f.id === b.sheetId)));
  keep.forEach((b) => taken.add(b.name.toLowerCase()));
  const mine = files.filter((f) => f.ownedByMe && !keep.some((b) => b.sheetId === f.id))
    .map((f) => ({ name: unique(f.name.slice(ACTIVE.length)), sheetId: f.id, folderId: f.parents?.[0] || "", ...readDescription(f.description) }));
  const shared = canFindShared
    ? theirs.map((f) => ({ name: unique(f.name.slice(ACTIVE.length), f.owners?.[0]?.emailAddress), sheetId: f.id, folderId: "", shared: true, role: f.capabilities?.canEdit ? "writer" : "reader", owner: f.owners?.[0]?.emailAddress || "", ...readDescription(f.description) }))
    : state.lockers.filter((b) => b.shared);
  const before = state.lockers.filter((b) => !b.shared).length;
  state.lockers = [...keep, ...mine, ...shared];
  items = items.filter((i) => boxNamed(i.box));
  if (mine.length || keep.length !== before) await saveRegistry();

  return { found, keep };
}
// Brings names in Drive up to date. Not urgent, so nobody waits for it.
async function tidyNames({ found, keep }) {
  // Give this user's earlier folders the MyLT_ prefix.
  const early = await listFiles(`mimeType='${FOLDER_MIME}' and trashed=false and 'me' in owners and name contains '${FIRST_FOLDER}'`).catch(() => []);
  for (const f of early.filter((x) => x.name.startsWith(FIRST_FOLDER) && state.lockers.some((b) => b.folderId === x.id))) {
    await apiFetch(`${API}/files/${f.id}`, sendJson("PATCH", { name: "MyLT_" + f.name })).catch(console.error);
  }

  // Boxes made before these names existed, or edited on another device.
  for (const b of keep.filter((x) => x.folderId)) {
    const f = found.get(b.sheetId);
    if (f?.name === ACTIVE + b.name && f.description === describe(b)) continue;
    const old = f || await apiFetch(`${API}/files/${b.sheetId}?fields=name`).then((r) => r.json(), () => ({}));
    if (f || old.name === b.name) await labelSheet(b).catch(console.error);
  }
}

// ============================================================
//  Sheets, one row at a time
// ============================================================
const tabCache = new Map();
async function firstTab(sheetId) {
  if (!tabCache.has(sheetId)) {
    const j = await (await apiFetch(`${SHEETS}/${sheetId}?fields=sheets.properties(title,sheetId)`)).json();
    tabCache.set(sheetId, j.sheets[0].properties);
  }
  return tabCache.get(sheetId);
}
async function rangeUrl(sheetId, cells) {
  const { title } = await firstTab(sheetId);
  return `${SHEETS}/${sheetId}/values/${encodeURIComponent(`'${title.replace(/'/g, "''")}'!${cells}`)}`;
}
async function readRows(sheetId) { return (await (await apiFetch(await rangeUrl(sheetId, "A1:F"))).json()).values || []; }
async function writeRow(sheetId, index, row) { await apiFetch(`${await rangeUrl(sheetId, `A${index + 1}:F${index + 1}`)}?valueInputOption=RAW`, sendJson("PUT", { values: [row] })); }
async function appendRows(sheetId, rows) { await apiFetch(`${await rangeUrl(sheetId, "A1:F")}:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`, sendJson("POST", { values: rows })); }
async function removeRow(sheetId, index) {
  const tab = await firstTab(sheetId);
  await apiFetch(`${SHEETS}/${sheetId}:batchUpdate`, sendJson("POST", { requests: [{ deleteDimension: { range: { sheetId: tab.sheetId, dimension: "ROWS", startIndex: index, endIndex: index + 1 } } }] }));
}

const isHeader = (row) => /^(item|valuable)$/i.test(String(row?.[0] || "").trim());
const sameName = (a, b) => a.trim().toLowerCase() === b.trim().toLowerCase();
function rowToItem(row, box, index) {
  const cell = (i) => String(row[i] ?? "").trim();
  if (!cell(0)) return null;
  return { id: `${box}|${index}`, box, row: index, name: cell(0), status: readStatus(cell(1)), insideDate: cell(2), outsideDate: cell(3), notes: cell(4), photo: cell(5) };
}
const itemToRow = (it) => [it.name, it.status, it.insideDate || "", it.outsideDate || "", it.notes || "", it.photo || ""];

// Reads one Sheet again and replaces that box's items with what is there now.
async function syncBox(box) {
  if (!box?.sheetId) return [];
  const rows = await readRows(box.sheetId);
  const fresh = rows.map((r, i) => (i === 0 && isHeader(r) ? null : rowToItem(r, box.name, i))).filter(Boolean);
  items = items.filter((i) => i.box !== box.name).concat(fresh);
  loaded.add(box.sheetId);
  return fresh;
}
async function syncAll(boxes = state.lockers) {
  const failed = [];
  await Promise.all(boxes.map((b) => syncBox(b).catch((e) => { console.error(e); failed.push(b.name); })));
  if (failed.length) toast(`Couldn't read ${failed.join(", ")}. Check that the Sheet still exists and is shared with you.`);
}
// Looks for new or changed boxes. Doors appear as soon as they are found; their contents follow.
let finding = null, lastFullSync = 0;
const FIND_EVERY = 8000, SYNC_EVERY = 60000;
const snapshot = () => JSON.stringify([state.lockers, items, loaded.size]);
function refreshBoxes(minAge = 3000) {
  if (finding) return finding;
  if (!unlocked || !tokenIsFresh() || Date.now() - lastFind < minAge) return Promise.resolve();
  let shown = snapshot();
  const show = () => {
    if (snapshot() === shown || document.querySelector("dialog[open]")) return;
    shown = snapshot();
    render();
  };
  finding = (async () => {
    await findBoxes();
    show();
    const all = Date.now() - lastFullSync > SYNC_EVERY;
    if (all) lastFullSync = Date.now();
    await syncAll(all ? state.lockers : state.lockers.filter((b) => !loaded.has(b.sheetId)));
    show();
  })().catch(console.error).finally(() => { finding = null; drawFindNote(); });
  drawFindNote();
  return finding;
}
function drawFindNote() {
  $("find-note").textContent = finding ? "Looking for boxes shared with you" : "New shared boxes appear here by themselves.";
  $("find-btn").disabled = Boolean(finding);
}

// The same item in the Sheet as it is now, even if rows have moved since.
async function freshItem(item) {
  const matches = (await syncBox(boxNamed(item.box))).filter((i) => sameName(i.name, item.name));
  const found = matches.find((i) => i.row === item.row) || matches[0];
  if (!found) throw friendly(`"${item.name}" is no longer in the Sheet. The list has been updated.`);
  return found;
}
async function changeItem(item, changes) {
  const now = await freshItem(item);
  const next = { ...now, ...changes };
  if (next.box !== now.box) {
    const target = boxNamed(next.box);
    if ((await syncBox(target)).some((i) => sameName(i.name, next.name))) throw friendly(`"${next.name}" is already listed in ${next.box}.`);
    await appendRows(target.sheetId, [itemToRow(next)]);
    await removeRow(boxNamed(now.box).sheetId, now.row);
    await syncBox(target);
  } else {
    await writeRow(boxNamed(now.box).sheetId, now.row, itemToRow(next));
  }
  await syncBox(boxNamed(now.box));
}
const moveChanges = (action) => (action === "take" ? { status: OUT, outsideDate: today() } : { status: IN, insideDate: today() });

// ============================================================
//  Photos
// ============================================================
const photoCache = new Map();    // stored photo value -> promise of an image address
const driveId = (s) => (s.match(/\/d\/([\w-]{20,})/) || s.match(/[?&]id=([\w-]{20,})/) || s.match(/^([\w-]{25,})$/) || [])[1] || "";
function photoSrc(photo) {
  if (!photo) return Promise.resolve("");
  if (!photoCache.has(photo)) photoCache.set(photo, loadPhoto(photo));
  return photoCache.get(photo);
}
async function loadPhoto(photo) {
  const id = driveId(photo);
  if (!id) return /^https:\/\//i.test(photo) && !/photos\.(app\.goo\.gl|google\.com)/i.test(photo) ? photo : "";
  try { return URL.createObjectURL(await (await apiFetch(`${API}/files/${id}?alt=media`)).blob()); }
  catch { return `https://drive.google.com/thumbnail?id=${id}&sz=w400`; }  // a photo someone else added
}
// Resolves once every picture is on screen (or has failed), so a print never misses one.
function fillThumbs(root) {
  return Promise.all([...root.querySelectorAll("[data-photo]")].map(async (el) => {
    const src = await photoSrc(el.dataset.photo);
    if (!src) return;
    const img = new Image();
    img.alt = "";
    await new Promise((done) => { img.onload = () => { el.replaceChildren(img); done(); }; img.onerror = done; img.src = src; });
  }));
}
const thumb = (it) => `<span class="thumb"${it.photo ? ` data-photo="${esc(it.photo)}"` : ""}>${icon("gem")}</span>`;

// Phone photos are several megabytes; a smaller copy uploads and opens quickly.
async function shrink(file) {
  try {
    const bmp = await createImageBitmap(file);
    const scale = Math.min(1, 1600 / Math.max(bmp.width, bmp.height));
    if (scale === 1 && file.size < 1.5e6) return file;
    const c = document.createElement("canvas");
    c.width = Math.round(bmp.width * scale); c.height = Math.round(bmp.height * scale);
    c.getContext("2d").drawImage(bmp, 0, 0, c.width, c.height);
    return await new Promise((res) => c.toBlob((b) => res(b || file), "image/jpeg", 0.86));
  } catch { return file; }
}
async function uploadPhoto(file, itemName, box) {
  const blob = await shrink(file);
  const type = blob.type || "image/jpeg";
  const name = `${itemName.replace(/[\\/:*?"<>|]+/g, "").slice(0, 60)}-${Date.now()}.${type.split("/")[1].replace("jpeg", "jpg")}`;
  const id = await createFile({ name, parents: [box.folderId || await ensureFolder()], mimeType: type });
  await uploadMedia(id, blob, type);
  return `https://drive.google.com/file/d/${id}/view`;
}

// ============================================================
//  Sign in, PIN, lock
// ============================================================
async function signIn() {
  const btn = $("signin-btn"), label = $("signin-label"), err = $("signin-error");
  btn.disabled = true; err.hidden = true;
  try {
    if (!tokenClient) throw friendly("Google sign-in hasn't loaded. Check your internet connection, then reload this page.");
    label.textContent = "Waiting for Google";
    await getToken();
    label.textContent = "Opening your boxes";
    isNewUser = false;
    await loadRegistry();
    label.textContent = "Looking for your boxes";
    const names = await findBoxes();
    tidyNames(names).catch(console.error);
    await syncAll();
    lastFullSync = Date.now();
    myEmail = await apiFetch(`${API}/about?fields=user(emailAddress)`).then((r) => r.json()).then((j) => j.user.emailAddress, () => "");
    state.lockers.filter((b) => b.toShare?.length).forEach((b) => shareWaiting(b.sheetId, 1));     // left over from last time
    showGate("pin-screen");
    startPin(state.security ? "enter" : "create");
  } catch (e) {
    accessToken = null;
    err.textContent = explain(e, "Sign-in didn't work. Please try again. " + String(e?.message || "").slice(0, 160));
    err.hidden = false;
  } finally { btn.disabled = false; label.textContent = "Sign in with Google"; }
}
function signOut() {
  accessToken = null; tokenExpiry = 0; askAccount = true;
  state = emptyState(); items = []; folderId = dataFileId = null;
  photoCache.forEach((p) => p.then((u) => u.startsWith("blob:") && URL.revokeObjectURL(u)));
  photoCache.clear(); tabCache.clear(); loaded.clear(); deletedHere.clear(); lastFind = 0;
  showGate("auth-screen");
}
function showGate(id) {
  unlocked = id === "app-screen";
  ["auth-screen", "pin-screen", "app-screen"].forEach((s) => ($(s).hidden = s !== id));
}

let pinMode = "enter", pin = "", firstPin = "", pinBusy = false;
const PIN_TEXT = {
  enter: ["Enter Your Vault PIN", "6 digits to unlock your valuables."],
  reset: ["Enter your current PIN", "Then you can choose a new one."],
  create: ["Choose a PIN", "6 digits that lock the app on this phone."],
  confirm: ["Enter it once more", "Type the same 6 digits."],
};
function startPin(mode, error = "") {
  pinMode = mode; pin = "";
  [$("pin-title").textContent, $("pin-sub").textContent] = PIN_TEXT[mode];
  $("pin-error").textContent = error;
  $("pin-reset").hidden = !state.security;
  $("pin-reset").textContent = mode === "enter" ? "Reset PIN" : "Keep my current PIN";
  drawPin();
}
function drawPin() { [...$("pin-dots").children].forEach((d, i) => d.classList.toggle("on", i < pin.length)); }
function pinKey(k) {
  if (pinBusy) return;
  if (k === "back") pin = pin.slice(0, -1);
  else if (k === "clear") pin = "";
  else if (pin.length < 6) { pin += k; $("pin-error").textContent = ""; }
  drawPin();
  if (pin.length === 6) { pinBusy = true; setTimeout(() => submitPin(pin).finally(() => (pinBusy = false)), 120); }
}
async function hashPin(salt, value) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(salt + value));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
async function submitPin(entry) {
  if (pinMode === "enter" || pinMode === "reset") {
    if (await hashPin(state.security.salt, entry) !== state.security.hash) return startPin(pinMode, "That PIN isn't right. Try again.");
    return pinMode === "enter" ? enterApp() : startPin("create");
  }
  if (pinMode === "create") { firstPin = entry; return startPin("confirm"); }
  if (entry !== firstPin) return startPin("create", "Those two PINs were different. Choose again.");
  try {
    const salt = crypto.randomUUID();
    const hash = await hashPin(salt, entry);
    await changeRegistry(() => (state.security = { salt, hash }));
    enterApp();
  } catch (e) { startPin("create", explain(e, "The PIN couldn't be saved. Please try again.")); }
}
function lockApp() { showGate("pin-screen"); startPin("enter"); }
function enterApp() {
  showGate("app-screen");
  showView("home", "", "replace");
  if (isNewUser && state.lockers.length) showView("access");     // show a new user what was found
  isNewUser = false;
}

// ============================================================
//  Moving between screens (the phone's Back button works too)
// ============================================================
let view = "home", currentBox = "", configTab = "boxes", lastSync = Date.now();
const filters = { cfgBox: ALL, cfgStatus: ALL, boxStatus: ALL, reportBox: ALL, reportStatus: ALL, reportYear: ALL, reportLayout: "photos" };
function showView(name, box = "", how = "push") {
  view = name; currentBox = box;
  if (how === "push") history.pushState({ view, box, depth: (history.state?.depth || 0) + 1 }, "");
  if (how === "replace") history.replaceState({ view, box, depth: 0 }, "");
  ["home", "configure", "access", "box", "report"].forEach((v) => ($("view-" + v).hidden = v !== name));
  $("view-title").textContent = { home: "My Locker Tracker", configure: "Create / Edit / Delete", access: "Access Box", box, report: "Report" }[name];
  $("back-btn").hidden = name === "home";
  $("bar-shield").hidden = name !== "home";
  scrollTo(0, 0);
  render();
  if (name === "access" || name === "configure") closeArchive();
  if (name === "access") refreshBoxes();
  if (name === "box") syncBox(boxNamed(box)).then(render, (e) => toast(explain(e, "Couldn't refresh this box.")));
}
function goBack() { if (history.state?.depth) history.back(); else showView("home", "", "replace"); }
function onPopState(e) {
  if (!unlocked) return;
  const open = [...document.querySelectorAll("dialog[open]")].pop();
  if (open) { open.close(); history.pushState({ view, box: currentBox, depth: (e.state?.depth || 0) + 1 }, ""); return; }
  const s = e.state || { view: "home", box: "" };
  if (s.view === "box" && !boxNamed(s.box)) return showView("access", "", "none");
  showView(s.view, s.box, "none");
}
function render() {
  if (!unlocked) return;
  ({ home: renderHome, configure: renderConfigure, access: renderAccess, box: renderBox, report: renderReport })[view]();
}

// A row of buttons where one is chosen. Used for every filter and form choice.
function choices(id, options, value, onPick) {
  const el = $(id);
  el.setAttribute("role", "group");
  el.replaceChildren(...options.map(([v, label]) => {
    const b = document.createElement("button");
    b.type = "button"; b.textContent = label; b.value = v;
    b.setAttribute("aria-pressed", v === value);
    b.onclick = () => { el.querySelectorAll("button").forEach((x) => x.setAttribute("aria-pressed", x === b)); onPick(v); };
    return b;
  }));
}
const filterChips = (id, key, options) => choices(id, options, filters[key], (v) => { filters[key] = v; render(); });
const statusOptions = [[ALL, "All"], [IN, IN], [OUT, OUT]];
const boxOptions = () => [[ALL, "All boxes"], ...state.lockers.map((b) => [b.name, b.name])];

// ============================================================
//  Screens
// ============================================================
const count = (n, one, many = one + "s") => `${n} ${n === 1 ? one : many}`;
const byName = (a, b) => a.name.localeCompare(b.name, undefined, { numeric: true });
const statusLine = (it) => it.status === OUT
  ? `<span class="is-out">${OUT}${it.outsideDate ? " " + esc(nice(it.outsideDate)) : ""}</span>`
  : `${IN}${it.insideDate ? " since " + esc(nice(it.insideDate)) : ""}`;

function renderHome() {
  const out = items.filter((i) => i.status === OUT);
  $("home-summary").innerHTML = state.lockers.length
    ? `<b>${count(items.length - out.length, "valuable")}</b> in ${count(state.lockers.length, "box", "boxes")}, <b>${out.length}</b> checked out.`
    : "Start by adding your first safe deposit box under Create / Edit / Delete.";
  out.sort((a, b) => b.outsideDate.localeCompare(a.outsideDate));
  $("home-out").hidden = !out.length;
  renderItems($("home-out-list"), out.slice(0, 5), { showBox: true, keepOrder: true, move: true });
  $("home-out-more").hidden = out.length <= 5;
  $("home-out-more").textContent = `See all ${out.length}`;
}
function renderConfigure() {
  document.querySelectorAll(".tab").forEach((t) => t.setAttribute("aria-selected", t.dataset.tab === configTab));
  ["users", "boxes", "items"].forEach((t) => ($("tab-" + t).hidden = t !== configTab));

  $("users-count").textContent = count(state.users.length, "user");
  fillRows($("users-list"), state.users.map((u) => ({ title: u.name, lines: [u.email, u.phone], open: () => openUser(u) })),
    "Add the family members you share boxes with.");

  $("boxes-count").textContent = count(state.lockers.length, "box", "boxes");
  const boxList = $("boxes-list");
  boxList.innerHTML = "";
  for (const [role, title, none] of GROUPS) {
    const boxes = state.lockers.filter((b) => roleOf(b) === role), part = document.createElement("div");
    if (!boxes.length && role !== "owner") continue;
    fillRows(part, boxes.map((b) => ({ title: b.name, lines: [b.address, boxNumber(b) || (role === "owner" ? "Safe Box Number missing. Tap to add it." : ""), b.owner && `Shared by ${b.owner}`, count(items.filter((i) => i.box === b.name).length, "valuable"), b.toShare?.length && `Waiting to be shared with ${count(b.toShare.length, "person", "people")}`], open: () => (b.shared ? aboutShared(b) : openBox(b)) })), none);
    part.insertAdjacentHTML("afterbegin", `<h2>${title}</h2>`);
    boxList.append(part);
  }

  filterChips("cfg-box-filter", "cfgBox", state.lockers.length > 1 ? boxOptions() : []);
  filterChips("cfg-status-filter", "cfgStatus", statusOptions);
  const list = pickItems({ box: filters.cfgBox, status: filters.cfgStatus, search: $("cfg-search").value });
  $("items-count").textContent = count(list.length, "valuable");
  renderItems($("cfg-items"), list, { showBox: state.lockers.length > 1 });
}
function fillRows(el, rows, emptyText) {
  el.innerHTML = rows.length ? "" : `<p class="empty">${esc(emptyText)}</p>`;
  rows.forEach((r) => {
    const div = document.createElement("div");
    div.className = "row";
    div.innerHTML = `<button type="button" class="row-open"><span class="row-text"><b>${esc(r.title)}</b>${r.lines.filter(Boolean).map((l) => `<span>${esc(l)}</span>`).join("")}</span></button>`;
    div.firstChild.onclick = r.open;
    el.append(div);
  });
}
const aboutShared = (b) => ask(b.name, `Shared by ${b.owner || "someone else"}.\n${roleOf(b) === "reader" ? "You can look, but not change anything." : "You can check valuables in and out and make changes."}\nOnly the owner can change the box's name, address, number or sharing.`);
function renderAccess() {
  const el = $("access-boxes");
  el.replaceChildren(...GROUPS.map(([role, title, none]) => {
    const section = document.createElement("section");
    section.innerHTML = `<h2>${title}</h2>`;
    const doors = state.lockers.filter((b) => roleOf(b) === role).map((b) => {
      const list = items.filter((i) => i.box === b.name), out = list.filter((i) => i.status === OUT).length;
      return door(b.name, [b.address, boxNumber(b), b.owner && `Shared by ${b.owner}`, loaded.has(b.sheetId) ? `${list.length - out} in safe, ${out} checked out` : "Opening the list"], () => showView("box", b.name));
    });
    if (role === "owner" && !doors.length) doors.push(door("Add your first box", ["Name, branch address and box number"], () => openBox(null)));
    if (doors.length) { const wall = document.createElement("div"); wall.className = "doors"; wall.append(...doors); section.append(wall); }
    else section.insertAdjacentHTML("beforeend", `<p class="fine">${canFindShared ? none : "To find boxes shared with you, sign out, sign in again and allow the app to see information about your Google Drive files."}</p>`);
    return section;
  }));
}
// Boxes this user deleted. They are kept apart from the live ones, so they never
// count in totals or reports, and they can only be looked at.
// The same button is in Access Box and in Create / Edit / Delete.
function closeArchive() {
  for (const id of ["archive", "cfg-archive"]) {
    $(id).hidden = true;
    $(id).replaceChildren();
    $(id + "-btn").setAttribute("aria-expanded", false);
  }
}
async function toggleArchive(id) {
  const el = $(id);
  if (!el.hidden) return closeArchive();
  el.hidden = false;
  $(id + "-btn").setAttribute("aria-expanded", true);
  el.innerHTML = `<p class="empty">Looking in your Google Drive</p>`;
  try {
    const files = (await listFiles(`mimeType='${SHEET_MIME}' and trashed=false and name contains '${DELETED}'`))
      .filter((f) => f.ownedByMe && f.name.startsWith(DELETED)).sort((x, y) => (y.modifiedTime || "").localeCompare(x.modifiedTime || ""));
    el.innerHTML = files.length ? "" : `<p class="empty">You have no deleted boxes.</p>`;
    files.forEach((f) => el.append(...archivedBox(f)));
  } catch (e) { el.innerHTML = `<p class="form-error">${esc(explain(e, "Couldn't look for deleted boxes. Please try again."))}</p>`; }
}
function archivedBox(f) {
  const b = { name: f.name.slice(DELETED.length), ...readDescription(f.description) };
  const row = document.createElement("div"), list = document.createElement("div");
  list.className = "list"; list.hidden = true;
  fillRows(row, [{ title: b.name, lines: [b.address, boxNumber(b), f.modifiedTime && `Last changed ${nice(f.modifiedTime.slice(0, 10))}`], open: async () => {
    list.hidden = !list.hidden;
    if (list.hidden || list.dataset.read) return;
    list.innerHTML = `<p class="empty">Opening</p>`;
    try {
      const old = (await readRows(f.id)).map((r, i) => (i === 0 && isHeader(r) ? null : rowToItem(r, b.name, i))).filter(Boolean);
      old.forEach((it) => (it.archived = true));
      renderItems(list, old, {});
      list.dataset.read = "yes";
    } catch (e) { list.innerHTML = `<p class="form-error">${esc(explain(e, "Couldn't open this box. Please try again."))}</p>`; }
  } }], "");
  return [row, list];
}
function door(title, lines, onclick) {
  const b = document.createElement("button");
  b.type = "button"; b.className = "door"; b.onclick = onclick;
  b.innerHTML = `<span class="plate"><svg class="hole"><use href="#i-keyhole" /></svg></span><span class="door-text"><b>${esc(title)}</b>${lines.filter(Boolean).map((l) => `<span>${esc(l)}</span>`).join("")}</span>`;
  return b;
}
function renderBox() {
  const box = boxNamed(currentBox);
  if (!box) return showView("access", "", "replace");
  $("check-row").hidden = !canChange(box);
  $("box-address").textContent = [box.address, boxNumber(box), box.owner && `Shared by ${box.owner}${roleOf(box) === "reader" ? ", view only" : ""}`].filter(Boolean).join("\n");
  filterChips("box-status-filter", "boxStatus", statusOptions);
  renderItems($("box-items"), pickItems({ box: box.name, status: filters.boxStatus, search: $("box-search").value }), { move: true });
}
function pickItems({ box, status, search = "" }) {
  const words = search.trim().toLowerCase();
  return items.filter((i) => (!box || i.box === box) && (!status || i.status === status) && (!words || `${i.name} ${i.notes}`.toLowerCase().includes(words)));
}
// Checking in and out belongs to Access Box and the home screen, not Configure.
function renderItems(el, list, { showBox, keepOrder, move }) {
  if (!keepOrder) list = [...list].sort(byName);
  el.innerHTML = list.length ? "" : `<p class="empty">No valuables here yet.</p>`;
  list.forEach((it) => {
    const div = document.createElement("div"), movable = move && canChange(boxNamed(it.box));
    div.className = "row";
    div.innerHTML = `<button type="button" class="row-open">${thumb(it)}<span class="row-text"><b>${esc(it.name)}</b><span>${statusLine(it)}</span>${showBox ? `<span>${esc(it.box)}</span>` : ""}${it.notes ? `<span>${esc(it.notes)}</span>` : ""}</span></button>${movable ? `<button type="button" class="btn quiet small">${it.status === OUT ? "Check-In" : "Check-Out"}</button>` : ""}`;
    div.children[0].onclick = () => openItem(it);
    if (movable) div.children[1].onclick = () => quickMove(it);
    el.append(div);
  });
  fillThumbs(el);
}
async function quickMove(it) {
  const take = it.status === IN;
  const yes = await ask(`Check ${take ? "out" : "in"} ${it.name}?`, `${it.box}\nThe date will be ${nice(today())}.`, [["yes", take ? "Check-Out" : "Check-In"], ["", "Cancel"]]);
  if (!yes) return;
  try { await changeItem(it, moveChanges(take ? "take" : "place")); toast(`${it.name} is checked ${take ? "out" : "in"}.`); }
  catch (e) { toast(explain(e, "That couldn't be saved. Please try again.")); }
  render();
}
// Dates are normally 2026-12-24, but people also type 12/24/2026 or 12/24/26 in Google Sheets.
function yearOf(date) {
  const s = String(date || "").trim();
  return (s.match(/\b(19|20)\d\d\b/) || [])[0] || (/\D\d\d$/.test(s) ? "20" + s.slice(-2) : "");
}
let lastYear = "";                 // the year last chosen in the list
const reportName = () => (filters.reportYear ? `Safe Deposit Box Report ${filters.reportYear}` : "Safe Deposit Box Current Status");
function renderReport() {
  const year = filters.reportYear, thisYear = today().slice(0, 4);
  const years = [...new Set([thisYear, ...items.flatMap((i) => [yearOf(i.insideDate), yearOf(i.outsideDate)])])].filter(Boolean).sort().reverse();
  $("report-year").replaceChildren(...years.map((y) => new Option(y, y)));
  $("report-year").value = year || (years.includes(lastYear) ? lastYear : thisYear);
  $("report-current").setAttribute("aria-pressed", !year);
  $("report-by-year").setAttribute("aria-pressed", Boolean(year));
  $("report-year-pick").classList.toggle("on", Boolean(year));
  filterChips("report-box", "reportBox", state.lockers.length > 1 ? boxOptions() : []);
  filterChips("report-status", "reportStatus", year ? [] : statusOptions);

  filterChips("report-layout", "reportLayout", [["photos", "With photos"], ["list", "Simple list"]]);

  const inYear = (d) => yearOf(d) === year;
  const boxes = state.lockers.filter((b) => !filters.reportBox || b.name === filters.reportBox);
  const listOf = (b) => pickItems({ box: b.name, status: year ? ALL : filters.reportStatus }).filter((i) => !year || inYear(i.insideDate) || inYear(i.outsideDate)).sort(byName);
  const all = boxes.flatMap(listOf);
  const cameIn = (list) => list.filter((i) => (year ? inYear(i.insideDate) : i.status === IN)).length;
  const wentOut = (list) => list.filter((i) => (year ? inYear(i.outsideDate) : i.status === OUT)).length;
  const date = (d) => (!year || inYear(d) ? esc(nice(d)) : "");
  const words = year ? ["checked in", "checked out"] : ["in safe", "checked out"];

  const intro = year
    ? `Valuables checked in or out during ${year}, with the latest check-in and check-out of each. Prepared ${nice(today())}.`
    : `As of ${nice(today())}${filters.reportStatus ? `, ${filters.reportStatus.toLowerCase()} only` : ""}.`;
  const stat = (kind, name, n, label) => `<div class="stat ${kind}"><span>${icon(name)}</span><p>${label}<b>${n}</b></p></div>`;
  const tile = (b, n) => {
    const list = listOf(b), inn = cameIn(list), out = wentOut(list);
    return `<div class="box-tile tint-${n % 4}"><b>${esc(b.name)}</b>${[b.address, boxNumber(b)].filter(Boolean).map((l) => `<span>${esc(l)}</span>`).join("")}<p>${inn} ${words[0]}, ${out} ${words[1]}</p><i><u style="width:${inn + out ? Math.round((inn / (inn + out)) * 100) : 0}%"></u></i></div>`;
  };
  const card = (i) => `<article class="card"><div class="shot"><div class="pic"${i.photo ? ` data-photo="${esc(i.photo)}"` : ""}>${icon("gem")}</div><span class="tag${i.status === OUT ? " out" : ""}">${icon(i.status === OUT ? "out" : "in")}${i.status}</span></div>
    <div class="card-text"><b>${esc(i.name)}</b>${boxes.length > 1 ? `<em>${esc(i.box)}</em>` : ""}${date(i.insideDate) ? `<span>In: ${date(i.insideDate)}</span>` : ""}${date(i.outsideDate) ? `<span>Out: ${date(i.outsideDate)}</span>` : ""}${i.notes ? `<span>${esc(i.notes)}</span>` : ""}</div></article>`;
  const table = (b) => {
    const list = listOf(b);
    return list.length ? `<h3>${esc(b.name)}</h3><table><thead><tr><th>Valuable</th><th>${year ? "Status now" : "Status"}</th><th>Date in</th><th>Date out</th><th>Notes</th></tr></thead><tbody>${list.map((i) =>
      `<tr><td>${esc(i.name)}</td><td class="nowrap${i.status === OUT ? " is-out" : ""}"${year ? ` data-l="Status now"` : ""}>${i.status}</td><td class="nowrap" data-l="Date in">${date(i.insideDate)}</td><td class="nowrap" data-l="Date out">${date(i.outsideDate)}</td><td>${esc(i.notes)}</td></tr>`).join("")}</tbody></table>` : "";
  };
  $("report-output").innerHTML = `<header class="report-head"><img src="shield.webp" width="46" height="54" alt="" /><div><h2>${reportName()}</h2><p class="fine">${esc(intro)}</p></div></header>
    <div class="stats">${stat("", "gem", all.length, year ? "Valuables" : "Total")}${stat("in", "in", cameIn(all), year ? "Checked in" : IN)}${stat("out", "out", wentOut(all), year ? "Checked out" : OUT)}</div>
    <div class="box-tiles">${boxes.map(tile).join("")}</div>
    ${!all.length ? `<p class="empty">${year ? `Nothing was checked in or out in ${year}.` : "No valuables match."}</p>`
      : filters.reportLayout === "photos" ? `<div class="cards">${boxes.flatMap(listOf).map(card).join("")}</div>` : boxes.map(table).join("")}`;
  reportReady = fillThumbs($("report-output"));
}
let reportReady = Promise.resolve();
function chooseReport(year) {
  filters.reportYear = year;
  if (year) lastYear = year;
  render();
}
async function printReport() {
  const btn = $("print-btn"), label = btn.textContent;
  btn.disabled = true; btn.textContent = "Loading photos";
  await Promise.race([reportReady, new Promise((r) => setTimeout(r, 15000))]);
  btn.disabled = false; btn.textContent = label;
  const title = document.title;
  document.title = filters.reportYear ? reportName() : `${reportName()} ${today()}`;   // becomes the PDF's file name
  window.print();
  document.title = title;
}

// ============================================================
//  Forms, shared parts
// ============================================================
function formError(form, message = "") {
  const p = form.querySelector("footer .form-error");
  p.textContent = message; p.hidden = !message;
}
// Runs a save: blocks double taps, shows progress, puts any error beside the button.
async function submitForm(form, work) {
  const btn = form.querySelector("[type=submit]"), label = btn.textContent;
  if (btn.disabled) return;
  formError(form);
  btn.disabled = true; btn.textContent = "Saving";
  try {
    const message = await work();
    form.closest("dialog").close();
    render();
    if (message) toast(message);
  } catch (e) {
    if (e) formError(form, explain(e, "That couldn't be saved. Please try again."));
    render();
  } finally { btn.disabled = false; btn.textContent = label; }
}
function openSheet(dialog) {
  formError(dialog.querySelector("form"));
  if (!dialog.open) dialog.showModal();
  dialog.querySelector(".sheet-body").scrollTop = 0;
}
const validEmail = (s) => /^\S+@\S+\.\S+$/.test(s);

// In-app replacement for the browser's grey pop-ups. Resolves to the chosen value, "" if dismissed.
function ask(title, body, options = [["ok", "OK"]]) {
  const d = $("ask-dialog");
  $("ask-title").textContent = title; $("ask-body").textContent = body;
  return new Promise((resolve) => {
    d.returnValue = "";
    $("ask-choices").replaceChildren(...options.map(([value, label, kind], i) => {
      const b = document.createElement("button");
      b.type = "button"; b.textContent = label;
      b.className = "btn wide " + (kind || (i ? "quiet" : ""));
      b.onclick = () => d.close(value);
      return b;
    }));
    d.onclose = () => resolve(d.returnValue);
    d.showModal();
  });
}

// ============================================================
//  Add / edit item
// ============================================================
// The form has three uses: checking in or out (Access Box), adding a new item, and
// changing an existing one (Configure). action is place, take, new or modify.
let draft = null;   // { item, action, box, picked, file, photo }
const CHECK = [["place", "Check-In Valuable"], ["take", "Check-Out Valuable"]];
const MANAGE = [["new", "Configure New"], ["modify", "Modify Existing"]];
function openItem(item, box, action = item ? "" : "new") {
  const readOnly = Boolean(item) && (item.archived || !canChange(boxNamed(item.box)));
  const usable = readOnly ? [{ name: item.box }] : state.lockers.filter(canChange);
  if (!usable.length) { toast("Add a safe deposit box first."); return openBox(null); }
  const start = item?.box || (usable.some((b) => b.name === box) && box) || (usable.length === 1 ? usable[0].name : (usable.some((b) => b.name === filters.cfgBox) && filters.cfgBox) || usable[0].name);
  const checking = CHECK.some(([v]) => v === action);
  draft = { item: item || null, action, box: start, picked: null, file: null, photo: item?.photo || "", readOnly };
  $("item-title").textContent = checking ? start : readOnly ? "View Valuable" : item ? "Modify Valuable" : "Configure Valuable";
  $("i-action-field").hidden = !action;
  choices("i-action", checking ? CHECK : MANAGE, action, (v) => {
    if (draft.item) return openItem(null, draft.box, v);      // from an item back to the list, or to a new one
    draft.action = v; draft.picked = null; drawItemForm();
  });
  $("i-box-field").hidden = checking;
  choices("i-box", usable.map((b) => [b.name, b.name]), draft.box, (v) => { draft.box = v; draft.picked = null; drawItemForm(); });
  $("i-name").value = item?.name || ""; $("i-notes").value = item?.notes || "";
  $("i-search").value = ""; $("i-file").value = ""; $("i-photo-url").value = "";
  $("i-link-field").hidden = true;
  $("i-delete").hidden = !item || readOnly;
  $("photo-row").hidden = readOnly;
  $("i-name").readOnly = $("i-notes").readOnly = readOnly;
  drawPhoto();
  drawItemForm();
  openSheet($("item-dialog"));
}
function drawItemForm() {
  const { item, action } = draft, picking = !item && action !== "new";
  $("i-pick").hidden = !picking; $("i-details").hidden = picking;
  $("item-form").querySelector("footer").hidden = draft.readOnly || (picking && action === "modify");   // choosing an item opens it
  $("i-date").textContent = item
    ? [item.insideDate && `Date in: ${nice(item.insideDate)}`, item.outsideDate && `Date out: ${nice(item.outsideDate)}`].filter(Boolean).join(". ")
    : action === "modify" ? "" : action === "new" ? `It will be listed as ${IN} from ${nice(today())}.` : `${action === "take" ? "Check-out" : "Check-In"} date: ${nice(today())}`;
  formError($("item-form"));
  if (picking) drawPicker();
}
function drawPicker() {
  const already = { take: OUT, place: IN }[draft.action];
  const list = pickItems({ box: draft.box, search: $("i-search").value }).sort((a, b) => (a.status === already) - (b.status === already) || byName(a, b));
  const el = $("i-list");
  el.innerHTML = list.length ? "" : `<p class="empty">${$("i-search").value ? "No valuable matches that search." : "Nothing is listed in this box yet. Use Configure New Valuable first."}</p>`;
  list.forEach((it) => {
    const b = document.createElement("button");
    b.type = "button"; b.className = "pick";
    b.setAttribute("aria-pressed", draft.picked?.id === it.id);
    b.innerHTML = `${thumb(it)}<span class="row-text"><b>${esc(it.name)}</b><span>${statusLine(it)}</span></span>${icon("check")}`;
    b.onclick = () => pickItem(it, already);
    el.append(b);
  });
  fillThumbs(el);
}
async function pickItem(it, already) {
  if (draft.action === "modify") return openItem(it, it.box, "modify");
  if (it.status === already) {
    const take = already === OUT, date = take ? it.outsideDate : it.insideDate;
    const go = await ask(`This valuable is already checked ${take ? "out" : "in"}`,
      `${it.name}\n${take ? "Checked out" : "In safe since"}: ${date ? nice(date) : "no date recorded"}`,
      [["", "OK"], ["update", "Change the date to today", "quiet"]]);
    if (go !== "update") return;
  }
  draft.picked = it;
  formError($("item-form"));
  drawPicker();
}
function saveItem(e) {
  e.preventDefault();
  submitForm($("item-form"), async () => {
    const box = boxNamed(draft.box), { item, action } = draft;
    if (!item && action !== "new") {
      if (!draft.picked) throw friendly("Choose a valuable from the list.");
      await changeItem(draft.picked, moveChanges(action));
      return `${draft.picked.name} is checked ${action === "take" ? "out" : "in"}.`;
    }
    const name = $("i-name").value.trim(), notes = $("i-notes").value.trim();
    if (!name) throw friendly("Enter the name of the valuable.");
    const others = (await syncBox(box)).filter((i) => !(item && item.box === box.name && sameName(i.name, item.name)));
    if (others.some((i) => sameName(i.name, name))) throw friendly(`"${name}" is already listed in ${box.name}.`);
    if (!item && needsUnlock("valuables", 1, box)) { setTimeout(() => Unlock.open("valuables")); throw null; }
    if (draft.file) { draft.photo = await uploadPhoto(draft.file, name, box); draft.file = null; }   // a retry won't upload twice
    const details = { name, notes, photo: draft.photo };
    if (item) {
      await changeItem(item, { ...details, box: box.name });
      return `${name} is saved.`;
    }
    await appendRows(box.sheetId, [itemToRow({ ...details, ...moveChanges("place") })]);
    await syncBox(box);
    return `${name} is added to ${box.name}.`;
  });
}
async function deleteItem() {
  const it = draft.item;
  if (!await ask(`Delete ${it.name}?`, "This removes its row from the Google Sheet. Its photo stays in your Drive folder.", [["yes", "Delete valuable", "warn"], ["", "Keep it", "quiet"]])) return;
  submitForm($("item-form"), async () => {
    const now = await freshItem(it), box = boxNamed(it.box);
    await removeRow(box.sheetId, now.row);
    await syncBox(box);
    return `${it.name} is deleted.`;
  });
}

// ---------- photo part of the item form ----------
async function drawPhoto() {
  const box = $("i-preview"), img = $("i-preview-img"), note = $("i-photo-note"), { file, photo } = draft;
  note.hidden = true;
  const src = file ? URL.createObjectURL(file) : await photoSrc(photo);
  if (draft.file !== file || draft.photo !== photo) return;     // a newer photo was chosen meanwhile
  box.hidden = true;
  img.onload = () => (box.hidden = false);
  img.onerror = () => { note.hidden = false; note.textContent = "This picture can't be shown. In Google Drive, share it with Anyone with the link, or use Local Image."; };
  if (src) img.src = src;
  else if (photo) { note.hidden = false; note.textContent = "Google Photos links can't be shown as a picture. Use Local Image and pick it from Google Photos there."; }
}
function setFile(file) { if (!file) return; draft.file = file; $("i-link-field").hidden = true; drawPhoto(); }

let stream = null;
async function openCamera() {
  const cam = $("camera-dialog");
  if (!navigator.mediaDevices?.getUserMedia) return formError($("item-form"), "This browser can't open the camera. Use Local Image instead.");
  $("item-dialog").close();          // so the camera and its permission question are in front
  $("cam-capture").disabled = true;
  $("cam-note").hidden = false;
  cam.showModal();
  try {
    const s = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment", width: { ideal: 1920 } }, audio: false });
    if (!cam.open) return s.getTracks().forEach((t) => t.stop());   // closed while waiting
    stream = s;
    $("cam-video").srcObject = s;
    $("cam-note").hidden = true;
    $("cam-capture").disabled = false;
  } catch (e) {
    console.error(e);
    if (cam.open) cam.close();
    const message = e.name === "NotFoundError" ? "No camera was found. Use Local Image instead." : "The camera is blocked. Allow it in your browser's site settings, or use Local Image.";
    setTimeout(() => formError($("item-form"), message));
  }
}
function onCameraClosed() {           // however it was closed: button, Escape or phone Back
  stream?.getTracks().forEach((t) => t.stop());
  stream = null;
  $("cam-video").srcObject = null;
  if (unlocked && draft && !$("item-dialog").open) $("item-dialog").showModal();
}
function capture() {
  const v = $("cam-video"), c = document.createElement("canvas");
  if (!v.videoWidth) return;
  c.width = v.videoWidth; c.height = v.videoHeight;
  c.getContext("2d").drawImage(v, 0, 0);
  c.toBlob((b) => { if (b) setFile(b); $("camera-dialog").close(); }, "image/jpeg", 0.9);
}

// ============================================================
//  Add / edit user
// ============================================================
let editUser = null;
function openUser(u) {
  editUser = u;
  $("user-title").textContent = u ? "Edit User" : "Add User";
  $("u-name").value = u?.name || ""; $("u-email").value = u?.email || ""; $("u-phone").value = u?.phone || "";
  $("u-delete").hidden = !u;
  openSheet($("user-dialog"));
}
function saveUser(e) {
  e.preventDefault();
  submitForm($("user-form"), async () => {
    const u = { id: editUser?.id || "u_" + Date.now(), name: $("u-name").value.trim(), email: $("u-email").value.trim(), phone: $("u-phone").value.trim() };
    if (!u.name) throw friendly("Enter their name.");
    if (!validEmail(u.email)) throw friendly("Enter their full Gmail address, like xxx@gmail.com.");
    if (state.users.some((x) => x.id !== u.id && sameName(x.email, u.email))) throw friendly("That Gmail address is already in your list.");
    // Google Drive can only show a shared box to a Google account, so a Yahoo or Outlook address is usually a mistake.
    if (!/@(gmail|googlemail)\.com$/i.test(u.email) && !sameName(u.email, editUser?.email || "")) {
      const use = await ask("This isn't a Gmail address", `${u.email}\nA shared box only appears for someone who signs in with a Google account. Use their xxx@gmail.com address if they have one.`, [["", "Change it"], ["use", "Use it anyway", "quiet"]]);
      if (!use) { setTimeout(() => $("u-email").focus()); throw null; }       // back to the form, nothing saved
    }
    await changeRegistry(() => { const i = state.users.findIndex((x) => x.id === u.id); if (i < 0) state.users.push(u); else state.users[i] = u; });
    return `${u.name} is saved.`;
  });
}
async function deleteUser() {
  const u = editUser;
  if (!await ask(`Remove ${u.name}?`, "Boxes you already shared with them stay shared. To stop that, open the box and remove them there.", [["yes", "Remove user", "warn"], ["", "Keep", "quiet"]])) return;
  submitForm($("user-form"), async () => { await changeRegistry(() => (state.users = state.users.filter((x) => x.id !== u.id))); return `${u.name} is removed.`; });
}

// ============================================================
//  Add / edit box, sharing
// ============================================================
// The Android app is free up to a small size (see its unlock.js). The website has no limit.
// Only the user's own boxes count: whatever others share with them is always free.
function needsUnlock(kind, adding = 1, box = null) {
  if (!window.Unlock || Unlock.owned || (box && roleOf(box) !== "owner")) return false;
  const mine = state.lockers.filter((b) => roleOf(b) === "owner").map((b) => b.name);
  const have = kind === "boxes" ? mine.length : items.filter((i) => mine.includes(i.box)).length;
  return have + adding > Unlock.free[kind];
}
let editBox = null, boxSource = "new";
function openBox(b) {
  if (!b && needsUnlock("boxes")) return Unlock.open("boxes");
  editBox = b; boxSource = "new";
  $("box-title").textContent = b ? "Edit Safe Deposit Box" : "Add Safe Deposit Box";
  $("b-name").value = b?.name || ""; $("b-address").value = b?.address || ""; $("b-number").value = b?.number || "";
  $("b-link").value = "";
  $("b-source-field").hidden = Boolean(b);
  $("b-delete").hidden = !b;
  choices("b-source", [["new", "Create New Content"], ["link", "Existing Content Folder Link"]], boxSource, (v) => { boxSource = v; drawSource(); });
  startPeople(b);
  drawSource();
  openSheet($("box-dialog"));
}
function drawSource() {
  $("b-link-field").hidden = boxSource !== "link";
  $("b-share").hidden = boxSource === "link";          // only the box's creator can share it
  $("b-source-note").textContent = boxSource === "link"
    ? "Boxes shared with you appear in Access Box by themselves. If one is missing, paste the link of its Google Drive folder here."
    : "Makes a new folder in your Google Drive with a Sheet for the valuables. Photos go in the same folder.";
}
function saveBox(e) {
  e.preventDefault();
  submitForm($("box-form"), async () => {
    const name = $("b-name").value.trim(), address = $("b-address").value.trim(), number = $("b-number").value.trim();
    for (const [id, value, message] of [["b-name", name, "Enter a name for the box."], ["b-address", address, "Enter the bank or branch address."], ["b-number", number, "Enter the Safe Box Number."]]) {
      if (!value) { $(id).focus(); throw friendly(message); }
    }
    if (state.lockers.some((l) => l.name !== editBox?.name && sameName(l.name, name))) throw friendly("You already have a box with that name.");
    const sharing = !$("b-share").hidden && !$("b-share-lists").hidden;

    if (editBox) {
      const old = editBox.name;
      await changeRegistry(() => { const b = Object.assign(boxNamed(old), { name, address, number }); if (sharing) delete b.toShare; });
      if (name !== old) {
        items.forEach((i) => { if (i.box === old) i.box = name; });
        if (filters.cfgBox === old) filters.cfgBox = name;
        if (filters.reportBox === old) filters.reportBox = name;
      }
      if (editBox.folderId) await labelSheet(boxNamed(name)).catch(console.error);   // retried at the next sign-in
      return finishSharing(boxNamed(name), sharing, `${name} is saved.`);
    }

    await finding;                                   // a search running now could pick up the half-made box
    const box = boxSource === "link" ? await linkSheet($("b-link").value.trim()) : await createBoxFolder({ name, address, number });
    // The people are saved with the box, so sharing still happens if the app is closed early.
    const toShare = sharing ? people.map((p) => ({ email: p.email, role: p.role })) : [];
    state.lockers = state.lockers.filter((l) => l.sheetId !== box.sheetId);
    await changeRegistry(() => state.lockers.push({ ...box, name, address, number, ...(toShare.length && { toShare }) }));
    await syncBox(boxNamed(name));
    if (!toShare.length) return `${name} is ready.`;
    const { done, failed } = await shareWaiting(box.sheetId, 1);
    return `${name} is ready${done.length ? ` and shared with ${done.map(personName).join(", ")}` : ""}.${failed.length ? ` Still trying to share with ${failed.map((f) => personName(f.email)).join(", ")}.` : ""}`;
  });
}
async function renameInDrive(id, newName) {
  try {
    const { name } = await (await apiFetch(`${API}/files/${id}?fields=name`)).json();
    if (newName(name) !== name) await apiFetch(`${API}/files/${id}`, sendJson("PATCH", { name: newName(name) }));
  } catch (e) { if (e.status !== 404) throw e; }        // already gone from Drive
}
async function createBoxFolder(box) {
  const { name } = box;
  const safe = name.replace(/[\\/:*?"<>|]+/g, "").trim().replace(/\s+/g, "_");
  const boxFolder = await createFile({ name: `${FOLDER}${safe}-${new Date().getFullYear()}`, mimeType: FOLDER_MIME, parents: [await ensureFolder()] });
  const sheetId = await createFile({ name: ACTIVE + name, description: describe(box), mimeType: SHEET_MIME, parents: [boxFolder] });
  await writeRow(sheetId, 0, HEADER);
  return { sheetId, folderId: boxFolder };
}
async function linkSheet(link) {
  const folder = (link.match(/\/folders\/([\w-]+)/) || [])[1];
  if (folder && !canFindShared) throw friendly("The app needs permission to look inside that folder. Sign out, sign in again and allow every Google Drive box.");
  const inFolder = folder && (await listFiles(`mimeType='${SHEET_MIME}' and trashed=false and '${folder}' in parents`))[0]?.id;
  if (folder && !inFolder) throw friendly("There is no box in that folder, or it isn't shared with this Google account.");
  const sheetId = inFolder || (link.match(/\/spreadsheets\/d\/([\w-]+)/) || [])[1];
  if (!sheetId) throw friendly("Paste the full link of the shared folder.");
  if (state.lockers.some((l) => l.sheetId === sheetId)) throw friendly("That Sheet is already one of your boxes.");
  const rows = await readRows(sheetId);
  if (!rows.length) await writeRow(sheetId, 0, HEADER);
  else if (!isHeader(rows[0])) throw friendly(`This Sheet wasn't made by the app. Its first row must be: ${HEADER.join(", ")}.`);
  return { sheetId, folderId: "" };
}
async function deleteBox() {
  const { name, sheetId, folderId: boxFolder } = editBox;
  const body = boxFolder
    ? "Nothing is erased. You can still see it under Archived / Deleted / Old Boxes. In your Google Drive the folder is marked Old_MyLT_ and the Sheet MyLT_Deleted_.\nPeople you shared it with can still open that folder."
    : "It leaves your app only. The owner's folder and Sheet are not changed.";
  if (!await ask(`Delete ${name}?`, body, [["yes", "Delete box", "warn"], ["", "Keep it", "quiet"]])) return;
  submitForm($("box-form"), async () => {
    deletedHere.add(sheetId);
    if (boxFolder) {              // rename first: if this fails, the box stays in the app and can be deleted again
      await renameInDrive(sheetId, () => DELETED + name);
      await renameInDrive(boxFolder, (n) => (n.startsWith(OLD_FOLDER) ? n : OLD_FOLDER + n.replace(/^MyLT_/, "")));
    }
    await changeRegistry(() => (state.lockers = state.lockers.filter((l) => l.name !== name)));
    items = items.filter((i) => i.box !== name);
    if (filters.cfgBox === name) filters.cfgBox = ALL;
    if (filters.reportBox === name) filters.reportBox = ALL;
    closeArchive();
    return `${name} is deleted.`;
  });
}
const shareId = (b) => b.folderId || b.sheetId;      // the folder carries the Sheet and photos

// The people on the form. Nothing changes in Drive until Save.
let people = [], dropped = [];     // people: { email, role, id, was }; id and was are set once Drive knows them
async function startPeople(b) {
  people = []; dropped = [];
  const note = $("b-share-note"), lists = $("b-share-lists");
  lists.hidden = Boolean(b);
  note.textContent = b ? "Checking who has access" : "Optional. They get the whole folder: the list and its photos. You can add more people later.";
  drawPeople();
  if (!b) return;
  try {
    const all = (await (await apiFetch(`${API}/files/${shareId(b)}/permissions?fields=permissions(id,emailAddress,role,type)`)).json()).permissions;
    if (editBox !== b) return;
    people = all.filter((p) => p.type === "user" && p.role !== "owner").map((p) => ({ email: p.emailAddress, role: p.role === "reader" ? "reader" : "writer", id: p.id, was: p.role }));
    // People still waiting to be shared with belong on the list too.
    for (const p of b.toShare || []) if (!people.some((x) => sameName(x.email, p.email))) people.push({ ...p });
    note.textContent = "They get the whole folder: the list and its photos.";
    lists.hidden = false;
    drawPeople();
  } catch (e) {
    if (editBox === b) note.textContent = e.status === 403 || e.status === 404 ? "Only the person who created this box can change sharing." : explain(e, "Couldn't check who has access. Close this and try again.");
  }
}
function drawPeople() {
  $("b-invite").hidden = !editBox?.folderId || !people.some((p) => p.id);
  const nameOf = (email) => state.users.find((u) => sameName(u.email, email))?.name;
  // Everyone who can still be added: saved users, plus anyone just removed here.
  const free = [...state.users, ...dropped.filter((p) => !nameOf(p.email))]
    .filter((u) => !sameName(u.email, myEmail) && !people.some((p) => sameName(p.email, u.email)));
  for (const role of ["writer", "reader"]) {
    const chip = (label, onclick) => {
      const b = document.createElement("button");
      b.type = "button"; b.textContent = label; b.onclick = onclick;
      return b;
    };
    $(`b-${role}-known`).replaceChildren(
      ...free.map((u) => chip("+ " + (u.name || u.email), () => { putPerson(u.email, role); drawPeople(); })),
      chip("New user", () => openUser(null)));
    $(`b-${role}-list`).replaceChildren(...people.filter((p) => p.role === role).map((p) => {
      const row = document.createElement("div"), name = nameOf(p.email);
      row.className = "row";
      row.innerHTML = `<span class="row-text"><b>${esc(name || p.email)}</b>${name ? `<span>${esc(p.email)}</span>` : ""}<span class="${p.id ? "has-access" : ""}">${p.id ? "Has access, confirmed by Google Drive" : "Gets access when you press Save"}</span></span><button type="button" class="icon-btn" aria-label="Remove ${esc(name || p.email)}">${icon("close")}</button>`;
      row.lastChild.onclick = () => { people = people.filter((x) => x !== p); if (p.id) dropped.push(p); drawPeople(); };
      return row;
    }));
  }
}
// For someone who can't find the folder: opening its link puts it in their Drive.
async function sendLink() {
  const text = `I shared my safe deposit box "${editBox.name}" with you.\nFolder: https://drive.google.com/drive/folders/${editBox.folderId}\nApp: ${APP_LINK}\nUse the Gmail address I shared it with.`;
  if (navigator.share) return navigator.share({ title: editBox.name, text }).catch(() => {});      // closed without choosing
  try { await navigator.clipboard.writeText(text); toast("The message is copied. Paste it into WhatsApp, a text or an email."); }
  catch { ask("Send them this", text); }
}
function putPerson(email, role) {
  const back = dropped.find((p) => sameName(p.email, email));      // removed a moment ago, then added again
  if (back) { dropped = dropped.filter((p) => p !== back); people.push({ ...back, role }); }
  else people.push({ email, role });
}
const permissionsUrl = (box) => `${API}/files/${shareId(box)}/permissions`;
function grant(box, p) {
  const group = GROUPS.find(([r]) => r === p.role)[1];
  const hello = `I shared my safe deposit box list "${box.name}" with you. Open ${APP_LINK} and sign in with this Gmail address. You will find it in Access Box, under ${group}.`;
  return apiFetch(`${permissionsUrl(box)}?sendNotificationEmail=true&emailMessage=${encodeURIComponent(hello)}&fields=id`, sendJson("POST", { role: p.role, type: "user", emailAddress: p.email }));
}
const changeRole = (box, id, role) => apiFetch(`${permissionsUrl(box)}/${id}?fields=id`, sendJson("PATCH", { role }));
// Google's own words for what went wrong, for the message to the user.
const googleSays = (e) => (String(e?.message).match(/"message":\s*"([^"]+)"/) || [])[1] || (navigator.onLine ? "Google did not answer." : "No internet connection.");
const sharingProblem = (message, failed) => ask("Sharing isn't finished", `${message}\n\n${failed.map((f) => `${f.email}\n${f.why}`).join("\n\n")}\n\nCheck their Gmail address under Users, then open the box under Create / Edit / Delete and press Save to try again.`);

const personName = (email) => state.users.find((u) => sameName(u.email, email))?.name || email;
const readAccess = async (box) => (await (await apiFetch(`${permissionsUrl(box)}?fields=permissions(id,emailAddress,role,type)`)).json()).permissions;
const accessOf = (list, email) => list.find((x) => x.emailAddress && sameName(x.emailAddress, email));

// ---------- new boxes: shared during Save, confirmed with Drive, retried in the background ----------
let SHARE_DELAY = 10000;
const SHARE_TRIES = 4, sharingNow = new Set();
async function shareWaiting(sheetId, attempt) {
  const find = () => state.lockers.find((b) => b.sheetId === sheetId);
  // Signed out, deleted, or already done: nothing to do. What is left waits for the next sign-in.
  let done = [];
  const failed = [];
  if (!find()?.toShare?.length || !tokenIsFresh() || sharingNow.has(sheetId)) return { done, failed };
  sharingNow.add(sheetId);
  try {
    const box = find();
    const has = await readAccess(box);
    for (const p of box.toShare) {
      try {
        const now = accessOf(has, p.email);     // never invites anyone twice
        if (!now) await grant(box, p);
        else if (now.role !== p.role && now.role !== "owner") await changeRole(box, now.id, p.role);
        done.push(p.email);
      } catch (e) { console.error(e); failed.push({ email: p.email, why: googleSays(e) }); }
    }
    // Only what Google Drive itself lists counts as shared.
    if (done.length) {
      const listed = await readAccess(box);
      done.filter((e) => !accessOf(listed, e)).forEach((email) => failed.push({ email, why: "Google Drive does not list them on the folder yet." }));
      done = done.filter((e) => accessOf(listed, e));
    }
    if (done.length && find()?.toShare) await changeRegistry(() => {
      const b = find(), left = b.toShare.filter((p) => !done.includes(p.email));
      if (left.length) b.toShare = left; else delete b.toShare;
    });
  } catch (e) { console.error(e); done = []; if (!failed.length) (find()?.toShare || []).forEach((p) => failed.push({ email: p.email, why: googleSays(e) })); }
  sharingNow.delete(sheetId);
  const box = find();
  if (!box) return { done, failed };
  if (done.length) toast(`${box.name} is now shared with ${done.map(personName).join(", ")}.`);
  if (failed.length && attempt < SHARE_TRIES) setTimeout(shareWaiting, SHARE_DELAY * 2 ** (attempt - 1), sheetId, attempt + 1);
  else if (failed.length) sharingProblem(`${box.name} is saved, but it couldn't be shared with:`, failed);
  if (!document.querySelector("dialog[open]")) render();
  return { done, failed };
}

// ---------- existing boxes: brings Drive in line with the form straight away ----------
async function finishSharing(box, sharing, message) {
  if (!sharing) return message;
  const failed = [];
  const attempt = async (p, call) => { try { await call(); } catch (e) { console.error(e); failed.push({ email: p.email, why: googleSays(e) }); } };
  for (const p of dropped) await attempt(p, () => apiFetch(`${permissionsUrl(box)}/${p.id}`, { method: "DELETE" }).catch((e) => { if (e.status !== 404) throw e; }));
  for (const p of people) {
    if (!p.id) await attempt(p, () => grant(box, p));
    else if (p.was !== p.role) await attempt(p, () => changeRole(box, p.id, p.role));
  }
  if (!failed.length) return message;
  setTimeout(() => sharingProblem(`${message}\nAccess couldn't be updated for:`, failed));   // the box itself is saved
  return "";
}

// ============================================================
//  Import a JSON list into a box
// ============================================================
async function importFile(e) {
  const file = e.target.files[0];
  e.target.value = "";
  if (!file) return;
  let list;
  try { const j = JSON.parse(await file.text()); list = (Array.isArray(j) ? j : j.items || []).filter((r) => String(r?.name || "").trim()); }
  catch { return toast("That file isn't a list this app can read."); }
  if (!list.length) return toast("There are no valuables in that file.");
  const boxes = state.lockers.filter(canChange);
  if (!boxes.length) { toast("Add a safe deposit box first, then import."); return openBox(null); }
  const name = await ask(`Import ${count(list.length, "valuable")}`, "Which box do they belong in? Any already listed there are skipped.", [...boxes.map((b) => [b.name, b.name]), ["", "Cancel", "quiet"]]);
  if (!name) return;
  try {
    const box = boxNamed(name), seen = new Set((await syncBox(box)).map((i) => i.name.toLowerCase()));
    const rows = [];
    for (const r of list) {
      const key = String(r.name).trim().toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      rows.push(itemToRow({ ...r, name: String(r.name).trim(), status: readStatus(r.status) }));
    }
    if (needsUnlock("valuables", rows.length, box)) return Unlock.open("valuables");
    if (rows.length) await appendRows(box.sheetId, rows);
    await syncBox(box);
    toast(`${count(rows.length, "valuable")} imported, ${list.length - rows.length} skipped.`);
  } catch (err) { toast(explain(err, "The import didn't finish. Please try again.")); }
  render();
}

// ============================================================
//  Small helpers
// ============================================================
function today() { const d = new Date(); return [d.getFullYear(), d.getMonth() + 1, d.getDate()].map((n) => String(n).padStart(2, "0")).join("-"); }
function nice(date) {
  const m = String(date || "").match(/^(\d{4})-(\d\d)-(\d\d)$/);
  return m ? new Date(m[1], m[2] - 1, m[3]).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" }) : String(date || "");
}
function esc(s) { return String(s ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`); }
let toastTimer;
function toast(message) {
  const t = $("toast");
  t.textContent = message;
  if (t.matches(":popover-open")) t.hidePopover();
  t.showPopover();                 // a popover sits above open forms
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.hidePopover(), 2500 + message.length * 45);
}

// ---------- opening door: the words fly in and settle, a tap swings the door open ----------
async function playIntro() {
  const intro = $("intro"), gate = $("auth-screen"), bar = document.querySelector("meta[name=theme-color]"), paper = bar.content;
  let n = 0;
  gate.inert = true;                         // nothing behind the door can be reached yet
  bar.content = "#053827";
  intro.querySelectorAll("p").forEach((p) => {
    const words = p.textContent.split(" ");
    p.setAttribute("aria-label", p.textContent);
    p.replaceChildren(...words.flatMap((w) => {
      const s = document.createElement("span"), side = Math.random() * 2 * Math.PI;
      s.className = "word"; s.textContent = w; s.setAttribute("aria-hidden", true);
      s.style.setProperty("--x", `${Math.cos(side) * 70}vw`);
      s.style.setProperty("--y", `${Math.sin(side) * 60}vh`);
      s.style.setProperty("--turn", `${Math.random() * 90 - 45}deg`);
      s.style.setProperty("--wait", `${n++ * 60}ms`);
      return [s, " "];
    }));
  });
  intro.style.setProperty("--last", `${n * 60 + 500}ms`);
  intro.onclick = () => {                    // works at any moment, even before the words settle
    if (intro.classList.contains("opening")) return;
    intro.classList.add("opening");
    bar.content = paper;
    gate.inert = false;
    setTimeout(() => intro.remove(), 900);
  };
  // Start once the lettering has arrived, but never keep anyone waiting for it.
  await Promise.race([document.fonts.load('40px "Young Serif"').catch(() => {}), new Promise((r) => setTimeout(r, 1200))]);
  intro.classList.add("fly");
}

function wire() {
  $("signin-btn").onclick = signIn;
  $("signout-btn").onclick = async () => { if (await ask("Sign out?", "Your boxes stay safe in Google Drive.", [["yes", "Sign out"], ["", "Stay signed in"]])) signOut(); };
  $("lock-btn").onclick = lockApp;
  $("back-btn").onclick = goBack;
  $("pin-reset").onclick = () => startPin(pinMode === "enter" ? "reset" : "enter");
  $("keypad").onclick = (e) => { const k = e.target.closest("button")?.dataset.k; if (k) pinKey(k); };
  document.addEventListener("keydown", (e) => {
    if ($("pin-screen").hidden || e.ctrlKey || e.metaKey) return;
    if (/^\d$/.test(e.key)) pinKey(e.key); else if (e.key === "Backspace") pinKey("back");
  });
  addEventListener("popstate", onPopState);

  document.querySelectorAll("[data-go]").forEach((b) => (b.onclick = () => showView(b.dataset.go)));
  document.querySelectorAll(".tab").forEach((t) => (t.onclick = () => { configTab = t.dataset.tab; render(); }));
  $("home-out-more").onclick = () => { configTab = "items"; filters.cfgBox = ALL; filters.cfgStatus = OUT; showView("configure"); };
  $("cfg-search").oninput = $("box-search").oninput = render;
  $("add-user-btn").onclick = () => openUser(null);
  $("add-box-btn").onclick = () => openBox(null);
  $("add-item-cfg-btn").onclick = () => openItem(null, filters.cfgBox);
  $("check-in-btn").onclick = () => openItem(null, currentBox, "place");
  $("add-item-box-btn").onclick = () => openItem(null, currentBox);
  $("check-out-btn").onclick = () => openItem(null, currentBox, "take");
  $("import-btn").onclick = () => $("import-file").click();
  $("import-file").onchange = importFile;
  $("report-current").onclick = () => chooseReport(ALL);
  $("report-by-year").onclick = () => chooseReport($("report-year").value);
  $("report-year").onchange = (e) => chooseReport(e.target.value);
  $("print-btn").onclick = printReport;
  $("archive-btn").onclick = () => toggleArchive("archive");
  $("cfg-archive-btn").onclick = () => toggleArchive("cfg-archive");
  $("find-btn").onclick = () => { lastFullSync = 0; refreshBoxes(0); };
  setInterval(() => { if (view === "access" && !document.hidden && !document.querySelector("dialog[open]")) refreshBoxes(FIND_EVERY); }, 2000);

  document.querySelectorAll("[data-close]").forEach((b) => (b.onclick = () => b.closest("dialog").close()));
  $("item-form").onsubmit = saveItem;
  $("i-delete").onclick = deleteItem;
  $("i-search").oninput = drawPicker;
  $("i-search").onkeydown = (e) => { if (e.key === "Enter") e.preventDefault(); };
  $("photo-local").onclick = () => $("i-file").click();
  $("i-file").onchange = (e) => setFile(e.target.files[0]);
  $("photo-camera").onclick = openCamera;
  $("photo-link").onclick = () => { $("i-link-field").hidden = false; $("i-photo-url").focus(); };
  $("i-photo-url").onchange = (e) => { draft.file = null; draft.photo = e.target.value.trim(); drawPhoto(); };
  $("cam-capture").onclick = capture;
  $("camera-dialog").addEventListener("close", onCameraClosed);

  $("user-form").onsubmit = saveUser;
  $("u-delete").onclick = deleteUser;
  $("box-form").onsubmit = saveBox;
  $("b-delete").onclick = deleteBox;
  $("b-invite").onclick = sendLink;
  $("user-dialog").addEventListener("close", () => { if ($("box-dialog").open) drawPeople(); });   // a new user can be added to the box at once

  // Coming back from Google Sheets: show what changed there.
  document.addEventListener("visibilitychange", async () => {
    if (document.hidden || !unlocked || document.querySelector("dialog[open]") || Date.now() - lastSync < 10000) return;
    lastSync = Date.now();
    lastFullSync = 0;
    await refreshBoxes();
  });
}

wire();
playIntro();
if (!window.NATIVE_APP && "serviceWorker" in navigator) navigator.serviceWorker.register("service-worker.js", { updateViaCache: "none" }).catch(console.error);

// ---------- updates ----------
// A home screen app can stay in memory for days, so switching back to it does not load a
// new version by itself. Before sign-in it reloads on its own; after that it asks first.
const MY_VERSION = window.APP_VERSION;
document.querySelectorAll(".version").forEach((p) => (p.textContent = `Version ${MY_VERSION}`));
let lastVersionCheck = 0;
async function checkVersion() {
  if (window.NATIVE_APP) return;             // the Play Store updates the Android app
  if (document.hidden || Date.now() - lastVersionCheck < 30000) return;
  lastVersionCheck = Date.now();
  const latest = await fetch("version.js?" + Date.now(), { cache: "no-store" }).then((r) => (r.ok ? r.text() : ""), () => "").then((t) => (t.match(/APP_VERSION = "(\d+)"/) || [])[1]);
  if (!latest || Number(latest) <= Number(MY_VERSION)) return;
  const waiting = !$("auth-screen").hidden && !$("signin-btn").disabled;
  if (waiting && sessionStorage.getItem("updatedTo") !== latest) {     // once only, so it can never loop
    sessionStorage.setItem("updatedTo", latest);
    return location.reload();
  }
  $("update").hidden = false;
}
$("update-btn").onclick = () => location.reload();
document.addEventListener("visibilitychange", checkVersion);
setInterval(checkVersion, 10 * 60 * 1000);
checkVersion();
(function waitForGoogle(tries) {
  if (window.google?.accounts?.oauth2) initAuth();
  else if (tries) setTimeout(waitForGoogle, 250, tries - 1);
})(80);
