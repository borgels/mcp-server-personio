# Security

## Guarantees

- **`skip_approval` is never sent** — absence/attendance writes always enter Personio's normal approval workflow (the v2 default; v1's silent-bypass default is one reason this server is v2-first).
- No delete-person tool. Employee-profile tools never accept foreign person ids.
- **Legal-entity scope** (`PERSONIO_HR_LEGAL_ENTITY=<id>`, HR profile): every person-addressed tool is confined to employees of that entity. Tools addressed by another id resolve the owning person first and fail closed when it cannot be determined: absence/attendance periods are fetched to read their person, `balanceForEmail` is resolved to a person, `personio_upload_document`'s v1 `employeeId` is mapped to a person via its email, project membership changes check `personId`, and `personio_manage_document` requires `ownerId` (verified against the owner-filtered document list) on a scoped instance.
- Email lookups require exactly one person whose email matches case-insensitively; ambiguous or non-matching results fail closed.
- Caller-supplied ids used in URL paths are rejected if empty, `.`/`..`, or contain `/`, `\`, `?`, `#` or their percent-encoded forms.
- HTTP transport: `MCP_HTTP_TOKEN` is compared in constant time and is required on any non-loopback bind. With `PERSONIO_TRUST_FORWARDED_USER=true` the HTTP server **refuses to start unless `MCP_HTTP_TOKEN` is set** (also on loopback), since the forwarded `X-MCP-User` header would otherwise be accepted from any caller.
- Upstream requests never follow redirects, so the client secret and bearer tokens are only sent to `PERSONIO_BASE_URL`.
- Only credential-whitelisted attributes are returned by Personio — `personio_list_attributes` shows what your credential can see (missing attributes are omitted silently, not errored).

## Security model

- The server calls Personio with one shared API credential (the client id and
  secret in its environment). In the `hr` profile everyone who can call the
  server acts with that credential's rights.
- The `employee` profile scopes every call to the user named in `X-MCP-User`.
  That header is only honoured with `PERSONIO_TRUST_FORWARDED_USER=true`,
  which requires `MCP_HTTP_TOKEN`: the identity-aware gateway in front of the
  server authenticates users, sets the header itself and is the only caller
  holding the token. Per-user authorization belongs in that gateway.
- `MCP_HTTP_TOKEN` decides who may call the server at all. It does not tell
  users apart.
- Tool access is not data access. Disabling or hiding tools limits what a
  client can call, but the API credential decides what data the server can
  reach. Limit its attribute whitelist and scopes in Personio.
- The HTTP server does not terminate TLS. Run it behind a reverse proxy that
  does, or keep it on a private network.
