# My Locker Tracker

A privacy-first PWA to catalogue what's in your safe-deposit lockers (jewelry, documents, valuables).

## The privacy promise (and how it's kept)
- Sign-in is **Google OAuth** with the **`drive.file`** scope — the app can only see files **it** created in your Drive, nothing else.
- All data (one JSON file + your photos) is stored in a **"Locker Tracker Data"** folder in **your own Google Drive**.
- There is **no backend server**. The app is just static files (HTML/CSS/JS). The developer stores nothing and cannot see your data.
- MFA is **your own Google account's 2-Step Verification** — free, nothing to build.

## Features
- **6-digit PIN lock** on top of Google sign-in (set on first run; stored hashed in your Drive, so it syncs across devices). Lock button in the header; "Reset PIN" available once signed in.
- **Home screen with 3 sections:**
  1. **Configure** — manage **Users** (family members + role), **Lockers** (add / rename / delete), and **Items**.
  2. **Access Locker** — pick a locker → see its items → add / remove.
  3. **PDF Report** — formatted inventory you print or **Save as PDF** (per locker or all, filter by status).
- Each item: name, locker, **In locker / Taken out** status, auto-filled placed/taken dates, photo, notes.
- Snap a photo on your phone when adding an item — saved straight to your Drive.
- Installable to the home screen; opens offline (data syncs when online).

## Files
| File | Purpose |
|------|---------|
| `index.html` | App shell / markup |
| `styles.css` | Styling (mobile-first) |
| `app.js` | All logic: Google auth + Drive storage + UI |
| `config.js` | **You edit this** — paste your Google Client ID |
| `manifest.webmanifest` | PWA metadata (installable) |
| `service-worker.js` | Offline app-shell cache (never caches your data) |
| `icon.svg` | App icon |
| `SETUP.md` | Step-by-step first-time setup |

## Setup
See **[SETUP.md](SETUP.md)** — about 15 minutes, all free.

## Roadmap to the App Store (later)
1. Validate as a PWA (this repo) — free, no Apple fee.
2. Wrap with **Capacitor** to get native iOS/Android projects that load these same files.
3. Apple Developer Program **$99/yr**; Google Play **$25 one-time**.
4. Apple note: if you offer Google Sign-In you must also offer **Sign in with Apple**.
5. Sell for $1.99 one-time via the normal store listing (Apple takes 15% under the Small Business Program).

## Known limits of this MVP
- Photos load one-by-one from Drive (fine for a monthly-use catalogue; could add thumbnail caching later).
- Single shared data file per user (no multi-device conflict handling — safe for one person editing at a time).
- Icon is a simple SVG; replace with a polished PNG set before any store submission.
