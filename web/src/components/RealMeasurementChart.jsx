import { useId } from "react";

const COLORS = { allowed: "var(--series-allowed)", refused: "var(--series-refused)", errors: "var(--series-error)", inFlight: "var(--series-inflight)" };

// Real completion samples, not engine ticks. Counter paths are cumulative; inFlight is the count after each completion.
export default function RealMeasurementChart({ series, durationMs, testId = "real-chart" }) {
  const titleId = useId();
  const end = Math.max(durationMs || 0, ...series.map((s) => s.t), 1);
  const top = Math.max(1, ...series.flatMap((s) => [s.allowed, s.refused, s.errors, s.inFlight]));
  const x = (t) => 42 + (t / end) * 554;
  const y = (value) => 108 - (value / top) * 88;
  const yFlight = (value) => 178 - (value / top) * 48;
  const path = (key, axis = y) => `M${x(0)},${axis(0)} ${series.map((s) => `L${x(s.t)},${axis(s[key] || 0)}`).join(" ")}`;
  // Only after-completion occupancy is observed; never draw it at an earlier launch time.
  const flightPath = series.map((s, i) => `${i === 0 ? `M${x(s.t)},${yFlight(s.inFlight || 0)}` : `H${x(s.t)}`} V${yFlight(s.inFlight || 0)}`).join(" ");
  return <figure className="chart" data-testid={testId}>
    <figcaption className="chart__title" id={titleId}>Observed completions over wall time</figcaption>
    <p className="muted">Counters are cumulative at each completion. In-flight is the local count immediately after that completion; total run duration is {durationMs} ms.</p>
    <ul className="chart__legend" aria-label="Legend">
      {Object.keys(COLORS).map((key) => <li key={key}><span className={`chart__swatch chart__swatch--${key === "errors" ? "error" : key === "inFlight" ? "inflight" : key}`} aria-hidden="true" />{key === "inFlight" ? "In flight after completion" : key}</li>)}
    </ul>
    <svg viewBox="0 0 640 210" width="100%" role="img" aria-labelledby={titleId}>
      <text x="4" y="16" className="chart__axis">outcomes</text>
      <text x="4" y="130" className="chart__axis">in flight</text>
      {[0, top].map((v) => <g key={v}><line className="chart__grid" x1="42" x2="596" y1={y(v)} y2={y(v)} /><text className="chart__axis" x="36" y={y(v)} dy=".32em" textAnchor="end">{v}</text></g>)}
      {Object.entries(COLORS).filter(([key]) => key !== "inFlight").map(([key, color]) => <path key={key} d={path(key)} fill="none" stroke={color} strokeWidth="2" />)}
      <path d={flightPath} fill="none" stroke={COLORS.inFlight} strokeWidth="2" />
      {series.map((s, i) => <circle key={`${s.t}-${i}`} cx={x(s.t)} cy={yFlight(s.inFlight || 0)} r="3" fill={COLORS.inFlight} />)}
      <text x="42" y="202" className="chart__axis">0 s</text><text x="596" y="202" textAnchor="end" className="chart__axis">{(end / 1000).toFixed(3)} s from start</text>
    </svg>
    <details data-testid={`${testId}-table`}><summary>Show completion samples</summary><div className="scroll"><table className="tbl"><caption>Real wall-time samples at completion, not deterministic lab-clock ticks</caption><thead><tr><th>Completion (s)</th><th>Allowed total</th><th>Refused total</th><th>Errors total</th><th>In flight after</th></tr></thead><tbody>{series.map((s, i) => <tr key={`${s.t}-${i}`}><td>{(s.t / 1000).toFixed(3)}</td><td>{s.allowed}</td><td>{s.refused}</td><td>{s.errors}</td><td>{s.inFlight}</td></tr>)}</tbody></table></div></details>
  </figure>;
}
