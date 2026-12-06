import { useCallback, useEffect, useState } from "react";
import { get, replayMode } from "./api";

const EMPTY = { config: null, desk: null, captures: [], activity: [], ledger: null, sources: null };

export const useDeskData = () => {
  const [data, setData] = useState(EMPTY);

  const load = useCallback(async () => {
    if (!replayMode) {
      const snapshot = await get("/desk", null);
      setData((current) => snapshot
        ? { ...snapshot, disconnected: false }
        : { ...current, disconnected: true });
      return;
    }
    const [config, desk, captures, activity, ledger] = await Promise.all([
      get("/config", null),
      get("/desk", null),
      get("/captures", []),
      get("/activity?limit=60", []),
      get("/ledger", null),
    ]);
    setData({
      config,
      desk,
      captures: Array.isArray(captures) ? captures : [],
      activity: Array.isArray(activity) ? activity : [],
      ledger,
      loaded: true,
    });
  }, []);

  useEffect(() => {
    let busy = false;
    const refresh = async () => {
      if (busy || document.hidden) return;
      busy = true;
      try { await load(); } finally { busy = false; }
    };
    void refresh();
    if (replayMode) return undefined;
    const timer = setInterval(refresh, 15_000);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [load]);

  return data;
};
