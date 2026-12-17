import { HashRouter, Link, NavLink, Route, Routes } from 'react-router-dom';
import { WalletProvider, useWallet } from './wallet';
import Board from './pages/Board';
import Trade from './pages/Trade';
import Portfolio from './pages/Portfolio';
import BatchPage from './pages/BatchPage';
import UnderTheHood from './pages/UnderTheHood';
import { shortAddr } from './format';
import { CHAIN_ID } from './config';
import { Chip } from './components/ui';

function WalletButton() {
  const w = useWallet();
  if (!w.address) {
    return (
      <div className="wallet">
        <button type="button" className="btn small" onClick={() => w.connectInjected()} disabled={w.connecting}>
          {w.connecting ? 'Connecting…' : 'Connect wallet'}
        </button>
        {w.burnerAvailable ? (
          <button type="button" className="btn ghost small" onClick={() => w.connectBurner()} title="Local dev burner (testnet only)">
            Use test burner
          </button>
        ) : null}
        {w.error ? (
          <span className="wallet-err small" role="alert">
            {w.error}
          </span>
        ) : null}
      </div>
    );
  }
  return (
    <div className="wallet">
      {!w.chainOk ? (
        <button type="button" className="btn small warnbtn" onClick={() => w.switchChain()}>
          Switch to BSC testnet
        </button>
      ) : null}
      <Chip tone={w.chainOk ? 'ok' : 'warn'} title={w.address}>
        <span className="dotlive" aria-hidden />
        <span className="mono">{shortAddr(w.address)}</span>
        {w.kind === 'burner' ? ' · burner' : ''}
      </Chip>
      <button type="button" className="btn ghost small" onClick={() => w.disconnect()}>
        Disconnect
      </button>
    </div>
  );
}

function NotFound() {
  return (
    <section className="card">
      <div className="eyebrow">404</div>
      <h2>Nothing here</h2>
      <p className="muted">
        That page does not exist. <Link to="/">Back to the batch board →</Link>
      </p>
    </section>
  );
}

function Shell() {
  return (
    <div className="app">
      <header className="topbar">
        <div className="wrap bar">
          <Link to="/" className="brand" aria-label="VeilBatch home">
            <span className="logo" aria-hidden>
              ◈
            </span>
            <span>VeilBatch</span>
          </Link>
          <nav className="nav" aria-label="Main">
            <NavLink to="/" end>
              Board
            </NavLink>
            <NavLink to="/trade">Trade</NavLink>
            <NavLink to="/portfolio">Portfolio</NavLink>
            <NavLink to="/under-the-hood">Under the hood</NavLink>
          </nav>
          <WalletButton />
        </div>
      </header>
      <div className="teststrip">
        <div className="wrap small">
          <span className="pulse" aria-hidden /> Testnet only (chain {CHAIN_ID}) · orders encrypted in your browser with Zama FHEVM · mock assets, real ciphertexts
        </div>
      </div>
      <main className="wrap main">
        <Routes>
          <Route path="/" element={<Board />} />
          <Route path="/trade" element={<Trade />} />
          <Route path="/portfolio" element={<Portfolio />} />
          <Route path="/batch/:id" element={<BatchPage />} />
          <Route path="/under-the-hood" element={<UnderTheHood />} />
          <Route path="*" element={<NotFound />} />
        </Routes>
      </main>
      <footer className="wrap foot small muted">
        VeilBatch · confidential sealed-batch auction on BNB Smart Chain testnet · FHEVM by Zama Protocol
      </footer>
    </div>
  );
}

export default function App() {
  return (
    <WalletProvider>
      <HashRouter>
        <Shell />
      </HashRouter>
    </WalletProvider>
  );
}
