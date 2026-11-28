import { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import './style.css';

const blank = { store: '', category: '', action: '', actor: '', from: '', to: '', q: '' };
const defaults = { total: 0, connectedStores: 0, unknownActors: 0, deployments: 0 };
const dateFormat = new Intl.DateTimeFormat('en-IN', {
  timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'short',
});
const time = value => value ? dateFormat.format(new Date(value)) : 'Unavailable';
const title = value => value ? value.charAt(0).toUpperCase() + value.slice(1) : 'Unavailable';
const sourceName = source => source === 'simulated_ci' ? 'Simulated CI' : 'Shopify webhook';
const pageSize = 10;

function filtersToQuery(filters, cursor) {
  const params = new URLSearchParams({ limit: String(pageSize) });
  for (const [key, value] of Object.entries(filters)) {
    if (value) params.set(key, key === 'from' || key === 'to' ? value + ':00+05:30' : value);
  }
  if (cursor) params.set('cursor', cursor);
  return params.toString();
}

async function json(path, key, signal) {
  const res = await fetch(path, { headers: { Authorization: 'Bearer ' + key }, signal });
  const data = await res.json();
  if (!res.ok) {
    const error = new Error(data.error?.message ?? 'Could not retrieve the audit data.');
    error.status = res.status;
    error.requestId = res.headers.get('X-Request-Id');
    throw error;
  }
  return data;
}

function Login({ enter, error }) {
  const [value, setValue] = useState('');
  return <main className="login-page">
    <section className="login-card">
      <Brand />
      <h1>Open Master Logs</h1>
      <p>Enter the operator key for this local audit dashboard.</p>
      <form onSubmit={event => { event.preventDefault(); enter(value.trim()); setValue(''); }}>
        <label htmlFor="access-key">Operator key</label>
        <input id="access-key" type="password" required autoComplete="off" value={value} onChange={event => setValue(event.target.value)} />
        <button className="primary" type="submit">Open dashboard</button>
      </form>
      {error && <p role="alert" className="error">{error}</p>}
    </section>
  </main>;
}

function Brand() {
  return <div className="brand">
    <span className="brand-mark" aria-hidden="true"><i /><i /><i /></span>
    <span>Master<span className="brand-accent">Logs</span></span>
  </div>;
}

function FilterSelect({ label, value, change, options }) {
  return <label>{label}
    <select value={value} onChange={event => change(event.target.value)}>
      {options.map(([id, text]) => <option key={id} value={id}>{text}</option>)}
    </select>
  </label>;
}

function Filters({ filters, stores, apply }) {
  const [draft, setDraft] = useState(filters);
  const set = name => value => setDraft(previous => ({ ...previous, [name]: value }));
  const update = name => event => set(name)(event.target.value);
  return <form className="filters" onSubmit={event => { event.preventDefault(); apply(draft); }}>
    <label className="search">Search activity
      <input type="search" value={draft.q} onChange={update('q')} placeholder="Resource name, ID, or description" />
    </label>
    <FilterSelect label="Store" value={draft.store} change={set('store')} options={ [['', 'All stores'], ...stores.map(store => [store.domain, store.name])] } />
    <FilterSelect label="Category" value={draft.category} change={set('category')} options={[['', 'All categories'], ['product', 'Product'], ['collection', 'Collection'], ['theme', 'Theme']]} />
    <FilterSelect label="Action" value={draft.action} change={set('action')} options={[['', 'All actions'], ['created', 'Created'], ['updated', 'Updated'], ['deployed', 'Deployed']]} />
    <FilterSelect label="Actor" value={draft.actor} change={set('actor')} options={[['', 'All actors'], ['unknown', 'Unknown'], ['system', 'System']]} />
    <label>From (IST)<input type="datetime-local" value={draft.from} onChange={update('from')} /></label>
    <label>To (IST)<input type="datetime-local" min={draft.from || undefined} value={draft.to} onChange={update('to')} /></label>
    <div className="filter-actions">
      <button type="button" className="quiet" onClick={() => { setDraft(blank); apply(blank); }}>Clear</button>
      <button type="submit" className="primary">Apply filters</button>
    </div>
  </form>;
}

function Metrics({ summary }) {
  const cards = [
    ['Matched activity', summary.total, 'cyan'],
    ['Connected stores', summary.connectedStores, 'blue'],
    ['Unknown actors', summary.unknownActors, 'amber'],
    ['Simulated deployments', summary.deployments, 'mint'],
  ];
  return <section className="metrics" aria-label="Audit summary">
    {cards.map(([label, count, color]) => <div className="metric" key={label}>
      <span className={'metric-mark ' + color} aria-hidden="true" />
      <span className="metric-label">{label}</span>
      <strong>{count.toLocaleString('en-IN')}</strong>
    </div>)}
  </section>;
}

function ActivityDetails({ id, accessKey, close }) {
  const dialog = useRef(null);
  const [row, setRow] = useState(null);
  const [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    dialog.current.showModal();
    json('/api/activities/' + id, accessKey, controller.signal).then(setRow).catch(err => {
      if (err.name !== 'AbortError') setError(err.message);
    });
    return () => controller.abort();
  }, [id, accessKey]);
  return <dialog ref={dialog} className="details" aria-labelledby="detail-title" onCancel={event => { event.preventDefault(); close(); }}>
    <header className="detail-head">
      <div><span className="eyebrow">{row ? title(row.resourceType) + ' activity' : 'Activity'}</span>
        <h2 id="detail-title">{row?.resourceName ?? 'Activity details'}</h2></div>
      <button className="quiet" onClick={close}>Close</button>
    </header>
    {error && <p role="alert" className="error">{error}</p>}
    {!row && !error && <p role="status">Loading activity details…</p>}
    {row && <>
      <p className="detail-description">{row.description}</p>
      <dl className="detail-grid">
        <div><dt>Store</dt><dd>{row.shopDomain}</dd></div>
        <div><dt>Action</dt><dd>{title(row.action)}</dd></div>
        <div><dt>Actor</dt><dd>{row.actorName ?? 'Unknown'}</dd></div>
        <div><dt>Source</dt><dd>{sourceName(row.source)}</dd></div>
        <div><dt>Occurred (IST)</dt><dd>{time(row.eventTimestamp)}</dd></div>
        <div><dt>Received (IST)</dt><dd>{time(row.receivedAt)}</dd></div>
        <div><dt>Resource ID</dt><dd className="mono">{row.resourceId ?? 'Unavailable'}</dd></div>
        <div><dt>Source event ID</dt><dd className="mono">{row.sourceEventId}</dd></div>
      </dl>
      <h3>Field changes</h3>
      {row.comparison.basis === 'unavailable' ? <p className="muted">Previous values are unavailable for this event.</p> : <>
        <p className="muted">{row.comparison.basis === 'previous_observation'
          ? 'Compared with the previous observed event on ' + time(row.comparison.previousEventAt) + ' IST.'
          : 'The event supplied the previous values.'}</p>
        {row.comparison.changes.length ? <table className="delta"><thead><tr><th>Field</th><th>Before</th><th>After</th></tr></thead>
          <tbody>{row.comparison.changes.map(change => <tr key={change.field}><th>{title(change.field)}</th><td>{change.before}</td><td>{change.after}</td></tr>)}</tbody>
        </table> : <p className="muted">No changes found among the comparable fields.</p>}
      </>}
      <details className="payload"><summary>Observed values</summary><pre>{JSON.stringify(row.after, null, 2)}</pre></details>
    </>}
  </dialog>;
}

function ActivityTable({ rows, stores, loading, view }) {
  if (loading) return <p role="status" className="empty">Loading activity…</p>;
  if (!rows.length) return <p className="empty">No activity matches these filters.</p>;
  const names = new Map(stores.map(store => [store.domain, store.name]));
  return <div className="table-scroll"><table>
    <thead><tr><th>Activity</th><th>Store</th><th>Category</th><th>Actor</th><th>Source</th><th>Time (IST)</th></tr></thead>
    <tbody>{rows.map(row => <tr key={row.id}>
      <td><button className="resource-link" onClick={() => view(row.id)}>{row.resourceName}</button><small>{title(row.action)}</small></td>
      <td>{names.get(row.shopDomain) ?? row.shopDomain}</td>
      <td><span className={'pill ' + row.resourceType}>{title(row.resourceType)}</span></td>
      <td>{row.actorName ?? 'Unknown'}</td>
      <td>{sourceName(row.source)}</td>
      <td>{time(row.eventTimestamp ?? row.receivedAt)}{!row.eventTimestamp && <small>Receipt time</small>}</td>
    </tr>)}</tbody>
  </table></div>;
}

function Dashboard({ accessKey, logout }) {
  const [filters, setFilters] = useState(blank);
  const [stores, setStores] = useState([]);
  const [rows, setRows] = useState([]);
  const [summary, setSummary] = useState(defaults);
  const [pages, setPages] = useState([null]);
  const [next, setNext] = useState(null);
  const [active, setActive] = useState(null);
  const [view, setView] = useState('activity');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [refresh, setRefresh] = useState(0);
  const cursor = pages.at(-1);

  useEffect(() => {
    const controller = new AbortController();
    const signal = controller.signal;
    setLoading(true);
    setError('');
    Promise.all([
      json('/api/activities?' + filtersToQuery(filters, cursor), accessKey, signal),
      json('/api/activities/summary?' + filtersToQuery(filters), accessKey, signal),
      json('/api/stores', accessKey, signal),
    ]).then(([result, stats, registry]) => {
      setRows(result.activities); setNext(result.nextCursor); setSummary(stats); setStores(registry.stores);
    }).catch(err => {
      if (err.name === 'AbortError') return;
      if (err.status === 401) return logout('The operator key was rejected.');
      setError(err.message + (err.requestId ? ' Request ID ' + err.requestId : ''));
    }).finally(() => { if (!signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [accessKey, filters, cursor, refresh, logout]);

  function apply(newFilters) {
    setPages([null]);
    setFilters({ ...newFilters });
  }

  return <div className="shell">
    <aside className="sidebar">
      <Brand />
      <nav aria-label="Dashboard">
        <button className={view === 'activity' ? 'selected' : ''} aria-current={view === 'activity' ? 'page' : undefined} onClick={() => setView('activity')}>
          <span aria-hidden="true">≡</span> Activity stream
        </button>
        <button className={view === 'stores' ? 'selected' : ''} aria-current={view === 'stores' ? 'page' : undefined} onClick={() => setView('stores')}>
          <span aria-hidden="true">▦</span> Connected stores
        </button>
      </nav>
      <div className="sidebar-end">
        <p><span className="live-dot" /> Local audit workspace</p>
        <button className="signout" onClick={() => logout('')}>Sign out</button>
      </div>
    </aside>
    <main className="workspace">
      <header className="page-head">
        <div>
          <span className="eyebrow">Shopify audit</span>
          <h1>{view === 'activity' ? 'Activity stream' : 'Connected stores'}</h1>
          <p>{view === 'activity' ? 'Review Shopify changes and simulated deployments.' : 'Stores verified for this audit app.'}</p>
        </div>
        <button className="quiet refresh" onClick={() => { setPages([null]); setRefresh(value => value + 1); }}>Refresh</button>
      </header>
      {error && <p role="alert" className="error">{error}</p>}
      {view === 'activity' ? <>
        <Metrics summary={summary} />
        <section className="panel" aria-labelledby="events-title">
          <header className="panel-head"><h2 id="events-title">Audit events</h2><span>Newest received first</span></header>
          <Filters filters={filters} stores={stores} apply={apply} />
          <ActivityTable rows={rows} stores={stores} loading={loading} view={setActive} />
          <footer className="pager">
            <span>Page {pages.length}</span>
            <div>
              <button className="quiet" disabled={loading || pages.length === 1} onClick={() => setPages(current => current.slice(0, -1))}>Previous</button>
              <button className="quiet" disabled={loading || !next} onClick={() => setPages(current => [...current, next])}>Next</button>
            </div>
          </footer>
        </section>
      </> : <section className="panel stores-panel">
        {stores.map(store => <div className="store-row" key={store.domain}>
          <div><h2>{store.name}</h2><p>{store.domain}</p></div>
          <span className="pill collection">{title(store.status)}</span>
          <p>Connected {time(store.connectedAt)} IST</p>
        </div>)}
        {!stores.length && !loading && <p className="empty">No stores have been registered.</p>}
      </section>}
    </main>
    {active && <ActivityDetails key={active} id={active} accessKey={accessKey} close={() => setActive(null)} />}
  </div>;
}

function App() {
  const [key, setKey] = useState('');
  const [error, setError] = useState('');
  const logout = useRef(message => { setKey(''); setError(message); }).current;
  return key ? <Dashboard accessKey={key} logout={logout} /> : <Login error={error} enter={setKey} />;
}

createRoot(document.getElementById('root')).render(<App />);
