/**
 * My Locker Tracker: monthly report by email.
 *
 * Runs in YOUR Google account (script.google.com), so nothing leaves Google.
 * For every box you own (Sheets named MyLT_Active_...):
 *   - you get one email with all your boxes: "My Active Safebox"
 *   - each Access user gets one email with the boxes you share with them: "My Shared Safebox"
 * View users and deleted boxes are left out.
 *
 * How to use it: choose a function in the menu at the top, then press Run.
 *   1. sendTestToMe    sends both kinds of report to you only
 *   2. turnOn          sends the reports by itself every month
 *   3. turnOff         stops it
 */

const DAY_OF_MONTH = 1;            // 1 to 28
const HOUR = 8;                    // 0 to 23, in the script's time zone
const SEND_TO_ACCESS_USERS = true; // false: only you get the report
const APP_LINK = 'https://alcloud365-hue.github.io/my-locker-tracker/';

function sendTestToMe() { sendReports_(true); }
function sendMonthlyReport() { sendReports_(false); }

function turnOn() {
  turnOff();
  ScriptApp.newTrigger('sendMonthlyReport').timeBased().onMonthDay(DAY_OF_MONTH).atHour(HOUR).create();
  console.log('On. Reports go out on day ' + DAY_OF_MONTH + ' of every month, around ' + HOUR + ':00.');
}
function turnOff() {
  ScriptApp.getProjectTriggers()
    .filter((t) => t.getHandlerFunction() === 'sendMonthlyReport')
    .forEach((t) => ScriptApp.deleteTrigger(t));
}

// ---------------------------------------------------------------- the work

function sendReports_(test) {
  const me = Session.getEffectiveUser().getEmail();
  const boxes = myBoxes_(me);
  if (!boxes.length) { console.log('No MyLT_Active_ boxes were found in your Google Drive.'); return; }

  const mails = [{ to: me, title: 'My Active Safebox', boxes: boxes }];
  if (SEND_TO_ACCESS_USERS) {
    const people = [...new Set(boxes.flatMap((b) => b.accessUsers))];
    people.forEach((p) => mails.push({ to: p, title: 'My Shared Safebox', boxes: boxes.filter((b) => b.accessUsers.includes(p)) }));
  }
  mails.forEach((m) => {
    try {
      const mail = buildMail_(m, me, test);
      MailApp.sendEmail({ to: test ? me : m.to, subject: mail.subject, body: mail.text, htmlBody: mail.html, inlineImages: mail.images, name: 'My Locker Tracker' });
      console.log('Sent "' + m.title + '" to ' + (test ? me + ' (test; would go to ' + m.to + ')' : m.to));
    } catch (e) { console.error('Could not send to ' + m.to + ': ' + e); }   // the others still go out
  });
}

function myBoxes_(me) {
  const files = DriveApp.searchFiles("title contains 'MyLT_Active_' and mimeType = 'application/vnd.google-apps.spreadsheet' and trashed = false and 'me' in owners");
  const boxes = [];
  while (files.hasNext()) {
    const file = files.next();
    if (!file.getName().startsWith('MyLT_Active_')) continue;
    const about = file.getDescription() || '';
    const parents = file.getParents();
    const place = parents.hasNext() ? parents.next() : file;       // boxes are shared by folder
    boxes.push({
      name: file.getName().slice('MyLT_Active_'.length),
      address: (about.match(/^Address: (.*)$/m) || [])[1] || '',
      number: (about.match(/^Safe Box Number: (.*)$/m) || [])[1] || '',
      accessUsers: [...new Set(place.getEditors().map((u) => u.getEmail()).filter((e) => e && e.toLowerCase() !== me.toLowerCase()))],
      items: readItems_(file.getId()),
    });
  }
  return boxes.sort((a, b) => a.name.localeCompare(b.name));
}

function readItems_(id) {
  const rows = SpreadsheetApp.openById(id).getSheets()[0].getDataRange().getDisplayValues();
  if (rows.length && /^(item|valuable)$/i.test(String(rows[0][0]).trim())) rows.shift();
  return rows.filter((r) => String(r[0]).trim()).map((r) => ({
    name: r[0], out: /^(taken|checked)[ -]?out$/i.test(String(r[1]).trim()), dateIn: r[2] || '', dateOut: r[3] || '', notes: r[4] || '', photo: r[5] || '',
  })).sort((a, b) => a.name.localeCompare(b.name));
}

function buildMail_(m, me, test) {
  const zone = Session.getScriptTimeZone(), images = {};
  const month = Utilities.formatDate(new Date(), zone, 'MMMM yyyy');
  const all = m.boxes.flatMap((b) => b.items), out = all.filter((i) => i.out).length;
  const serif = "font-family:Georgia,'Times New Roman',serif;font-weight:normal;color:#053827;";
  const stat = (n, label, bg, ink) => `<td width="33%" style="padding:14px 8px;background:${bg};color:${ink};text-align:center;border-radius:8px;font-size:14px"><span style="font-size:28px;font-weight:bold">${n}</span><br>${label}</td>`;

  const card = (i) => {
    const cid = photo_(i.photo, images);
    const pic = cid ? `<img src="cid:${cid}" width="96" alt="" style="display:block;width:96px;border-radius:6px">` : `<div style="width:96px;height:72px;background:#f4e8c6;border-radius:6px"></div>`;
    const lines = [i.dateIn && 'In: ' + nice_(i.dateIn), i.dateOut && 'Out: ' + nice_(i.dateOut), i.notes].filter(Boolean).map(esc_).join('<br>');
    return `<tr><td width="96" valign="top" style="padding:12px 14px 12px 0;border-top:1px solid #dcd6c0">${pic}</td>
      <td valign="top" style="padding:12px 0;border-top:1px solid #dcd6c0;font-size:14px;line-height:1.5;color:#55645b"><b style="font-size:16px;color:#14261e">${esc_(i.name)}</b><br><b style="color:${i.out ? '#9a3412' : '#0b4a35'}">${i.out ? 'Checked-Out' : 'In Safe'}</b>${lines ? '<br>' + lines : ''}</td></tr>`;
  };
  const box = (b) => `<h2 style="${serif}font-size:21px;margin:30px 0 2px">${esc_(b.name)}</h2>
    <p style="margin:0 0 10px;font-size:14px;color:#55645b">${esc_([b.address, b.number && 'Safe Box Number ' + b.number].filter(Boolean).join('. '))}</p>
    <table width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse">${b.items.map(card).join('') || '<tr><td style="font-size:14px;color:#55645b">Nothing is listed in this box yet.</td></tr>'}</table>`;

  const html = `<div style="background:#fefbee;padding:20px 10px;font-family:Arial,Helvetica,sans-serif;color:#14261e"><div style="max-width:600px;margin:0 auto">
    <div style="background:#053827;border-bottom:4px solid #dcb65a;border-radius:8px 8px 0 0;padding:22px 24px"><h1 style="${serif}color:#fefbee;font-size:26px;margin:0">${m.title}</h1><p style="margin:6px 0 0;color:#dfe6d6;font-size:14px">${month}${m.to === me ? '' : '. Shared by ' + esc_(me)}</p></div>
    <div style="background:#ffffff;border:1px solid #dcd6c0;border-top:0;border-radius:0 0 8px 8px;padding:20px 24px">
      ${test ? `<p style="margin:0 0 14px;font-size:14px;color:#9a3412">This is a test. It would be sent to ${esc_(m.to)}.</p>` : ''}
      <table width="100%" cellpadding="0" cellspacing="6"><tr>${stat(all.length, 'Total', '#f4e8c6', '#6b4d0e')}${stat(all.length - out, 'In Safe', '#e2efe5', '#0b4a35')}${stat(out, 'Checked-Out', '#fbe5d7', '#9a3412')}</tr></table>
      ${m.boxes.map(box).join('')}
      <p style="margin:28px 0 4px"><a href="${APP_LINK}" style="display:inline-block;padding:13px 22px;background:#053827;color:#fefbee;text-decoration:none;border-radius:4px;font-weight:bold">Open My Locker Tracker</a></p>
    </div></div></div>`;
  const text = m.title + ', ' + month + '\n' + m.boxes.map((b) => '\n' + b.name + '\n' + b.items.map((i) => '- ' + i.name + ': ' + (i.out ? 'Checked-Out' : 'In Safe')).join('\n')).join('\n') + '\n\n' + APP_LINK;
  return { subject: `${test ? 'Test: ' : ''}${m.title}, ${month}`, html: html, text: text, images: images };
}

// Small copies of the photos travel inside the email, so the originals stay private.
function photo_(link, images) {
  const id = (String(link).match(/\/d\/([\w-]{20,})/) || String(link).match(/[?&]id=([\w-]{20,})/) || [])[1];
  if (!id || Object.keys(images).length >= 150) return '';
  const cid = 'p' + id.replace(/\W/g, '');
  if (images[cid]) return cid;
  try {
    const small = DriveApp.getFileById(id).getThumbnail();
    if (!small) return '';
    images[cid] = small;
    return cid;
  } catch (e) { return ''; }
}

function nice_(s) {
  const d = String(s).match(/^(\d{4})-(\d\d)-(\d\d)$/);
  return d ? Utilities.formatDate(new Date(d[1], d[2] - 1, d[3], 12), Session.getScriptTimeZone(), 'MMM d, yyyy') : String(s);
}
function esc_(s) { return String(s).replace(/[&<>"']/g, (c) => '&#' + c.charCodeAt(0) + ';'); }
