import { useEffect, useRef, useState } from "react";
import "@/App.css";
import { useDeskData } from "./lib/useDeskData";
import { startLenis, scrollToId } from "./lib/lenis";
import { Nav } from "./components/Nav";
import { Hero } from "./components/Hero";
import { Marquee } from "./components/Marquee";
import { Feed } from "./components/Feed";
import { Captures } from "./components/Captures";
import { Notable } from "./components/Notable";
import { Ledger } from "./components/Ledger";
import { Footer } from "./components/Footer";
import { CaptureDrawer } from "./components/CaptureDrawer";

function App() {
  const { config, desk, captures, activity, ledger, sources, disconnected, notable } = useDeskData();
  const [openId, setOpenId] = useState(null);
  const [replay, setReplay] = useState(null);
  const pendingReplay = useRef(null);
  const rebatePools = config?.rebate_pools?.filter((pool) => pool?.label);

  useEffect(() => {
    const stop = startLenis();
    return () => stop();
  }, []);

  const onReplay = (cap) => {
    pendingReplay.current = cap;
    setOpenId(null);
  };

  const onDrawerClosed = (event) => {
    const cap = pendingReplay.current;
    if (!cap) return;
    pendingReplay.current = null;
    event.preventDefault();
    scrollToId("desk-visual", { force: true, immediate: true });
    document.getElementById("desk-replay")?.focus({ preventScroll: true });
    setReplay((r) => ({ cap, key: (r?.key ?? 0) + 1 }));
  };

  const sourceStatus = (
    <div className="desk-source-status" data-testid="desk-source-status" role="status">
          <>
            <span>{disconnected ? "Chain connection lost" :
              { current: "Verified at safe block", catching_up: "Indexing receipts", stale: "Last verified snapshot", unavailable: "RPC unavailable" }[sources?.chain] || "Connecting"}
              {sources?.indexed_to && ` ${Number(sources.indexed_to).toLocaleString("en-US")}`}
              {sources?.chain_updated_at && (disconnected || sources.chain === "stale") &&
                ` · last checked ${new Date(sources.chain_updated_at).toISOString().slice(11, 19)} UTC`}
            </span>
            <span>Wallet balances · {disconnected && sources?.balances_updated_at ? "stale" : sources?.balances || "loading"}</span>
            <span>Worker telemetry · {disconnected && sources?.worker_updated_at ? "stale" : sources?.worker || "unavailable"}</span>
          </>
      </div>
  );

  return (
    <div className="grain min-h-screen" data-testid="app-root">
      <Nav mode="live" />
      <main>
        <Hero desk={desk} replay={replay} sourceStatus={sourceStatus} />
        <Marquee />
        <Feed activity={activity} agents={config?.agents} onOpen={setOpenId} />
        <Notable notable={notable} captureIds={new Set(captures.map((capture) => capture.id))} onOpen={setOpenId} explorer={config?.explorer} />
        <Captures captures={captures} onOpen={setOpenId} />
        <Ledger ledger={ledger} captures={captures} onOpen={setOpenId} rebatePools={rebatePools} />
      </main>
      <Footer config={config} rebatePools={rebatePools} />
      <CaptureDrawer id={openId} capture={captures.find((capture) => capture.id === openId)} onClose={() => setOpenId(null)} onReplay={onReplay} onCloseAutoFocus={onDrawerClosed} explorer={config?.explorer} />
    </div>
  );
}

export default App;
