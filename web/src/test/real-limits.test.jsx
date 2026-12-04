import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import RealLimitsPage from "../pages/RealLimitsPage.jsx";

vi.mock("../api", () => ({ postRealRun: vi.fn(), postRealStop: vi.fn() }));
import { postRealRun, postRealStop } from "../api";

const lab = (source = "real") => ({ source, info: { real: { model: "claude-test", limits: { perMinute: 10, perDay: 20 } } } });
afterEach(cleanup);
beforeEach(() => vi.resetAllMocks());

describe("real gateway lane", () => {
  test("Mock never enables a real request", () => {
    render(<RealLimitsPage lab={lab("mock")} />);
    expect(screen.getByTestId("real-profile-burst")).toBeDisabled();
    expect(screen.getByTestId("real-not-enabled")).toHaveTextContent("Real only");
  });
  test("an observed 429 is distinguished and errors are never mock successes", async () => {
    postRealRun.mockResolvedValue({ ok: true, body: { profile: "burst", attempts: [{ at: "2026-12-03T10:00:00.000Z", outcome: "rate_limited_observed", status: 429, latencyMs: 22, headers: [{ name: "retry-after", value: "2" }] }, { at: "2026-12-03T10:00:00.001Z", outcome: "allowed", status: 200, latencyMs: 31, headers: [] }], totals: { allowed: 1, refused: 1, errors: 0 }, durationMs: 31, series: [{ t: 22, allowed: 0, refused: 1, errors: 0, inFlight: 1 }, { t: 31, allowed: 1, refused: 1, errors: 0, inFlight: 0 }], note: "This is observed traffic only; no bucket or cluster conclusion." } });
    render(<RealLimitsPage lab={lab()} />);
    fireEvent.click(screen.getByTestId("real-profile-burst"));
    await screen.findByTestId("real-result");
    expect(screen.getByTestId("real-attempts")).toHaveTextContent("rate_limited_observed");
    expect(screen.getByTestId("real-attempts")).toHaveTextContent("retry-after: 2");
    expect(postRealRun).toHaveBeenCalledWith("burst");
    expect(screen.getByTestId("real-chart")).toHaveTextContent("0.031 s from start");
    expect(screen.getByTestId("real-chart")).toHaveTextContent("In flight after completion");
  });
  test("a refused run clears a stale result and exposes the error", async () => {
    postRealRun.mockResolvedValue({ ok: false, status: 401, body: { message: "The configured gateway refused the key." } });
    render(<RealLimitsPage lab={lab()} />);
    fireEvent.click(screen.getByTestId("real-profile-serial"));
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("refused the key"));
    expect(screen.queryByTestId("real-result")).toBeNull();
  });
  test("stopping warns that requests already in flight cannot be unsent", async () => {
    let resolve;
    postRealRun.mockReturnValue(new Promise((r) => { resolve = r; }));
    postRealStop.mockResolvedValue({ ok: true, body: { message: "No new requests will be sent. Requests already in flight cannot be unsent." } });
    render(<RealLimitsPage lab={lab()} />);
    fireEvent.click(screen.getByTestId("real-profile-concurrent"));
    fireEvent.click(await screen.findByTestId("real-stop"));
    await waitFor(() => expect(postRealStop).toHaveBeenCalled());
    await act(async () => { resolve({ ok: true, body: { profile: "concurrent", attempts: [], totals: { allowed: 0, refused: 0, errors: 0 }, note: "Stopped." } }); });
    await screen.findByTestId("real-stop-note");
    expect(screen.getByTestId("real-stop-note")).toHaveTextContent("cannot be unsent");
  });
});
