# Embedding (`./gateway`)

For a host that does its own per-user authorization (one instance per
Personio company, several in one process), the package exports
`mcp-server-personio/gateway`, in the shape of mcp-server-template:

```ts
import { createPersonioGateway, personioToolCatalog } from 'mcp-server-personio/gateway';

const gateway = createPersonioGateway({
  clientId,            // required; never read from the environment
  clientSecret,        // required; admitted only if it shares no text with our own texts
  policy: { enableWrites: true, disabledTools: [], audit: record => log(record) },
});
await gateway.callTool('list_absences', { from: '2026-08-01', to: '2026-08-31' }, { requestId });
```

- A gateway instance reads no `PERSONIO_*` variable. Without `policy`,
  writes are off and nothing is audited. With an `audit` sink, a write
  runs only if its start record was accepted (a sink that throws refuses
  the write). Without one, the instance writes no audit records: a host
  that turns writes on without a sink keeps its own record of the change
  before it calls the tool.
- `personioToolCatalog` is deeply frozen: every tool with its risk level,
  JSON Schema, the upstream requests it may make (`upstream`), `broad`
  (false for all) and `self` (true for the self tools, see below).
- The gateway has its own, curated tool table (`src/gateway/tools.ts`):
  company structure, a headcount without names, absence types, projects,
  persons and employments, absence and attendance periods, two writes
  (create an absence period, record an attendance period), both through
  Personio's normal approval workflow, and four deletes (`riskLevel:
  'destructive'`) of a period without history, described below.
- Answers are built from allowlists of standard fields. A person's custom
  attributes (where national id numbers, bank details, salary and birth
  dates live) are never returned, whatever the API credential whitelists;
  nor are the type and comment of an absence or the comment of an
  attendance. There are no compensation, document, recruiting or report
  tools, no change to a person or an employment, and no delete of anything
  with history.
- **Who is away (fixed form).** `list_absences` and `list_my_absences`
  declare an `outputSchema` (in `personioGatewayTools` and the catalog) and
  return their answer as `structuredContent` in that form: `period: { from,
  to }`, `items` (one per absence period: `absencePeriodId`, `personId`,
  `name`, `startDate`, `endDate`, `allDay`, `start`/`end` with offset for a
  period with times of day, `halfDayStart`, `halfDayEnd`, `calendarDays`
  with half days as 0.5, `minutes`, `status` as Personio's approval code,
  `timezone`), sorted by start day and name, `totals: { persons, periods,
  pending, approved }`, `totalRows`, `complete` (false when Personio has
  another page or a period could not be read) and `nextCursor`. A value
  Personio did not give is `null`. The names are read with `GET
  /v2/persons?id=…`, 50 ids at a time, in the same call. An answer that
  does not fit the form goes on as text only, without `structuredContent`.
- **HR figures for groups of at least five (fixed form).**
  `sick_leave_by_group`, `turnover_by_group` and `tenure_by_group` give
  sick leave in percent, staff turnover in percent and the average length
  of service for each department, with the definition in each tool's
  description. They take one calendar month, quarter or year that has
  ended (`fromMonth`, `toMonth`; any other span is refused with the
  choices) or the end of a month that has ended (`asOfMonth`, default the
  last whole month), never a person or a group, and always answer with
  every department and the company total. Every line has at least five
  persons: smaller departments are merged into one line of `kind` `other`
  (lines that are not one department have no name), and if that is still
  under five it
  goes into the smallest department shown; fewer than five in the company
  gives no figure. Own sickness is every absence type with the category
  `SICK_LEAVE`; sick hours come from Personio's breakdown of each absence,
  planned hours from the weekly hours over Monday to Friday less the
  person's holidays (`GET /v2/holidays`). No name, id, date of a person,
  note or absence type of a person leaves the server.
- **Deletes.** `delete_absence` and `delete_my_absence` delete an absence
  period only when `approval.status` is `PENDING` and it has not begun (the
  date of `starts_from.date_time` is after today in the period's
  `timezone_id`). `delete_attendance` and `delete_my_attendance` delete an
  attendance period only when `approval.status` is `PENDING`, and a break
  only when `is_auto_generated` is `false`. Each reads the period first
  (`GET`, then `DELETE`); an approved, confirmed, rejected, expired or
  substitute-requested period is refused, and so is one whose status,
  start, timezone, type or person Personio does not give: a field left out
  is not a no. Where time tracking needs no approval, periods are confirmed
  at once and cannot be deleted here. After the `DELETE` the period is read
  again, and the answer says what happened: not found (404) gives
  `deleted: true`; an absence with `DELETION_PENDING` (where Personio asks
  for approval of a deletion) gives `deleted: false, waitingForApproval:
  true` with a fixed note; anything else gives `deleted: 'unknown'` with a
  fixed note. A deletion cannot be undone. The `my` tools refuse a period of someone
  else. Off unless the host enables writes, and a delete does not run when
  its audit start record is refused.
- Errors carry the HTTP status and our own text, never Personio's response
  body. When Personio answered with an HTTP error (a refused token request or
  redirect, or a v1 answer with `success: false`, included), the error result
  also has `failure: { httpStatus, requestId? }`: the status, and Personio's
  request id from a response header (`REQUEST_ID_HEADERS` in
  `src/errors.ts`) only when it is a hex id of 8 to 64 characters (one run of
  hex digits, or groups of four or more joined by single hyphens, as in a
  UUID) and does not hold the shape of a personal number. A host can count
  failures from it without reading their text. Never the response body,
  Personio's error code, message or trace id. Every output is redacted with the instance's own credentials and
  withheld whole if it would still hold a piece of one.

### Acting as the person (`actAs`)

A host that has verified who the person is (signed in, email confirmed) can
pass `actAs: { email, name? }` in the call context:

```ts
await gateway.callTool('create_my_absence', { absenceTypeId: '7', startDate: '2026-08-03' }, { requestId, actAs: { email } });
```

- The self tools (catalog `self: true`) work only on that person:
  `get_my_profile`, `list_my_absences`, `list_my_attendances`,
  `create_my_absence`, `create_my_attendance`, `delete_my_absence` and
  `delete_my_attendance`. Their input never names a
  person (`personId` is refused), so they cannot read or change anyone
  else's data. The same allowlists apply as for the company-wide tools: no
  custom attributes, no absence type or comment.
- The person is found with `GET /v2/persons?email=…`: exactly one person
  whose work email matches case-insensitively and who is not `INACTIVE`.
  None, several or an inactive one: nothing more is sent, and the error
  result has `actAsRefused: 'no_user'`. A self tool without `actAs`, or any
  call with a malformed `actAs`, has `actAsRefused: 'invalid'`. There is no
  fallback to another person or to the company-wide tools.
- The writes enter Personio's normal approval workflow, as the company-wide
  ones do; Personio records them through the API credential, on the person.
- The company-wide tools ignore `actAs`.
- The email is only sent to Personio as the filter that finds the person.
  It is never written to the audit and never put in a text of ours
  (`ACT_AS_TEXTS` are fixed).
- The API credential needs read access to persons (with the email
  attribute) and write access to absence and attendance periods, as for the
  company-wide tools.
