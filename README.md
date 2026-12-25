# My Locker Tracker

A phone-friendly web app that lists what is in your safe deposit boxes and what is checked out.

## Where the data lives
- Everything is kept in **your own Google Drive**, in a folder called **Locker Tracker Data**. There is no server of ours: the app is plain HTML, CSS and JavaScript that talks to Google from your browser.
- Each box gets its own folder, `MyLT_Safe-Deposit-Box-<name>-<year>`, holding one Google Sheet (`MyLT_Active_<name>`) and that box's photos. Access users get that folder as Editor, View users as Viewer.
- Deleting a box erases nothing: the Sheet becomes `MyLT_Deleted_<name>` and the folder becomes `Old_MyLT_Safe-Deposit-Box-...`. Deleted boxes can be viewed from a button in Access Box.
- A small file, `locker-tracker-data.json`, remembers your boxes, users and PIN (stored as a salted hash).
- Google permissions requested: `drive.file` (files the app creates), `spreadsheets`, and `drive.metadata.readonly`, used only to find boxes under Shared with me. It exposes file names and details, not contents, and the app works without it. Google words `spreadsheets` broadly, as access to your Google Sheets. The app only opens the Sheets you add as boxes.
- The 6-digit PIN is a screen lock. It does not encrypt the Sheet; your Google account protects that.

## What it does
- **Access Box**: open a box, search it, check valuables in or out.
- **Create / Edit / Delete**: users, safe deposit boxes (with address and sharing) and valuables (with photo and notes).
- **Report**: print or save an inventory.
- Edits work both ways. The app re-reads the Sheet and changes one row at a time, so it does not overwrite what someone typed in Google Sheets.

## Files
| File | Purpose |
|------|---------|
| `index.html`, `styles.css`, `app.js` | The app |
| `config.js` | Your Google Client ID |
| `manifest.webmanifest`, `icon-*.png`, `apple-touch-icon.png` | Home screen install |
| `service-worker.js` | Lets the app open offline; never stores your data |
| `logo.webp` | Original logo; `logo-full.webp` and `shield.webp` are cut from it |

First-time setup is in [SETUP.md](SETUP.md).

## Before any app store release
- Google must verify the app. `drive.metadata.readonly` is a restricted permission, which means a stricter review and possibly a paid security assessment. Removing `FIND_SCOPE` from `app.js` avoids that; shared boxes would then be added by link.
- Wrap the app with Capacitor. Google sign-in needs a native plugin there, because Google blocks it inside app web views.
- Apple Developer Program is $99 a year; Google Play is $25 once. Apple also expects a privacy-focused sign-in option next to Google.
