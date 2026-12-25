# Setup — Locker Tracker (≈15 minutes, all free)

You'll do three things: (1) create a free Google OAuth Client ID, (2) host the files on a free HTTPS host, (3) paste the Client ID into `config.js`. No credit card, no server.

---

## Step 1 — Create a Google OAuth Client ID (free)

This is what lets people sign in with Google and store data in **their own** Drive.

1. Go to **https://console.cloud.google.com/** and sign in.
2. Top bar → **Select a project** → **New Project** → name it `Locker Tracker` → **Create**.
3. In the search bar, open **Google Drive API** → click **Enable**. Then do the same for **Google Sheets API** (each locker is a Google Sheet, so the app needs both).
4. Left menu → **APIs & Services → OAuth consent screen**:
   - User type: **External** → **Create**.
   - App name: `Locker Tracker`. User support email: your email. Developer contact: your email. **Save and continue**.
   - **Scopes** page: just **Save and continue** (the app requests `drive.file` and `spreadsheets` at runtime — no need to add them here). `drive.file` is non-sensitive; `spreadsheets` is a **sensitive** scope, which is fine for Test users (they just see an "unverified app" notice). You'd only need Google verification before publishing to the general public.
   - **Test users**: add the Gmail addresses of your family members (while the app is in "Testing", only these can sign in — up to 100). **Save and continue**.
5. Left menu → **APIs & Services → Credentials → Create Credentials → OAuth client ID**:
   - Application type: **Web application**.
   - Name: `Locker Tracker Web`.
   - **Authorized JavaScript origins** → add the exact URL where you'll host the app, e.g.
     - `https://YOURNAME.github.io` (GitHub Pages), or
     - `https://YOUR-SITE.netlify.app`, and
     - `http://localhost:8000` (for local testing).
   - **Create**. Copy the **Client ID** (ends in `.apps.googleusercontent.com`).

> ⚠️ The origin must match **exactly** (scheme + domain, no path). If sign-in fails with `redirect_uri_mismatch` or `origin not allowed`, this is almost always the cause.

---

## Step 2 — Paste the Client ID

Open **`config.js`** and replace `PASTE_YOUR_CLIENT_ID_HERE` with your Client ID:

```js
GOOGLE_CLIENT_ID: "1234567890-abc123.apps.googleusercontent.com",
```

---

## Step 3 — Host it (pick one, both free + HTTPS)

A PWA needs HTTPS, so it can't run from a `file://` path or Google Sites. Use either:

### Option A — Netlify Drop (easiest, no account needed to try)
1. Go to **https://app.netlify.com/drop**.
2. Drag the whole `locker-tracker` folder onto the page.
3. It gives you a URL like `https://random-name.netlify.app`. Put **that** URL in Step 1's Authorized origins (then redeploy if needed).

### Option B — GitHub Pages
1. Create a free GitHub account → new repository → upload these files.
2. **Settings → Pages →** Source: `main` branch, `/root` → **Save**.
3. Your URL is `https://YOURNAME.github.io/REPO/`. Use the origin `https://YOURNAME.github.io` in Step 1.

### Local testing first (optional)
From this folder, run a tiny web server and open `http://localhost:8000`:
```
python -m http.server 8000
```
(Add `http://localhost:8000` to the Authorized origins to test sign-in locally.)

---

## Step 4 — Use it
- Open your hosted URL, tap **Sign in with Google**, approve the one-time consent.
- In **Create / Edit / Delete ▸ Safe Deposit Boxes**, add a locker — the app creates a **Google Sheet** for it in a **"Locker Tracker Data"** folder in *your* Drive (plus one small JSON file that just remembers your lockers + PIN).
- Set up valuables with **Configure New Valuable**; check them in or out in **Access Box** (dates fill automatically). Edits sync to the Google Sheet, and edits made directly in the Sheet show up in the app.
- **Share a box:** when adding or editing it under Create / Edit / Delete, tap people under **Access users** (can change things) or **View users** (can only look). Save them first under Create / Edit / Delete, Users. Anyone who will open the app must also be a **Test user** in Google Cloud.
- **Install to home screen:** phone browser → Share/menu → *Add to Home Screen*.

## Text-message MFA (free, via Google 2-Step Verification)
The app has two layers of protection: the **6-digit PIN** inside the app, plus **Google sign-in**. To add a texted code (SMS MFA) at sign-in, each family member turns on **2-Step Verification** on their own Google account — nothing to build or pay for:

1. Go to **https://myaccount.google.com/security**
2. Under **How you sign in to Google**, open **2-Step Verification** → **Get started**.
3. Enter the phone number → choose **Text message** → verify the code Google sends → **Turn on**.

After that, signing in to the app (which uses Google sign-in) will text them a code when Google asks for it. That's real SMS MFA, on top of the app's PIN, at no cost.

## Share with family
While in "Testing" mode, only the Gmail addresses you listed as **Test users** can sign in — that's your family. Each person's own Google 2-Step Verification (above) is their text-message MFA. Nothing to build.
To open it to anyone (publishing), you'd click **Publish app** on the consent screen and complete Google's verification for the `spreadsheets` scope. For family use you stay in **Testing** mode and skip all of that.

---

## Monthly report by email (free, optional)
The app has no server, so it can't send anything while it is closed. A small script in your own Google account does it instead. Each person who owns boxes sets this up once; the people they share with need do nothing.

1. Open **https://script.google.com** with the Google account that owns the boxes → **New project**.
2. Delete what is there and paste all of [automation/monthly-report.gs](automation/monthly-report.gs). Press **Save**.
3. In the menu at the top choose **sendTestToMe** → **Run**. Google asks for permission; because this is your own private script it says "Google hasn't verified this app". Choose **Advanced**, then **Go to (project name)**, and allow it.
4. Check your inbox. The test sends every report to you only.
5. Choose **turnOn** → **Run**. Reports now go out on the 1st of every month, around 8 in the morning. **turnOff** stops them.

You get **My Active Safebox**. Each Access user gets **My Shared Safebox** with only the boxes shared with them. The day, the hour and whether Access users are included can be changed in the first lines of the script.

---

## Later: App Store / Play Store
When you're ready, wrap this exact folder with **Capacitor** (`npx cap add ios` / `android`) — it loads these same files in a native shell. You reuse ~all the code. You'll then need an Apple Developer account ($99/yr) and/or Google Play ($25 one-time). See README for notes.
