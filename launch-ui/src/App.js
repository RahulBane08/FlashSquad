import { useEffect, useState } from "react";
import "@/App.css";
import { useDeskData } from "./lib/useDeskData";
import { replayMode } from "./lib/api";
import { startLenis, lenisRef } from "./lib/lenis";
import { Nav } from "./components/Nav";
import { Hero } from "./components/Hero";
import { Marquee } from "./components/Marquee";
import { Feed } from "./components/Feed";
import { Captures } from "./components/Captures";
import { Ledger } from "./components/Ledger";
import { Footer } from "./components/Footer";
import { CaptureDrawer } from "./components/CaptureDrawer";

function App() {
  const { config, desk, captures, activity, ledger, sources, disconnected } = useDeskData();
  const [openId, setOpenId] = useState(null);
  const [replay, setReplay] = useState(null);

  useEffect(() => {
    const stop = startLenis();
    return () => stop();
  }, []);

  const onReplay = (cap) => {
    setOpenId(null);
    setReplay((r) => ({ cap, key: (r?.key ?? 0) + 1 }));
    setTimeout(() => {
      if (lenisRef.current) lenisRef.current.scrollTo(0);
      else window.scrollTo({ top: 0, behavior: "smooth" });
    }, 350);
  };

  const sourceStatus = (
    <div className="desk-source-status" data-testid="desk-source-status" role="status">
        {replayMode ? "Illustrative replay · Example figures and placeholder receipts" : (
          <>
            <span>Base Sepolia · {disconnected ? "connection lost" :
              { current: "verified at safe block", catching_up: "indexing receipts", stale: "last verified snapshot", unavailable: "RPC unavailable" }[sources?.chain] || "connecting"}
              {sources?.indexed_to && ` ${Number(sources.indexed_to).toLocaleString("en-US")}`}
              {sources?.chain_updated_at && (disconnected || sources.chain === "stale") &&
                ` · last checked ${new Date(sources.chain_updated_at).toISOString().slice(11, 19)} UTC`}
            </span>
            <span>Wallet balances · {disconnected && sources?.balances_updated_at ? "stale" : sources?.balances || "loading"}</span>
            <span>Worker telemetry · {disconnected && sources?.worker_updated_at ? "stale" : sources?.worker || "unavailable"}</span>
          </>
        )}
        <a href={replayMode ? "/" : "/?view=replay"}>{replayMode ? "View on-chain desk" : "Open illustrative replay"}</a>
      </div>
  );

  return (
    <div className="grain min-h-screen" data-testid="app-root">
      <Nav mode={replayMode ? "recorded" : "live"} />
      <main>
        <Hero desk={desk} replay={replay} config={config} sourceStatus={sourceStatus} />
        <Marquee />
        <Feed activity={activity} agents={config?.agents} onOpen={setOpenId} />
        <Captures captures={captures} onOpen={setOpenId} />
        <Ledger ledger={ledger} captures={captures} onOpen={setOpenId} />
      </main>
      <Footer config={config} />
      <CaptureDrawer id={openId} capture={replayMode ? undefined : captures.find((capture) => capture.id === openId)} onClose={() => setOpenId(null)} onReplay={onReplay} explorer={config?.explorer} />
    </div>
  );
}

export default App;
