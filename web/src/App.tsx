import { useEffect, useState } from 'react';
import { ArchiveView } from './components/ArchiveView';
import { FilesView } from './components/FilesView';
import { HomeView } from './components/HomeView';
import { LiveView } from './components/LiveView';
import { BUILD, REPO_URL, buildDateText, shortCommit } from './lib/build';
import type { Dataset } from './lib/types';
import type { View } from './lib/urlState';
import { readView, writeParams } from './lib/urlState';

const TABS: { id: View; label: string; subtitle: string }[] = [
  { id: 'home', label: 'Home', subtitle: 'Sky quality & cloud sensor by Astrometers' },
  { id: 'live', label: 'Live', subtitle: 'Live data from a sensor' },
  { id: 'archive', label: 'Archive', subtitle: 'HDF5 logs from a web directory' },
  { id: 'files', label: 'Files', subtitle: 'HDF5 logs from your disk' },
];

const ARCHIVE_PARAMS = { src: null, station: null, date: null, mode: null, files: null };

export function App() {
  const [view, setView] = useState<View>(readView);
  const [localData, setLocalData] = useState<Dataset | null>(null);
  // Archiv se připojuje k serveru až při prvním otevření a pak zůstává
  // načtený, aby přepnutí záložky neztratilo výběr.
  const [archiveOpened, setArchiveOpened] = useState(view === 'archive');
  // Zdroj zvolený na úvodní stránce; `id` odliší opakované otevření téhož.
  const [archiveRequest, setArchiveRequest] = useState<{ url: string; id: number } | null>(null);

  useEffect(() => {
    if (view === 'archive') setArchiveOpened(true);
    // Parametry archivu patří jen k archivu; jinde by v odkazu mátly.
    // Úvodní stránka má adresu bez parametrů.
    writeParams(
      view === 'archive' ? { view: 'archive' } : { view: view === 'home' ? null : view, ...ARCHIVE_PARAMS },
    );
  }, [view]);

  const openArchive = (url: string) => {
    // Nově připojený archiv si zdroj přečte z adresy, už otevřený z `request`.
    writeParams({ view: 'archive', src: url, date: null, mode: null, files: null });
    setArchiveRequest((prev) => ({ url, id: (prev?.id ?? 0) + 1 }));
    setView('archive');
  };

  const current = TABS.find((tab) => tab.id === view)!;

  return (
    <div className="app-shell">
      <header className="top-bar">
        <a
          className="brand"
          href="./"
          onClick={(e) => {
            e.preventDefault();
            setView('home');
          }}
        >
          <svg className="brand-mark" viewBox="0 0 32 32" aria-hidden="true">
            <circle cx="16" cy="16" r="15" fill="#0f1626" stroke="currentColor" strokeWidth="1.5" />
            <path d="M5 21a11 11 0 0 1 22 0" fill="none" stroke="currentColor" strokeWidth="1.5" />
            <circle cx="11" cy="12" r="1.3" fill="#f0b849" />
            <circle cx="20" cy="8.5" r="1" fill="#f0b849" />
            <circle cx="23" cy="15" r="0.9" fill="#f0b849" />
          </svg>
          <div className="title-block">
            <h1>AMSKY Viewer</h1>
            <p className="subtitle">{current.subtitle}</p>
          </div>
        </a>
        <nav className="tabs" aria-label="Data source">
          {TABS.map((tab) => (
            <button
              key={tab.id}
              type="button"
              className={tab.id === view ? 'active' : ''}
              aria-current={tab.id === view ? 'page' : undefined}
              onClick={() => setView(tab.id)}
            >
              {tab.label}
            </button>
          ))}
        </nav>
      </header>

      {view === 'home' && (
        <main className="view">
          <HomeView onOpenArchive={openArchive} onOpenView={setView} />
        </main>
      )}
      <main className="view" hidden={view !== 'live'}>
        <LiveView
          onOpenRecording={(data) => {
            setLocalData(data);
            setView('files');
          }}
        />
      </main>
      {archiveOpened && (
        <main className="view" hidden={view !== 'archive'}>
          <ArchiveView request={archiveRequest} />
        </main>
      )}
      {view === 'files' && (
        <main className="view">
          <FilesView data={localData} onData={setLocalData} />
        </main>
      )}

      <footer className="footer">
        <a href="https://astrometers.eu/">Astrometers</a>
        <a href="https://astrometers.eu/products/AMSKY02/">AMSKY02</a>
        <a href="https://astrometers.eu/docs/AMSKY/">Documentation</a>
        <a href={REPO_URL}>Source code</a>
        <span className="build-stamp" title={`Viewer v${BUILD.version}, commit ${BUILD.commit || 'unknown'}`}>
          v{BUILD.version} · build{' '}
          {BUILD.commit ? <a href={`${REPO_URL}/commit/${BUILD.commit}`}>{shortCommit()}</a> : shortCommit()} ·{' '}
          <time dateTime={BUILD.date}>{buildDateText()}</time>
        </span>
      </footer>
    </div>
  );
}
