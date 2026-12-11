# Permission justifications

Chrome Web Store asks for a justification per declared permission.
Paste these directly into the upload form's "Privacy practices" tab.

---

## `storage`

**Justification:**

The extension uses `chrome.storage.local` to persist:

1. The in-progress audit state and the last 20 audit runs (URL, scorecard
   version, timestamp, pass/fail summary) so reopening the popup mid-audit
   immediately shows live progress, and so the report page can display run
   history after a restart. Audited URLs, domains, and page contents stay
   strictly on-device and are never transmitted.
2. User crawl preferences (`a14y:settings`), including the anonymous usage
   telemetry opt-out setting and first-run notice state, plus a locally
   generated persistent random UUID (`a14y:device-id`).

Anonymous usage telemetry is enabled by default and can be opted out of at
any time in the extension Options page (or from the first-run notice banner).
When enabled, the extension sends anonymized events (`ext_installed`,
`ext_audit_started`, `ext_audit_completed` with bucketed score/page
count/duration, `ext_audit_error` with error class and phase only,
`ext_settings_changed` with setting field name only and never telemetry
toggle changes, and aggregate `scorecard_check_result` counts) to Google
Analytics 4 keyed by `a14y:device-id`. Audited URLs, domains, page contents,
and error messages are never transmitted off-device. See
https://a14y.dev/privacy/ for full details.

## `activeTab`

**Justification:**

Reads the URL of the currently active tab so "Check this page" defaults
to auditing the page the user is looking at. Only the URL is accessed;
page contents are fetched by the crawler independently via a normal
HTTP request, not via tab content scripts.

## `alarms`

**Justification:**

Schedules short periodic keepalive pings during long site crawls. MV3
service workers have an idle-timeout that can terminate a crawl
mid-run; the alarm wakes the SW before that timeout fires so the
offscreen document can finish a multi-minute audit.

## `offscreen`

**Justification:**

Runs the audit engine in an offscreen document so long crawls survive
the service-worker 30-second lifetime cap. The offscreen doc has no UI;
it exists purely to host the core scoring logic in a context Chrome
won't kill unpredictably.

## `host_permissions: <all_urls>`

**Justification:**

The "Scan whole site" feature crawls from the entry URL following
same-origin links — the user explicitly chooses the origin to audit, so
the extension needs permission to fetch pages on any origin the user
points it at. Audited URLs, domains, and fetched page contents are never
transmitted off-device and are only retained locally in
`chrome.storage.local` as part of the run summary (see the `storage`
justification). Separately, unless opted out in Options, the extension
sends anonymous usage telemetry (`ext_installed`, `ext_audit_started`,
`ext_audit_completed`, `ext_audit_error`, `ext_settings_changed`, and
aggregate `scorecard_check_result` events, tied to the locally generated
random UUID `a14y:device-id`) to Google Analytics 4; none of those events
include audited URLs, domains, or page contents (see
https://a14y.dev/privacy/). Audits are read-only; the extension never
submits forms or writes to the sites it audits.

Because this mirrors behavior a user can achieve by opening those pages
in a tab themselves, the intent is "act on any site the user asks me
to," not "observe all browsing." Nothing runs in the background; audits
start only when the user clicks one of the two buttons in the popup.
