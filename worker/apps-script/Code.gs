/**
 * OPTIONAL fallback: push Calendar / the notices Doc / recent Gmail metadata to the Worker's signed /ingest
 * endpoint from the student's own Google account, with Apps Script. Use ONLY if the school Workspace blocks the
 * Worker's direct OAuth access. If Apps Script or external requests are blocked by the administrator, do not
 * work around that: keep the existing ChatGPT source collection and have it POST the same JSON instead.
 *
 * Setup: script.google.com → new project → paste this file → Project Settings → Script properties:
 *   WORKER_URL      https://morning-brief.<subdomain>.workers.dev
 *   INGEST_SECRET   the same value as the Worker secret INGEST_SECRET
 *   NOTICES_DOC_ID  <the id from the notices document URL>
 * Then add a time-driven trigger for pushAll() between 05:00 and 05:30 Asia/Qatar (set the project time zone).
 *
 * Scopes requested: calendar.readonly, documents.readonly, gmail.readonly, script.external_request.
 * Only metadata + 300-char snippets of Gmail are sent; full bodies never leave Google.
 */
function pushAll() {
  const p = PropertiesService.getScriptProperties();
  const url = p.getProperty('WORKER_URL'), secret = p.getProperty('INGEST_SECRET');
  if (!url || !secret) throw new Error('WORKER_URL / INGEST_SECRET not set');
  // Each source is pushed independently so one failure (e.g. Gmail) never blocks the others.
  const jobs = [
    ['calendar', function () { return { events: calendar_() }; }],
    ['notices', function () { return { text: DocumentApp.openById(p.getProperty('NOTICES_DOC_ID')).getBody().getText() }; }],
    ['gmail', function () { return { messages: gmail_() }; }],
  ];
  const errors = [];
  jobs.forEach(function (j) {
    try { post_(url, secret, j[0], j[1]()); console.log('ok: ' + j[0]); }
    catch (e) { errors.push(j[0] + ': ' + e.message); }
  });
  if (errors.length) throw new Error(errors.join(' | '));
}

function calendar_() {
  const now = new Date(), end = new Date(now.getTime() + 8 * 86400000);
  const start = new Date(now); start.setHours(0, 0, 0, 0);
  return CalendarApp.getDefaultCalendar().getEvents(start, end).slice(0, 60).map(function (e) {
    return { id: e.getId(), title: e.getTitle(), start: e.isAllDayEvent() ? Utilities.formatDate(e.getAllDayStartDate(), 'Asia/Qatar', 'yyyy-MM-dd') : e.getStartTime().toISOString(),
      end: e.isAllDayEvent() ? Utilities.formatDate(e.getAllDayEndDate(), 'Asia/Qatar', 'yyyy-MM-dd') : e.getEndTime().toISOString(),
      allDay: e.isAllDayEvent(), location: e.getLocation() || undefined };
  });
}

function gmail_() {
  return GmailApp.search('newer_than:3d -category:promotions -category:social', 0, 15).map(function (t) {
    const m = t.getMessages().slice(-1)[0];
    const from = m.getFrom(); const addr = (/<([^>]+)>/.exec(from) || [, from])[1];
    return { messageId: m.getId(), threadId: t.getId(), subject: m.getSubject(), fromDomain: String(addr.split('@')[1] || '').toLowerCase(),
      receivedAt: m.getDate().toISOString(), link: t.getPermalink(), snippet: m.getPlainBody().replace(/\s+/g, ' ').slice(0, 300) };
  });
}

function post_(url, secret, source, payload) {
  // Escape every non-ASCII UTF-16 unit as \uXXXX so the signed text and the bytes sent are identical ASCII,
  // whatever Apps Script does with encodings (emoji, curly quotes, a snippet cut mid-surrogate-pair, ...).
  const body = JSON.stringify(payload).replace(/[\u007f-￿]/g, function (c) { return '\\u' + ('0000' + c.charCodeAt(0).toString(16)).slice(-4); });
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = Utilities.computeHmacSha256Signature(ts + '.' + source + '.' + body, secret)
    .map(function (b) { return ('0' + (b & 0xff).toString(16)).slice(-2); }).join('');
  const res = UrlFetchApp.fetch(url + '/ingest/' + source, { method: 'post', contentType: 'application/json', payload: body,
    headers: { 'X-Timestamp': ts, 'X-Signature': sig }, muteHttpExceptions: true });
  if (res.getResponseCode() !== 200) throw new Error(source + ' ingest failed: HTTP ' + res.getResponseCode() + ' ' + res.getContentText().slice(0, 60));
}
