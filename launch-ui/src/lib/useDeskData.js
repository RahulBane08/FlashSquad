import { useCallback, useEffect, useState } from "react";
import { get } from "./api";

const EMPTY = { config: null, desk: null, captures: [], notable: [], activity: [], ledger: null, sources: null };

export const useDeskData = () => {
  const [data, setData] = useState(EMPTY);

  const load = useCallback(async () => {
    // Everything on the page comes from the chain-indexed snapshot; there is no example dataset.
    const snapshot = await get("/desk", null);
    setData((current) => snapshot
      ? { ...snapshot, disconnected: false }
      : { ...current, disconnected: true });
  }, []);

  useEffect(() => {
    let busy = false;
    const refresh = async () => {
      if (busy || document.hidden) return;
      busy = true;
      try { await load(); } finally { busy = false; }
    };
    void refresh();
    const timer = setInterval(refresh, 15_000);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [load]);

  return data;
};
