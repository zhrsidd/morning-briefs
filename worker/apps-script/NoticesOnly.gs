/**
 * Notices-only handoff: reads the (non-public) Form Time Notices Google Doc with the owner's own Google account and
 * pushes its plain text to the Worker's signed /ingest/notices endpoint. It does NOT touch Calendar or Gmail, so the
 * one-time consent only asks for Docs (read) + external requests. If Apps Script or external requests are blocked by
 * the Workspace administrator, do not work around that; ask the administrator or use the ChatGPT /ingest fallback.
 *
 * Setup (script.google.com -> New project, or Extensions -> Apps Script from inside the notices Doc):
 *   1. Paste this file as Code.gs.
 *   2. Project Settings -> Time zone: Asia/Qatar. Script properties (add each):
 *        WORKER_URL      https://morning-brief.<subdomain>.workers.dev
 *        INGEST_SECRET   the same value as the Worker secret INGEST_SECRET
 *        NOTICES_DOC_ID  the id from the Doc URL (optional if the script is bound to the Doc)
 *   3. Run pushNotices() once from the editor and approve the consent screen; check the log says "ok".
 *   4. Triggers -> Add trigger -> pushNotices, time-driven, day timer, 05:00 to 05:30 (Qatar time).
 *
 * Optional hardening: Project Settings -> "Show appsscript.json" and set
 *   "oauthScopes": ["https://www.googleapis.com/auth/documents.readonly", "https://www.googleapis.com/auth/script.external_request"]
 * (if a read then fails with a scope error, delete that line; the script never writes to the Doc).
 */
function pushNotices() {
  var p = PropertiesService.getScriptProperties();
  var url = p.getProperty('WORKER_URL'), secret = p.getProperty('INGEST_SECRET');
  if (!url || !secret) throw new Error('WORKER_URL / INGEST_SECRET not set');
  var id = p.getProperty('NOTICES_DOC_ID') || DocumentApp.getActiveDocument().getId();
  var text = DocumentApp.openById(id).getBody().getText();
  if (!text || !text.trim()) throw new Error('document text is empty; not pushing');
  // Escape non-ASCII as \uXXXX so the signed text and the bytes sent are identical ASCII (encoding-proof).
  var body = JSON.stringify({ text: text }).replace(/[\u007f-￿]/g, function (c) { return '\\u' + ('0000' + c.charCodeAt(0).toString(16)).slice(-4); });
  var ts = String(Math.floor(Date.now() / 1000));
  var sig = Utilities.computeHmacSha256Signature(ts + '.notices.' + body, secret)
    .map(function (b) { return ('0' + (b & 0xff).toString(16)).slice(-2); }).join('');
  var res = UrlFetchApp.fetch(url.replace(/\/+$/, '') + '/ingest/notices', {
    method: 'post', contentType: 'application/json', payload: body,
    headers: { 'X-Timestamp': ts, 'X-Signature': sig }, muteHttpExceptions: true });
  if (res.getResponseCode() !== 200) throw new Error('notices ingest failed: HTTP ' + res.getResponseCode());
  console.log('ok: pushed ' + text.length + ' characters');
}
