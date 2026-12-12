// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import LoadStatus from "./LoadStatus";

afterEach(cleanup);

describe("LoadStatus (#145)", () => {
  it("is a status region that stays mounted and empty until a load starts", () => {
    const { rerender } = render(<LoadStatus loading={false} count={0} />);
    const status = screen.getByRole("status");
    expect(status.textContent).toBe("");
    rerender(<LoadStatus loading count={0} />);
    expect(screen.getByRole("status")).toBe(status);
    expect(status.textContent).toBe("Loading products");
  });

  it("does not announce each fetched page", () => {
    const { rerender } = render(<LoadStatus loading count={0} />);
    const status = screen.getByRole("status");
    for (const n of [250, 500, 750]) {
      rerender(<LoadStatus loading count={n} />);
      expect(status.textContent).toBe("Loading products");
    }
  });

  it("announces how many products loaded when the load ends", () => {
    const { rerender } = render(<LoadStatus loading count={0} />);
    rerender(<LoadStatus loading={false} count={1250} />);
    expect(screen.getByRole("status").textContent).toBe("Finished loading 1,250 products");
  });

  it("says the load stopped, not finished, when a cancel kept some products", () => {
    const { rerender } = render(<LoadStatus loading count={0} />);
    rerender(<LoadStatus loading={false} count={1250} outcome="cancelled" />);
    expect(screen.getByRole("status").textContent).toBe("Loading stopped after 1,250 products");
  });

  it("says some products could not be loaded when an error or limit cut it short", () => {
    const { rerender } = render(<LoadStatus loading count={0} />);
    rerender(<LoadStatus loading={false} count={1250} outcome="incomplete" />);
    expect(screen.getByRole("status").textContent).toBe("Loaded 1,250 products; some could not be loaded");
  });

  it.each(["finished", "cancelled", "incomplete"])(
    "says the load stopped when it ends with nothing loaded (%s)",
    (outcome) => {
      const { rerender } = render(<LoadStatus loading count={0} />);
      rerender(<LoadStatus loading={false} count={0} outcome={outcome} />);
      expect(screen.getByRole("status").textContent).toBe("Loading stopped");
    }
  );
});

// A load served from a cache starts and ends before React renders, so `loading`
// is never seen true and only the load number moves (#226).
describe("LoadStatus, for a load that was never seen loading (#226)", () => {
  it("announces how it ended, replacing the earlier message", () => {
    const { rerender } = render(<LoadStatus loading={false} count={0} loadId={0} />);
    rerender(<LoadStatus loading loadId={1} count={0} />);
    rerender(<LoadStatus loading={false} loadId={1} count={692} />);
    rerender(<LoadStatus loading={false} loadId={2} count={4} />);
    expect(screen.getByRole("status").textContent).toBe("Finished loading 4 products");
  });

  it("puts an identical message in again as a new node, so the region changes", () => {
    const { rerender } = render(<LoadStatus loading={false} count={4} loadId={0} />);
    rerender(<LoadStatus loading={false} loadId={1} count={4} />);
    const status = screen.getByRole("status");
    const first = status.firstChild;
    rerender(<LoadStatus loading={false} loadId={2} count={4} />);
    expect(screen.getByRole("status")).toBe(status);
    expect(status.textContent).toBe("Finished loading 4 products");
    expect(status.firstChild).not.toBe(first);
  });

  it("leaves the message alone when only the count changes between loads", () => {
    const { rerender } = render(<LoadStatus loading={false} count={0} loadId={0} />);
    rerender(<LoadStatus loading={false} loadId={1} count={4} />);
    rerender(<LoadStatus loading={false} loadId={1} count={0} />);
    expect(screen.getByRole("status").textContent).toBe("Finished loading 4 products");
  });
});
