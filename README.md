# mcp-server-personio

A [Model Context Protocol](https://modelcontextprotocol.io) server for the [Personio](https://developer.personio.de/) HR API. It lets Claude, or any other MCP-capable assistant, help employees with their own absence, time and documents, and help HR with people, employments, absences, attendance, projects, org data and reports. Two profiles: `employee`, where every call is pinned to the person asking, and `hr`, the HR workbench.

This is an independent, unofficial project. It is not developed, endorsed or supported by Personio.

- **Approval stays in Personio.** Absence and attendance always go through Personio's normal approval workflow; approval is never skipped.
- **Employees see only themselves.** In the `employee` profile the server resolves the person from the verified email and pins every call to them; an unknown email is refused.
- **Changes are opt-in.** HR changes run only when you turn them on, and nothing deletes a person.

## What you can ask

The answers below are shortened. The company, people and numbers are made up.

**"How many vacation days do I have left this year?"** *(employee)*
> 11.5 days of paid vacation left, with 3 days already booked for the week of 14 July.

Uses `personio_get_my_absences` with balances.

**"Book me off from 3 to 7 August as vacation."** *(employee)*
> Requested 5 days of paid vacation, 3-7 August. It now waits for your manager's approval.

Uses `personio_list_absence_types` and `personio_request_absence`.

**"Log 7.5 hours today on the Harbour Lofts project, with half an hour's lunch."** *(employee)*
> Recorded 08.00-16.00 with a 30-minute break, tagged Harbour Lofts. Waiting for approval.

Uses `personio_list_projects` and `personio_record_attendance`.

**"Who in the Copenhagen office is away next week?"** *(hr)*
> 4 people: Sara Lund (all week), Jonas Berg (Monday and Tuesday), Emma Dahl (Wednesday afternoon) and Ali Karimi (from Thursday, no end date yet). The answer never says why someone is away.

Uses `personio_list_absences` and `personio_list_persons`.

**"Which employees in Sales started in the last three months?"** *(hr)*
> 3: Mette Holm (1 September), Ali Karimi (15 September) and Emma Dahl (1 November).

Uses `personio_list_persons`.

## What it covers

| Profile | What the assistant can do |
|---|---|
| `employee` | Own profile; own absences and balances, request absence; own attendance, record time with project; own documents with e-signature status |
| `hr` | Persons and employments; absences and attendance for anyone; projects and members; compensation, documents, org data, custom reports and recruiting |

Performance, surveys, onboarding checklists, e-signature initiation and approving absence requests have no public API and stay in Personio. Every tool is in [docs/tools.md](docs/tools.md).

## Quick start

Requires Node.js 22 or later and a Personio API client id and secret (Settings → Integrations → API credentials). Build from source:

```bash
git clone https://github.com/borgels/mcp-server-personio.git
cd mcp-server-personio
npm ci
npm run build
# the stdio server is then: node dist/transports/stdio.js
```

Claude Code:

```bash
claude mcp add personio \
  --env PERSONIO_CLIENT_ID=<id> --env PERSONIO_CLIENT_SECRET=<secret> \
  --env PERSONIO_PROFILE=employee --env PERSONIO_DEFAULT_USER=<your Personio email> \
  -- node /absolute/path/to/mcp-server-personio/dist/transports/stdio.js
```

Configure it with the environment variables in `.env.example`. Over stdio the `employee` profile acts as `PERSONIO_DEFAULT_USER` (your Personio email); without it, its self-service tools refuse. Docker and the HTTP transport are in [docs/configuration.md](docs/configuration.md).

## Security in short

- In the `hr` profile, every caller acts with one shared Personio API credential. Limit its attribute whitelist and scopes in Personio, and put per-user access control in a gateway in front of the server.
- In the `employee` profile, the gateway forwards the verified user, and every call is scoped to that person.
- The client secret and tokens are sent only to Personio; redirects are never followed.
- HR data is personal data, which reaches the language model your client uses.

The guarantees and the security model are in [docs/security.md](docs/security.md). Report vulnerabilities as described in [SECURITY.md](SECURITY.md).

## Documentation

- [docs/tools.md](docs/tools.md): the two profiles and their tools, and what Personio's API cannot do.
- [docs/configuration.md](docs/configuration.md): authentication, Docker and the HTTP transport.
- [docs/security.md](docs/security.md): guarantees and security model.
- [docs/embedding.md](docs/embedding.md): running the tools inside your own application (`./gateway`) and acting as the person.
- [docs/development.md](docs/development.md): running from source.
- [CHANGELOG.md](CHANGELOG.md) and [CONTRIBUTING.md](CONTRIBUTING.md).

## License

The code is source-available under the [Functional Source License, Version 1.1, ALv2 Future License](LICENSE) (FSL-1.1-ALv2).

In plain words:

- **Allowed:** reading the code, running it, changing it, using it inside your own organisation (also commercially), using it for non-commercial education and research, and contributing changes back.
- **Not allowed:** making it, or something built from it, available to others as a commercial product or service that competes with it, for example a hosted service with the same functionality.
- **Becomes Apache-2.0:** each version is also licensed under the Apache License 2.0 from two years after it is released.
- **Earlier versions:** versions released before 0.5.0 were licensed under Apache-2.0 and remain so.

The terms in [LICENSE](LICENSE) are what apply; this summary does not replace them. See also [NOTICE](NOTICE).
