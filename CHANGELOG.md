# Changelog

## 0.9.1

- HR figures for fixed periods only: `sick_leave_by_group` and
  `turnover_by_group` take one whole calendar month (`fromMonth` and
  `toMonth` the same, or only one of them), one calendar quarter
  (`2026-07` to `2026-09`) or one calendar year (`2026-01` to `2026-12`)
  that has ended, and refuse any other span with a short message listing
  the choices. So no answer is finer than one whole month, and two answers
  can no longer be subtracted to give a part of a period. `period` now has `kind` (month, quarter or year). The default
  for turnover is the last whole calendar year (was the last twelve months).
- `tenure_by_group` counts on the last day of a month that has ended only;
  the default is the end of the last whole month (was today). The average
  is in whole years (was one decimal), so the answers at two month-ends
  cannot be subtracted to give the length of service of one person who came
  or left.
- Lines that are not one department have `name` null and only their neutral
  `kind` (`no_department`, `other`), and a department without a name has
  `name` null, in place of the English names "No department", "Other
  departments" and "Unnamed department".

## 0.9.0 (2026-12-15)

- In all three HR figures: external people (employment `type` `EXTERNAL`) are
  not counted, an answer where not everything could be read has no figure,
  and "today" is the date in Denmark, as in the other servers' HR figures.

- Gateway: three HR figures for departments of at least five persons, each
  with a fixed form (`outputSchema` and `structuredContent`), `riskLevel:
  'read'`, not `self` and not `broad`. They take no person and no group:
  every answer has every department and the company total.
  - `sick_leave_by_group`: sick leave in percent for whole calendar months
    that have ended (`fromMonth`, `toMonth`; default the last whole month; at
    most 12, and no further back than Personio gives holidays). Own sickness
    is every absence type whose `category` is `SICK_LEAVE`, except a type
    whose name is about a child, a relative, pregnancy or parental leave; the
    answer names the types counted (`sickLeaveTypes`) and those left out
    (`excludedSickLeaveTypes`). Vacation is not deducted from the planned
    hours. Sick hours
    come from `GET /v2/absence-periods/{id}/breakdowns` (Personio's own count
    per day; a day-based type is turned into hours with the weekly hours /
    5); only approved periods (`APPROVED`) count, not `PENDING`,
    `SUBSTITUTE_REQUESTED` or `DELETION_PENDING`. Planned hours are the
    employment's `weekly_working_hours` spread over Monday to Friday on the
    days the person was employed, less holidays from `GET /v2/holidays` (half
    days count half); for someone working fewer than five days a week that is
    an approximation, and the description says so. A person without weekly hours is left out and counted
    in `personsWithoutHours`.
  - `turnover_by_group`: leavers / ((employed on the first day + employed on
    the last day) / 2) * 100, for whole calendar months that have ended
    (default the last 12; at most 36), with `leavers` and
    `leaversInFirstYear`. The end of an employment is `employment_end_date`,
    or `termination.termination_date` when there is none; the termination's
    type and reason are never read. Employments that follow on the next day
    are one, so a move or a new contract is not leaving.
  - `tenure_by_group`: the average years (one decimal) from the start of the
    current employment, today or on the last day of a month that has ended
    (`asOfMonth`).
  - The grouping is the department (org unit of type `department`) on the
    person's latest employment in the period; Personio's API has no history
    of moves. Departments under five are merged into "Other departments";
    if that is still under five it goes into the smallest department shown
    (`kind: 'department_and_other'`); fewer than five in the company gives
    no figure and a note. A month not yet over gives no figure.
  - They read `GET /v2/persons` (up to 2,000), `GET
    /v2/persons/{id}/employments` per person and `GET /v2/org-units`
    (departments); nothing of a person leaves the server.

## 0.8.0 (2026-12-14)

- Gateway: `list_absences` and `list_my_absences` answer in a fixed form,
  declared as `outputSchema` in `personioGatewayTools` and
  `personioToolCatalog` (catalog entries carry `outputSchema` when a tool has
  one). `items` are now one row per absence period with the person's name
  (read by id from `GET /v2/persons`, 50 ids per request, added to the tools'
  `upstream`), `startDate`/`endDate` (`YYYY-MM-DD`), `allDay`, `start`/`end`
  as ISO 8601 with the offset of the period's timezone for a period with
  times of day, `halfDayStart`/`halfDayEnd`, `calendarDays` (half days as
  0.5), `minutes`, `status` (Personio's approval code) and `timezone`,
  sorted by start day and name; plus `period`, `totals` (persons, periods,
  pending, approved), `totalRows`, `complete` and `nextCursor` (now `null`
  on the last page). A value Personio did not give is `null`. The absence
  type and comment stay out. The input and the tool names are unchanged.
  A daily period runs from midnight to midnight; any other time of day makes
  it an hourly period with `start`/`end` and `minutes`. A time in the gap
  when clocks go forward gives `null`; one that occurs twice is read in
  standard time. An open period is one with `ends_at: null`. A row without
  its id, start or person, with an `ends_at` missing or unreadable, or
  ending before it starts, is left out and makes `complete` false, as does
  another page.
- Gateway: the form is checked on the final, redacted answer; one that does
  not fit goes on as text only (`OUTPUT_NOT_IN_FORM_NOTE`), without
  `structuredContent`.

## 0.7.1 (2026-11-30)

- CI and publish workflows check out the code with `persist-credentials: false`,
  so the GitHub token is not left in the checkout. No change to the server itself.

## 0.7.0 (2026-11-29)

- Gateway: four deletes of a period without history, `riskLevel:
  'destructive'`: `delete_absence`, `delete_attendance`, and the self tools
  `delete_my_absence` and `delete_my_attendance` (only the person's own
  period). Each reads the period first. An absence is deleted only when its
  approval status is `PENDING` and it has not begun in its own timezone; an
  attendance period only when its status is `PENDING`, and a break only when
  `is_auto_generated` is `false`. A field left out (status, start, timezone,
  type, person) refuses the delete; nothing is sent. After the delete the
  period is read again: 404 gives `deleted: true`, an absence with
  `DELETION_PENDING` gives `waitingForApproval: true`, anything else
  `deleted: 'unknown'`, each with a fixed note; the summary never says
  deleted without it being so. Off unless the host
  enables writes, and not run when the audit start record is refused, like
  the writes.

## 0.6.0 (2026-11-22)

- Gateway: acting as the person. The call context takes `actAs: { email,
  name? }` (`src/act-as.ts`, as in mcp-server-template). Five self tools,
  marked `self: true` in the catalog, work only on that person, found by
  work email (exactly one person, not inactive): `get_my_profile`,
  `list_my_absences`, `list_my_attendances`, `create_my_absence` and
  `create_my_attendance`. Their input never names a person. No single
  active person with the email gives `actAsRefused: 'no_user'`; a self tool
  without `actAs`, or a malformed `actAs`, gives `actAsRefused: 'invalid'`.
  Nothing is sent in either case. The email is never audited or put in our
  texts. The company-wide tools are unchanged and ignore `actAs`.

## 0.5.1 (2026-11-21)

- Licensor and copyright holder corrected to Borgels Services ApS in `LICENSE`,
  `NOTICE` and `CONTRIBUTING.md`. The license is unchanged (FSL-1.1-ALv2).

## 0.5.0 (2026-11-21)

- License changed from Apache-2.0 to the Functional Source License, Version 1.1,
  ALv2 Future License (FSL-1.1-ALv2). You may read, run, modify and use the code
  internally and contribute changes; offering it as a competing commercial
  product or service is not allowed. Each version becomes Apache-2.0 two years
  after its release. Versions released before 0.5.0 remain under Apache-2.0
  (see `NOTICE`).

## 0.4.0 (2026-11-21)

- Gateway error results carry failure metadata: when Personio answered with
  an HTTP error (a refused token request or redirect, or a v1 answer with
  `success: false`, included), the result has `failure: { httpStatus,
  requestId? }`, so a host can count failures by status without reading
  their text. `requestId` is the vendor's own id from a response header
  (`REQUEST_ID_HEADERS`; Personio documents none, so the common list), kept
  only when it is a hex id of 8 to 64 characters (one run of hex digits, or
  groups of four or more joined by single hyphens, as in a UUID) and does not
  hold the shape of a personal number. It is checked again after redaction,
  so an id that shared a piece with a credential or access token is dropped.
  Never the body, the vendor's error code, message or trace id. The shared
  helpers are in `src/errors.ts` (`vendorRequestId`, `requestIdFrom`,
  `failureMetadata`).

## 0.3.1

- Gateway: every access token Personio issues is redacted from results, errors
  and audit records like the instance's credentials (`onAccessToken` on the
  client).

## 0.3.0

Embeddable gateway in the shape of mcp-server-template (#39).

- New export `mcp-server-personio/gateway`: `createPersonioGateway({ clientId,
  clientSecret, baseUrl?, fetchImpl?, timeoutMs?, policy? })`. Credentials are
  required and never read from the environment; no `PERSONIO_*` variable is
  read by a gateway instance.
- Key admission against a generated corpus of our own texts
  (`scripts/fixed-corpus.mjs`), sealed errors and a sink check on every output.
- Host policy per instance: `enableWrites`, `disabledTools`, `audit` (with a
  sink, a write runs only if its start record was accepted; without one,
  nothing is audited and the host keeps its own record).
- Deeply frozen `personioToolCatalog` with `upstream` and `broad`.
- A curated, company-wide tool table: answers from allowlists of standard
  fields only (no custom attributes; no absence type or comment), no
  compensation, document, recruiting, report or delete tools. Writes: create an
  absence period, record an attendance period; both through the approval
  workflow.
- Errors in our own words with the HTTP status; Personio's bodies are never
  passed on.
- The build now writes `dist/transports/stdio.js` and `dist/transports/http.js`
  (and `dist/gateway.js`); `main`, `bin` and the Dockerfile point there.

- Published to npm and the MCP Registry from tagged releases.
- stdio: `PERSONIO_DEFAULT_USER` sets the employee the `employee` profile acts as.

## 0.2.0

HTTP transport, upstream client and supply chain.

- HTTP transport fails closed: it refuses to start on a non-loopback bind, or
  with `MCP_ALLOW_ANY_ORIGIN=true`, unless `MCP_HTTP_TOKEN` is set.
  `MCP_HTTP_ALLOW_UNAUTHENTICATED=true` is an explicit escape hatch.
- `MCP_HTTP_TOKEN` must be at least 32 printable ASCII characters without
  whitespace.
- Failed authentication is limited per client address (429 with
  `Retry-After`; `MCP_AUTH_FAILURE_LIMIT`, `MCP_AUTH_FAILURE_WINDOW_MS`).
  Requests with a valid token are never throttled.
- `Host` header check on loopback binds (`MCP_ALLOWED_HOSTS` to override).
- 401 responses carry `WWW-Authenticate: Bearer`; invalid JSON gets 400
  instead of 500; oversized bodies get 413 before they are read.
- `GET /healthz` (unauthenticated) and graceful shutdown on SIGTERM/SIGINT.
- `PORT`, `MCP_MAX_BODY_BYTES` and boolean flags are validated at startup.
- CI runs on pull requests and before every image publish; images are only
  published from `main` and `v*` tags, with SBOM and provenance attestations.
  GitHub Actions are pinned to commit SHAs.
- Dependency updates; `npm audit --omit=dev` is clean.
- Upstream requests no longer follow redirects, so the client secret (sent
  in the body of the token requests) and bearer tokens are never resent to a
  redirect target; a redirect is reported as an error. Upstream error bodies
  are read up to 64 KB, and the document download cap is enforced while
  streaming.
- `PERSONIO_TIMEOUT_MS` is validated (1-600000) instead of becoming `NaN`.
- The server reports the package version.

### Upgrade notes

- A deployment that binds a non-loopback address (for example `0.0.0.0` in a
  container) now needs `MCP_HTTP_TOKEN` of at least 32 characters, or the
  server exits at startup. A 64-character hex token (`openssl rand -hex 32`)
  works unchanged.
- Shorter tokens, tokens with whitespace or a trailing newline, and
  non-numeric or out-of-range numeric settings are rejected at startup.
- New optional variables: `MCP_HTTP_ALLOW_UNAUTHENTICATED`,
  `MCP_ALLOWED_HOSTS`, `MCP_AUTH_FAILURE_LIMIT`, `MCP_AUTH_FAILURE_WINDOW_MS`.
- `PERSONIO_TIMEOUT_MS` must be an integer between 1 and 600000.
- `PERSONIO_TRUST_FORWARDED_USER` and `X-MCP-User` behave as before.

Also in this release:


Security hardening.

- HR legal-entity scope is now enforced on id-addressed tools (absence and
  attendance update/delete, absence balances by email, document upload and
  update/delete, project membership). The owning person is resolved first
  and the call fails closed when it cannot be determined.
  `personio_manage_document` takes `ownerId`, required on scoped instances.
- Email-to-person lookups require exactly one case-insensitive match.
- Document ownership proof requires a matching `owner.id` on the row.
- Path parameters reject empty values, dot segments and separators.
- HTTP: constant-time token comparison; refuse to start with
  `PERSONIO_TRUST_FORWARDED_USER=true` and no `MCP_HTTP_TOKEN`.

## 0.1.0

Initial release.

- Two profiles from one image (PERSONIO_PROFILE): "employee" — self-service
  hard-scoped to the requesting user (profile, absences + balances, absence
  requests, time tracking, documents); "hr" — company-wide persons/
  employments, absences, attendances, projects (CRUD), compensation +
  jobs/salary bands (read-only), documents (list/download/upload),
  org data, custom reports, recruiting reads, attribute-whitelist
  diagnostic.
- Identity: gateway-forwarded email resolved to a Personio person id;
  every employee tool is pinned to it server-side (Personio has no
  on-behalf-of). Unknown emails fail closed.
- Approval-workflow guarantee: skip_approval is never sent — absence and
  attendance writes always enter Personio's approval flow (v2 default).
- Built on API v2 (v1 attendances are deprecated Aug 2026); v1 is used
  only where no v2 exists: absence balances and document upload.
- No delete-person tool; compensation is read-only (API-created entries
  can never be corrected).
