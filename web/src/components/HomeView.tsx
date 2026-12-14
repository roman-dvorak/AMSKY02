import { useState } from 'react';
import { BUILD, REPO_URL, buildDateText, shortCommit } from '../lib/build';
import type { ArchiveSource } from '../lib/sources';
import { loadSources, normalizeSourceUrl, removeSource, setPinned, sourceLabel } from '../lib/sources';

// Obrázky se načítají přímo z webu Astrometers a z README repozitáře.
const PRODUCT_IMAGE = 'https://astrometers.eu/images/products/AMSKY02_main.webp';
const LOGO_IMAGE = 'https://github.com/user-attachments/assets/2135c8e6-5789-47cd-ac9b-e2287eecc98f';

const LINKS = {
  astrometers: 'https://astrometers.eu/',
  product: 'https://astrometers.eu/products/AMSKY02/',
  docs: 'https://astrometers.eu/docs/AMSKY/',
  pypi: 'https://pypi.org/project/amsky/',
  contact: 'mailto:info@astrometers.eu',
};

function ago(ms: number, now = Date.now()): string {
  if (!ms) return '';
  const minutes = Math.round((now - ms) / 60_000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours} h ago`;
  return `${Math.round(hours / 24)} days ago`;
}

/** Úvodní stránka: co je AMSKY, odkazy, rychlé otevření archivu a poslední zdroje. */
export function HomeView({
  onOpenArchive,
  onOpenView,
}: {
  onOpenArchive(url: string): void;
  onOpenView(view: 'live' | 'archive' | 'files'): void;
}) {
  const [sources, setSources] = useState<ArchiveSource[]>(loadSources);
  const [input, setInput] = useState('');
  const [invalid, setInvalid] = useState(false);

  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    const url = normalizeSourceUrl(input);
    if (!url) {
      setInvalid(true);
      return;
    }
    onOpenArchive(url);
  };

  return (
    <div className="home">
      <section className="card home-hero">
        <a className="home-photo" href={LINKS.product}>
          <img src={PRODUCT_IMAGE} alt="AMSKY02 sensor" width={1000} height={750} loading="lazy" />
        </a>
        <div className="home-intro">
          <a className="home-logo" href={LINKS.astrometers}>
            <img src={LOGO_IMAGE} alt="Astrometers" width={64} height={64} />
            <span>Astrometers</span>
          </a>
          <h2>AMSKY02 — sky quality &amp; cloud sensor</h2>
          <p>
            AMSKY02 from <a href={LINKS.astrometers}>Astrometers</a> measures sky brightness (SQM, mag/arcsec²) and
            detects clouds from the thermal infrared image of the whole sky. It connects over USB-C or RS485 and fits
            into observatory automation.
          </p>
          <p className="muted">
            This viewer runs entirely in your browser: connect a sensor over USB, browse hourly HDF5 logs published on a
            web server, or open logs from your disk.
          </p>
        </div>
        <nav className="home-links" aria-label="Astrometers links">
          <a className="home-link primary-link" href={LINKS.product}>
            <strong>Buy AMSKY02</strong>
            <span>Product page, specifications and ordering</span>
          </a>
          <a className="home-link" href={LINKS.docs}>
            <strong>Documentation</strong>
            <span>Installation, protocol and configuration</span>
          </a>
          <a className="home-link" href={LINKS.pypi}>
            <strong>Python software</strong>
            <span>
              <code>pip install amsky</code> — logger and desktop viewer
            </span>
          </a>
          <a className="home-link" href={REPO_URL}>
            <strong>Source code</strong>
            <span>Firmware, hardware and this viewer on GitHub</span>
          </a>
          <a className="home-link" href={LINKS.astrometers}>
            <strong>astrometers.eu</strong>
            <span>Other instruments · {LINKS.contact.slice(7)}</span>
          </a>
        </nav>
      </section>

      <div className="home-grid">
        <section className="card home-open">
          <div className="card-head">
            <h2>Open data</h2>
          </div>
          <form className="source-form" onSubmit={submit}>
            <label className="field grow">
              <span className="label">Link to a directory with HDF5 logs</span>
              <input
                type="text"
                inputMode="url"
                value={input}
                onChange={(e) => {
                  setInput(e.target.value);
                  setInvalid(false);
                }}
                placeholder="https://example.org/meteo/station/AMSKY02/"
                spellCheck={false}
                autoComplete="url"
                aria-invalid={invalid}
              />
            </label>
            <button type="submit" className="primary" disabled={!input.trim()}>
              Open
            </button>
          </form>
          {invalid && <div className="error-banner">Enter a valid address starting with http:// or https://.</div>}

          <div className="source-group">
            <h3>Recent data</h3>
            {sources.length > 0 ? (
              <ul className="source-list">
                {sources.map((source) => (
                  <li key={source.url} className="source-item">
                    <button type="button" className="source-open" onClick={() => onOpenArchive(source.url)}>
                      <span className="source-name">
                        {sourceLabel(source.url)}
                        {source.lastUsed > 0 && <span className="source-when"> · {ago(source.lastUsed)}</span>}
                      </span>
                      <span className="source-url">{source.url}</span>
                    </button>
                    <button
                      type="button"
                      className={`icon-btn ${source.pinned ? 'active' : ''}`}
                      onClick={() => setSources((list) => setPinned(list, source.url, !source.pinned))}
                      title={source.pinned ? 'Unpin' : 'Pin — keep in the list permanently'}
                      aria-label={source.pinned ? `Unpin ${source.url}` : `Pin ${source.url}`}
                      aria-pressed={source.pinned}
                    >
                      {source.pinned ? '★' : '☆'}
                    </button>
                    <button
                      type="button"
                      className="icon-btn"
                      onClick={() => setSources((list) => removeSource(list, source.url))}
                      title="Remove from the list"
                      aria-label={`Remove ${source.url} from the list`}
                    >
                      ✕
                    </button>
                  </li>
                ))}
              </ul>
            ) : (
              <div className="empty">Archives you open are remembered here in this browser. Pin (☆) the ones you want to keep for good.</div>
            )}
          </div>
        </section>

        <section className="card home-actions">
          <div className="card-head">
            <h2>Other ways in</h2>
          </div>
          <button type="button" className="home-action" onClick={() => onOpenView('live')}>
            <strong>Live sensor</strong>
            <span>Connect AMSKY02 over USB (Chrome, Edge) or read the Python viewer API.</span>
          </button>
          <button type="button" className="home-action" onClick={() => onOpenView('archive')}>
            <strong>Archive</strong>
            <span>Pinned and recent archive sources, day and hour browser.</span>
          </button>
          <button type="button" className="home-action" onClick={() => onOpenView('files')}>
            <strong>Files</strong>
            <span>Open HDF5 logs from your disk — nothing is uploaded.</span>
          </button>
          <dl className="build-info">
            <dt>Viewer</dt>
            <dd>v{BUILD.version}</dd>
            <dt>Build</dt>
            <dd>
              {BUILD.commit ? (
                <a href={`${REPO_URL}/commit/${BUILD.commit}`}>{shortCommit()}</a>
              ) : (
                shortCommit()
              )}
            </dd>
            <dt>Built</dt>
            <dd>
              <time dateTime={BUILD.date}>{buildDateText()}</time>
            </dd>
          </dl>
        </section>
      </div>
    </div>
  );
}
