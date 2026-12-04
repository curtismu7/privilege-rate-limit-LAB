import { useRef, useState } from "react";
import { Card, Chip, Json } from "../components/Bits.jsx";
import RealMeasurementChart from "../components/RealMeasurementChart.jsx";
import { postRealRun, postRealStop } from "../api";
import { visible } from "../safeText";

const PROFILES = [
  { id: "serial", title: "Three, one after another", note: "Up to 3 cheap requests." },
  { id: "burst", title: "Small burst", note: "Up to 5 requests together." },
  { id: "concurrent", title: "A few in flight", note: "Up to 4 overlapping requests." },
];

export default function RealLimitsPage({ lab }) {
  const [result, setResult] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [stopNote, setStopNote] = useState(null);
  const seq = useRef(0);
  const run = async (profile) => {
    const mine = ++seq.current;
    setBusy(true); setError(null); setStopNote(null); setResult(null);
    const r = await postRealRun(profile);
    if (mine !== seq.current) return;
    setBusy(false);
    if (!r.ok) { setResult(null); setError(r.body?.message || `HTTP ${r.status}`); return; }
    setResult(r.body);
  };
  const stop = async () => {
    const r = await postRealStop();
    setStopNote(r.body?.message || "The stop request failed.");
  };
  const real = lab.source === "real";
  return <div className="stack">
    <Card kicker="Observed responses · no product-log claims" title="Measure the configured Privilege LLM gateway" testId="real-limits">
      <p>Real sends bounded, billable requests to the one gateway configured on the server. Mock stays completely offline.</p>
      {!real && <p className="field-error" role="alert" data-testid="real-not-enabled">This lane is Real only. Configure the gateway in this lab&apos;s own environment, then use the Mock / Real toggle.</p>}
      {real && <p className="muted" data-testid="real-configured">Configured model: <code>{visible(lab.info.real?.model)}</code>. Lab cap: {lab.info.real?.limits?.perMinute} calls per rolling minute, {lab.info.real?.limits?.perDay} per rolling day; Reset does not clear these.</p>}
      <p className="muted">Each 429 means <strong>rate_limited_observed</strong> only. It does not establish a key, app, provider or Redis limit, and never triggers fallback. Refusal and error paths do not silently use Mock.</p>
      <div className="card-grid card-grid--scen">
        {PROFILES.map((p) => <button className="card card--pick" key={p.id} type="button" disabled={!real || busy} onClick={() => run(p.id)} data-testid={`real-profile-${p.id}`}>
          <span className="kicker">{p.id}</span><span className="card__title">{p.title}</span><span className="muted">{p.note}</span>
        </button>)}
      </div>
      {busy && <div className="seg"><button type="button" onClick={stop} data-testid="real-stop">Stop new requests</button></div>}
      {busy && <p className="muted" role="status" data-testid="real-running">Sending the bounded profile. In-flight requests cannot be unsent.</p>}
      {stopNote && <p role="status" data-testid="real-stop-note">{visible(stopNote)}</p>}
      {error && <p className="field-error" role="alert" data-testid="real-error">{visible(error)}</p>}
    </Card>
    {!result && !busy && <Card tone="neutral" kicker="Observations" title="No gateway run yet" testId="real-empty"><p>Choose a bounded profile. Results show only actual gateway responses and local transport errors.</p></Card>}
    {result && <Card kicker="Result" title={`${result.profile}: ${result.attempts.length} attempts`} testId="real-result">
      <p><Chip state="ok">{result.totals.allowed} allowed</Chip> <Chip state={result.totals.refused ? "warn" : "info"}>{result.totals.refused} refused</Chip> <Chip state={result.totals.errors ? "bad" : "info"}>{result.totals.errors} errors</Chip></p>
      <p>{visible(result.note)}</p>
      <RealMeasurementChart series={result.series || []} durationMs={result.durationMs || 0} />
      <div className="scroll"><table className="tbl" data-testid="real-attempts"><thead><tr><th>At</th><th>Outcome</th><th>HTTP</th><th>Latency</th><th>Observed headers</th><th>Error</th></tr></thead><tbody>
        {result.attempts.map((a, i) => <tr key={`${a.at || i}-${i}`}><td>{visible(a.at || "not sent")}</td><td>{visible(a.outcome || "not sent")}</td><td>{a.status ?? "none"}</td><td>{a.latencyMs == null ? "none" : `${a.latencyMs} ms`}</td><td>{(a.headers || []).map((h) => `${h.name}: ${h.value}`).join("; ") || "none selected"}</td><td>{visible(a.error?.message || "—")}</td></tr>)}
      </tbody></table></div>
      <Json value={result} label="Raw observed measurement (bounded; no credential)" testId="real-result-json" />
    </Card>}
  </div>;
}
