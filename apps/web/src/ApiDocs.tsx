interface Endpoint {
  method: 'GET' | 'POST' | 'DELETE';
  path: string;
  summary: string;
  params?: Array<{ name: string; where: 'path' | 'query' | 'body'; type: string; notes?: string }>;
  responses?: Array<{ code: number; notes: string }>;
  example?: string;
}

const ENDPOINTS: Endpoint[] = [
  {
    method: 'GET',
    path: '/api/health',
    summary: 'Liveness probe. Returns `{ ok, uptime }`.',
    responses: [{ code: 200, notes: '`{ "ok": true, "uptime": 12.34 }` (uptime in seconds)' }],
  },
  {
    method: 'GET',
    path: '/api/printers',
    summary: 'List all known printers with the latest snapshot merged in.',
    params: [{ name: 'includeArchived', where: 'query', type: 'boolean', notes: 'Default false. Set true to find archived printer IDs for export.' }],
    responses: [
      {
        code: 200,
        notes:
          'Array of `{ id, ip, name, model, source, adapters, lastSeenAt, createdAt, archivedAt, snapshot }`. `snapshot` is `null` if no reading has been recorded.',
      },
    ],
  },
  {
    method: 'GET',
    path: '/api/printers/:id',
    summary: 'Fetch one printer by ID.',
    params: [{ name: 'id', where: 'path', type: 'string', notes: 'UUID assigned at insertion' }],
    responses: [
      { code: 200, notes: 'Printer object with `snapshot` field' },
      { code: 404, notes: '`{ "error": "printer not found" }`' },
    ],
  },
  {
    method: 'GET',
    path: '/api/printers/:id/snapshots',
    summary: 'Recent snapshot history for an active or archived printer, newest first. Use POST /api/printers/export for complete history.',
    params: [
      { name: 'id', where: 'path', type: 'string' },
      {
        name: 'limit',
        where: 'query',
        type: 'number',
        notes: 'Clamped to [1, 500]; defaults to 50',
      },
    ],
    responses: [
      { code: 200, notes: 'Array of snapshot objects' },
      { code: 404, notes: '`{ "error": "printer not found" }`' },
    ],
  },
  {
    method: 'POST',
    path: '/api/printers/export',
    summary: 'Export all stored metadata, readings, and legacy cartridge replacement events (no longer added to; see /api/printers/supplies) for selected active or archived printers. Append snapshots and supplyEvents from each page until nextCursor is null. History is retained indefinitely.',
    params: [
      { name: 'printerIds', where: 'body', type: 'string[]', notes: 'First request: 1–100 IDs from GET /api/printers?includeArchived=true. Duplicates are collapsed.' },
      { name: 'from / to', where: 'body', type: 'number?', notes: 'First request: optional Unix milliseconds, from inclusive and to exclusive; from must be less than to. Omit for all history.' },
      { name: 'limit', where: 'body', type: 'number?', notes: 'Integer 1–1000, default 500, per history array per page. No total history cap.' },
      { name: 'cursor', where: 'body', type: 'string?', notes: 'Subsequent requests: send only cursor and optional limit. Retains original filters and bounds; new polls are excluded until a fresh export.' },
    ],
    responses: [
      { code: 200, notes: '{ printers, snapshots, supplyEvents, nextCursor }. History arrays are ordered by ascending record ID and include printerId; one array may be empty before export completion. Printer metadata includes community and archivedAt and reflects current state on each page. Counters may be null. nextCursor is null when complete.' },
      { code: 400, notes: 'Invalid request, filters, limit, or cursor' },
      { code: 404, notes: '{ error, missingPrinterIds }; unknown IDs fail the entire request' },
    ],
    example: `curl -X POST http://localhost:3101/api/printers/export \\
  -H 'content-type: application/json' \\
  -d '{"printerIds":["printer-id-1","printer-id-2"],"limit":500}'

# Continue with nextCursor from the response until it is null:
curl -X POST http://localhost:3101/api/printers/export \\
  -H 'content-type: application/json' \\
  -d '{"cursor":"returned-nextCursor","limit":500}'`,
  },
  {
    method: 'POST',
    path: '/api/printers/usage',
    summary: 'Summarize page-counter increases for selected active or archived printers over any window, optionally by local day or month. Computed on the server, so a year of readings needs one request.',
    params: [
      { name: 'printerIds', where: 'body', type: 'string[]', notes: '1–100 IDs from GET /api/printers?includeArchived=true. Duplicates are collapsed.' },
      { name: 'from / to', where: 'body', type: 'number?', notes: 'Optional Unix milliseconds, from inclusive and to exclusive; from must be less than to. Omit for all history.' },
      { name: 'bucket', where: 'body', type: "'none' | 'day' | 'month'", notes: 'Default none. day or month adds periods: every period from the first to the last reading, including periods with no pages.' },
      { name: 'timeZone', where: 'body', type: 'string?', notes: 'IANA zone for day and month boundaries, such as America/New_York. Default UTC.' },
    ],
    responses: [
      { code: 200, notes: '{ from, to, bucket, timeZone, printers: [{ printerId, name, model, archivedAt, counters }] }. counters has pageCount, pageCountMono and pageCountColor, each { pages, resets, observations, firstAt, lastAt, periods? }. pages is the sum of increases between consecutive non-null readings and is null with fewer than two readings. A drop is counted in resets and adds no pages. Increases belong to the period of the later reading.' },
      { code: 400, notes: 'Invalid request, window, bucket, or time zone' },
      { code: 404, notes: '{ error, missingPrinterIds }; unknown IDs fail the entire request' },
    ],
    example: `curl -X POST http://localhost:3101/api/printers/usage \\
  -H 'content-type: application/json' \\
  -d '{"printerIds":["printer-id-1"],"bucket":"month","timeZone":"America/New_York"}'`,
  },
  {
    method: 'POST',
    path: '/api/printers/supplies',
    summary: 'Summarize supply levels and cartridge changes, including pages printed per cartridge, for selected active or archived printers over any window. Supplies are grouped by cartridge (Black, Cyan, Magenta, Yellow, Tri-color, Photo, else the reported label), and SNMP fallback readings of LEDM printers are ignored. A change is a rise of 20+ points over the recent median that the next reading confirms; offline gaps are skipped. Computed on the server, so a year of readings needs one request.',
    params: [
      { name: 'printerIds', where: 'body', type: 'string[]', notes: '1–100 IDs from GET /api/printers?includeArchived=true. Duplicates are collapsed.' },
      { name: 'from / to', where: 'body', type: 'number?', notes: 'Optional Unix milliseconds, from inclusive and to exclusive; from must be less than to. Omit for all history.' },
      { name: 'bucket', where: 'body', type: "'none' | 'day' | 'month'", notes: "Default none. day or month adds periods to each supply: every period from the printer's first to last reading in the window. Periods without readings carry the last known level forward; levels are null before a supply first appears." },
      { name: 'timeZone', where: 'body', type: 'string?', notes: 'IANA zone for day and month boundaries, such as America/New_York. Default UTC.' },
    ],
    responses: [
      { code: 200, notes: '{ from, to, bucket, timeZone, printers: [{ printerId, name, model, archivedAt, observations, firstAt, lastAt, supplies, changes }] }. supplies are { label, colorant, firstPercent, latestPercent, lowestPercent, readingAt, periods? } with periods of { period, lastPercent, minPercent }. changes are { supplyLabel, changedAt, pageCountAtChange, pagesSincePreviousChange, daysSincePreviousChange, levelBefore, levelAfter }, oldest first; the previous change may be before the window.' },
      { code: 400, notes: 'Invalid request, window, bucket, or time zone' },
      { code: 404, notes: '{ error, missingPrinterIds }; unknown IDs fail the entire request' },
    ],
    example: `curl -X POST http://localhost:3101/api/printers/supplies \\
  -H 'content-type: application/json' \\
  -d '{"printerIds":["printer-id-1"],"bucket":"month","timeZone":"America/New_York"}'`,
  },
  {
    method: 'POST',
    path: '/api/printers',
    summary: 'Manually add a printer by IP, or restore an archived printer at the same IP with its existing ID and history. Runs adapter detection before accepting.',
    params: [
      { name: 'ip', where: 'body', type: 'string', notes: 'IPv4 address (dotted quad)' },
      { name: 'name', where: 'body', type: 'string?', notes: 'Optional friendly name (≤100 chars)' },
      {
        name: 'community',
        where: 'body',
        type: 'string?',
        notes: 'Optional SNMPv2c community override',
      },
    ],
    responses: [
      { code: 200, notes: 'Restored archived printer object' },
      { code: 201, notes: 'Created printer object' },
      { code: 400, notes: 'Validation error' },
      { code: 409, notes: '`{ "error": "a printer with that IP already exists" }`' },
      {
        code: 422,
        notes:
          '`{ "error": "no adapter could reach this IP (SNMP, HP LEDM, and IPP all failed)" }`',
      },
    ],
    example: `curl -X POST http://localhost:3101/api/printers \\
  -H 'content-type: application/json' \\
  -d '{"ip":"192.168.0.137","name":"office"}'`,
  },
  {
    method: 'POST',
    path: '/api/printers/:id/poll',
    summary: 'Force an immediate poll. Returns the resulting snapshot.',
    params: [{ name: 'id', where: 'path', type: 'string' }],
    responses: [
      { code: 200, notes: '`{ "snapshot": { ... } }`' },
      { code: 404, notes: '`{ "error": "printer not found" }`' },
    ],
  },
  {
    method: 'DELETE',
    path: '/api/printers/:id',
    summary: 'Archive a printer and stop polling it. All metadata, snapshots, and cartridge replacement events are retained and remain exportable. Add the same IP manually to restore monitoring.',
    params: [{ name: 'id', where: 'path', type: 'string' }],
    responses: [
      { code: 204, notes: 'No content' },
      { code: 404, notes: '`{ "error": "printer not found" }`' },
    ],
  },
  {
    method: 'POST',
    path: '/api/discover',
    summary: 'Trigger an mDNS discovery scan now (instead of waiting for the background cycle).',
    responses: [{ code: 200, notes: '`{ "ok": true }` once the scan completes' }],
  },
];

function methodClass(m: Endpoint['method']): string {
  return `http-method http-${m.toLowerCase()}`;
}

export function ApiDocs(): JSX.Element {
  return (
    <div className="app docs">
      <header>
        <h1>API reference</h1>
        <a href="/" className="nav-link">
          ← back to dashboard
        </a>
      </header>

      <p className="muted">
        All endpoints return JSON. The base URL is the host serving this dashboard — in
        development that's <code>http://localhost:3101</code>.
      </p>

      <div className="endpoints">
        {ENDPOINTS.map((e) => (
          <section className="endpoint" key={`${e.method} ${e.path}`}>
            <div className="endpoint-header">
              <span className={methodClass(e.method)}>{e.method}</span>
              <code className="endpoint-path">{e.path}</code>
            </div>
            <p className="endpoint-summary">{e.summary}</p>

            {e.params && e.params.length > 0 && (
              <>
                <h4>Parameters</h4>
                <table className="params-table">
                  <thead>
                    <tr>
                      <th>Name</th>
                      <th>In</th>
                      <th>Type</th>
                      <th>Notes</th>
                    </tr>
                  </thead>
                  <tbody>
                    {e.params.map((p) => (
                      <tr key={p.name}>
                        <td>
                          <code>{p.name}</code>
                        </td>
                        <td>{p.where}</td>
                        <td>
                          <code>{p.type}</code>
                        </td>
                        <td className="muted">{p.notes ?? ''}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </>
            )}

            {e.responses && e.responses.length > 0 && (
              <>
                <h4>Responses</h4>
                <ul className="responses">
                  {e.responses.map((r) => (
                    <li key={r.code}>
                      <span className={`status-code status-${Math.floor(r.code / 100)}xx`}>
                        {r.code}
                      </span>{' '}
                      <span className="muted">{r.notes}</span>
                    </li>
                  ))}
                </ul>
              </>
            )}

            {e.example && (
              <>
                <h4>Example</h4>
                <pre className="example">{e.example}</pre>
              </>
            )}
          </section>
        ))}
      </div>

      <footer className="muted small">
        Source: <code>apps/server/src/routes/</code>
      </footer>
    </div>
  );
}
