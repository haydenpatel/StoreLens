import React, { useEffect, useRef, useState } from "react";
import { formatCount } from "@/lib/locale";

// outcome mirrors what the visible warning says: "finished" (clean end),
// "cancelled" (the user stopped it) or "incomplete" (a page error or the
// paging limit cut it short).
function endMessage(count, outcome) {
  if (count <= 0) return "Loading stopped";
  const n = formatCount(count);
  if (outcome === "cancelled") return `Loading stopped after ${n} products`;
  if (outcome === "incomplete") return `Loaded ${n} products; some could not be loaded`;
  return `Finished loading ${n} products`;
}

// Screen-reader announcement of a collection load: once when it starts and once
// when it ends (finished, stopped by the user, or cut short by an error or
// limit), never per fetched page, which would queue many polite announcements
// on a large collection. It stays mounted (empty until the first load) because
// a live region added to the page together with its text is often not
// announced. The visible spinner and running count are hidden from assistive
// tech (`aria-hidden`) so nothing is read twice.
//
// `loadId` changes each time a load starts. A load served from a cache can end
// before React renders it as loading, so the change is what shows it happened.
// The text is keyed by it: a message identical to the previous load's is then
// still a change to the live region (a new node), so it can be announced again.
export default function LoadStatus({ loading, loadId = 0, count, outcome = "finished" }) {
  const [announcement, setAnnouncement] = useState({ loadId, message: "" });
  const previous = useRef({ loading: false, loadId });

  useEffect(() => {
    const { loading: wasLoading, loadId: previousLoadId } = previous.current;
    previous.current = { loading, loadId };
    if (loading) {
      if (!wasLoading) setAnnouncement({ loadId, message: "Loading products" });
    } else if (wasLoading || loadId !== previousLoadId) {
      setAnnouncement({ loadId, message: endMessage(count, outcome) });
    }
  }, [loading, loadId, count, outcome]);

  return (
    <p role="status" className="sr-only">
      <span key={announcement.loadId}>{announcement.message}</span>
    </p>
  );
}
