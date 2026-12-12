import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { FormEvent, ReactNode, TouchEvent } from 'react';
import {
  ArrowDownUp, ArrowLeft, ArrowRight, BarChart3, Camera, Check, ChevronDown,
  CircleHelp, ClipboardList, Layers3, LogOut, Minus, Plus, Search, Settings2,
  ShieldCheck, Sparkles, Upload, Wallet, X, ScanLine, Library, SlidersHorizontal, Clock3, Trash2, RotateCcw,
} from 'lucide-react';
import { apiConfigured, euro, getCardsByIds, getCardSuggestions, priceFor, resolvePrint, searchCards } from './lib/api';
import { isSupabaseConfigured, supabase } from './lib/supabase';
import CardSearchInput from './lib/CardSearchInput';
import { getCardOcrStatus, subscribeCardOcrStatus, warmupCardOcr } from './lib/scan';
import { processScanImage, type ScanNameOption } from './lib/scanPipeline';
import { normalizeCardName, rankCardNames, scoreCardName } from './lib/scanMatch';
import { ScanJobQueue } from './lib/scanJobQueue';
import { createScanThumbnail } from './lib/scanThumbnail';
import { normalizeScanImage } from './lib/scanImageMemory';
import { captureSharpestVideoFrame, cardFingerprintDifference, detectCardInVideo, focusCameraTrack, refocusCameraTrack, sampleCardFingerprint, setCameraTorch } from './lib/cardVision';
import type { CardQuad } from './lib/cardVision';
import { measureCardMotion } from './lib/scanMotion';
import type { CardRecord, CollectionRow, Finish } from './types';

type Tab = 'collection' | 'scan' | 'deck' | 'tools';
type SortMode = 'recent' | 'name' | 'value' | 'quantity';

const PAGE_SIZE = 60;
const CARD_LOOKUP_BATCH_SIZE = 75;

const colorOptions = [
  { key: 'W', label: 'White', color: '#f5e9c9' },
  { key: 'U', label: 'Blue', color: '#79b9ea' },
  { key: 'B', label: 'Black', color: '#a6a0ad' },
  { key: 'R', label: 'Red', color: '#ec817b' },
  { key: 'G', label: 'Green', color: '#7ac49a' },
];

function App() {
  const [session, setSession] = useState<any>(null);
  const [authLoading, setAuthLoading] = useState(true);
  const [authMode, setAuthMode] = useState<'login' | 'signup'>('login');
  const [authEmail, setAuthEmail] = useState('');
  const [authPassword, setAuthPassword] = useState('');
  const [authMessage, setAuthMessage] = useState('');
  const [authBusy, setAuthBusy] = useState(false);
  const [tab, setTab] = useState<Tab>('collection');
  const [collectionRows, setCollectionRows] = useState<CollectionRow[]>([]);
  const [cards, setCards] = useState<CardRecord[]>([]);
  const [loadingCollection, setLoadingCollection] = useState(false);
  const [collectionLoadStatus, setCollectionLoadStatus] = useState('');
  const [collectionError, setCollectionError] = useState('');
  const [collectionPage, setCollectionPage] = useState(1);
  const [collectionStats, setCollectionStats] = useState({ unique_printings: 0, total_quantity: 0 });
  const [searchRows, setSearchRows] = useState<CollectionRow[]>([]);
  const [searchCardRecords, setSearchCardRecords] = useState<CardRecord[]>([]);
  const [searchLoading, setSearchLoading] = useState(false);
  const [query, setQuery] = useState('');
  const [colorFilter, setColorFilter] = useState('ALL');
  const [sortMode, setSortMode] = useState<SortMode>('value');
  const [showFilters, setShowFilters] = useState(false);
  const [toast, setToast] = useState('');

  const showToast = useCallback((message: string) => {
    setToast(message);
    window.setTimeout(() => setToast(''), 3200);
  }, []);

  useEffect(() => {
    if (!supabase) {
      setAuthLoading(false);
      return;
    }
    supabase.auth.getSession().then(({ data }) => {
      setSession(data.session);
      setAuthLoading(false);
    });
    const { data: listener } = supabase.auth.onAuthStateChange((_event, nextSession) => {
      setSession(nextSession);
    });
    return () => listener.subscription.unsubscribe();
  }, []);

  const loadCollection = useCallback(async () => {
    if (!supabase || !session?.user?.id) return;
    setLoadingCollection(true);
    setCollectionLoadStatus('Collectie ophalen…');
    setCollectionError('');
    setQuery('');
    setCollectionPage(1);
    try {
      const { data: statsData, error: statsError } = await supabase.rpc('collection_stats');
      if (!statsError && statsData && typeof statsData === 'object') {
        const stats = statsData as { unique_printings?: number; total_quantity?: number };
        setCollectionStats({ unique_printings: Number(stats.unique_printings || 0), total_quantity: Number(stats.total_quantity || 0) });
      }

      const rows: CollectionRow[] = [];
      for (let start = 0; ; start += PAGE_SIZE) {
        setCollectionLoadStatus(`Collectieregels ophalen: ${rows.length.toLocaleString('nl-NL')} geladen…`);
        const { data, error } = await supabase
          .from('collection')
          .select('scryfall_id, finish, quantity, created_at')
          .order('created_at', { ascending: false })
          .order('scryfall_id', { ascending: true })
          .order('finish', { ascending: true })
          .range(start, start + PAGE_SIZE - 1);
        if (error) throw error;
        const batch = (data || []) as CollectionRow[];
        rows.push(...batch);
        if (batch.length < PAGE_SIZE) break;
      }
      setCollectionRows(rows);
      setSearchRows([]);
      setSearchCardRecords([]);
      const ids = [...new Set(rows.map((row) => row.scryfall_id))];
      const allCards: CardRecord[] = [];
      for (let start = 0; start < ids.length; start += CARD_LOOKUP_BATCH_SIZE) {
        const batchIds = ids.slice(start, start + CARD_LOOKUP_BATCH_SIZE);
        setCollectionLoadStatus(`Kaartgegevens ophalen: ${Math.min(start + batchIds.length, ids.length).toLocaleString('nl-NL')} / ${ids.length.toLocaleString('nl-NL')}`);
        allCards.push(...await getCardsByIds(batchIds));
      }
      setCards(allCards);
    } catch (error) {
      setCollectionError(error instanceof Error ? error.message : 'Collectie laden is mislukt.');
    } finally {
      setCollectionLoadStatus('');
      setLoadingCollection(false);
    }
  }, [session?.user?.id]);

  useEffect(() => {
    if (session?.user?.id) void loadCollection();
    else {
      setCollectionRows([]);
      setCards([]);
      setCollectionStats({ unique_printings: 0, total_quantity: 0 });
      setCollectionPage(1);
    }
  }, [session?.user?.id, loadCollection]);

  useEffect(() => {
    const term = query.trim();
    if (!session?.user?.id || term.length < 2) {
      setSearchRows([]);
      setSearchCardRecords([]);
      setSearchLoading(false);
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(async () => {
      setSearchLoading(true);
      setCollectionError('');
      try {
        const catalog = await searchCards(term);
        const ids = catalog.data.map((card) => card.id);
        if (!ids.length) {
          if (!cancelled) { setSearchRows([]); setSearchCardRecords([]); }
          return;
        }
        const { data, error } = await supabase!.from('collection')
          .select('scryfall_id, finish, quantity, created_at')
          .in('scryfall_id', ids);
        if (error) throw error;
        if (!cancelled) {
          setSearchRows((data || []) as CollectionRow[]);
          setSearchCardRecords(catalog.data);
        }
      } catch (error) {
        if (!cancelled) setCollectionError(error instanceof Error ? error.message : 'Zoeken in je collectie is mislukt.');
      } finally {
        if (!cancelled) setSearchLoading(false);
      }
    }, 350);
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [query, session?.user?.id]);

  async function submitAuth(event: FormEvent) {
    event.preventDefault();
    if (!supabase) return;
    setAuthBusy(true);
    setAuthMessage('');
    try {
      if (authMode === 'signup') {
        const { data, error } = await supabase.auth.signUp({ email: authEmail, password: authPassword });
        if (error) throw error;
        if (!data.session) setAuthMessage('Account aangemaakt. Bevestig je e-mailadres via de mail om in te loggen.');
        else setAuthMessage('Account aangemaakt. Welkom bij ManaVault!');
      } else {
        const { error } = await supabase.auth.signInWithPassword({ email: authEmail, password: authPassword });
        if (error) throw error;
      }
    } catch (error) {
      setAuthMessage(error instanceof Error ? error.message : 'Inloggen is mislukt.');
    } finally {
      setAuthBusy(false);
    }
  }

  async function signOut() {
    await supabase?.auth.signOut();
    setTab('collection');
  }

  async function addPrintingsBatch(items: Array<{ card: CardRecord; finish: Finish }>): Promise<boolean> {
    if (!supabase || !items.length) return false;
    const aggregated = new Map<string, { scryfall_id: string; finish: Finish; quantity: number }>();
    for (const item of items) {
      const key = `${item.card.id}:${item.finish}`;
      const current = aggregated.get(key);
      if (current) current.quantity += 1;
      else aggregated.set(key, { scryfall_id: item.card.id, finish: item.finish, quantity: 1 });
    }
    // Atomic increment avoids overwriting quantities when the same printing is already in the vault.
    const { error } = await supabase.rpc('add_collection_batch', { items: [...aggregated.values()] });
    if (error) {
      showToast(`Toevoegen mislukt: ${error.message}`);
      return false;
    }
    showToast(`${items.length} kaart${items.length === 1 ? '' : 'en'} toegevoegd aan je collectie`);
    await loadCollection();
    setTab('collection');
    return true;
  }

  async function changeQuantity(row: CollectionRow, delta: number) {
    if (!supabase) return;
    const next = row.quantity + delta;
    if (next <= 0) {
      const { error } = await supabase.from('collection').delete()
        .eq('scryfall_id', row.scryfall_id).eq('finish', row.finish);
      if (error) showToast(error.message);
    } else {
      const { error } = await supabase.from('collection').update({ quantity: next })
        .eq('scryfall_id', row.scryfall_id).eq('finish', row.finish);
      if (error) showToast(error.message);
    }
    await loadCollection();
  }

  const cardsById = useMemo(() => new Map(cards.map((card) => [card.id, card])), [cards]);
  const searchCardsById = useMemo(() => new Map(searchCardRecords.map((card) => [card.id, card])), [searchCardRecords]);
  const collectionItems = useMemo(() => collectionRows
    .map((row) => ({ row, card: cardsById.get(row.scryfall_id) }))
    .filter((entry): entry is { row: CollectionRow; card: CardRecord } => Boolean(entry.card)),
  [collectionRows, cardsById]);
  const activeItems = useMemo(() => query.trim().length >= 2
    ? searchRows.map((row) => ({ row, card: searchCardsById.get(row.scryfall_id) })).filter((entry): entry is { row: CollectionRow; card: CardRecord } => Boolean(entry.card))
    : collectionItems, [query, searchRows, searchCardsById, collectionItems]);

  const visibleItems = useMemo(() => {
    const needle = query.trim().toLowerCase();
    const filtered = activeItems.filter(({ card }) => {
      const matchesQuery = needle.length >= 2 || !needle || [card.name, card.set_name, card.set_code, card.collector_number, card.type_line]
        .some((value) => value?.toLowerCase().includes(needle));
      const matchesColor = colorFilter === 'ALL' || (colorFilter === 'C' ? card.color_identity.length === 0 : card.color_identity.includes(colorFilter));
      return matchesQuery && matchesColor;
    });
    return filtered.sort((a, b) => {
      if (sortMode === 'name') return a.card.name.localeCompare(b.card.name);
      if (sortMode === 'quantity') return b.row.quantity - a.row.quantity;
      if (sortMode === 'value') return (priceFor(b.card, b.row.finish) || 0) * b.row.quantity - (priceFor(a.card, a.row.finish) || 0) * a.row.quantity;
      return (b.row.created_at || '').localeCompare(a.row.created_at || '');
    });
  }, [activeItems, query, colorFilter, sortMode]);

  useEffect(() => {
    setCollectionPage(1);
  }, [query, colorFilter, sortMode]);

  const collectionPageCount = Math.max(1, Math.ceil(visibleItems.length / PAGE_SIZE));
  const activeCollectionPage = Math.min(collectionPage, collectionPageCount);
  const firstVisibleIndex = (activeCollectionPage - 1) * PAGE_SIZE;
  const pageItems = visibleItems.slice(firstVisibleIndex, firstVisibleIndex + PAGE_SIZE);
  const firstNumberedPage = Math.max(1, Math.min(activeCollectionPage - 2, collectionPageCount - 4));
  const pageNumbers = Array.from({ length: Math.min(5, collectionPageCount) }, (_, index) => firstNumberedPage + index);

  const totalQuantity = collectionStats.total_quantity;
  const totalValue = collectionItems.reduce((sum, { row, card }) => sum + (priceFor(card, row.finish) || 0) * row.quantity, 0);

  if (authLoading) return <LoadingScreen />;

  if (!isSupabaseConfigured) {
    return <SetupScreen />;
  }

  if (!session) {
    return <AuthScreen
      mode={authMode}
      setMode={setAuthMode}
      email={authEmail}
      setEmail={setAuthEmail}
      password={authPassword}
      setPassword={setAuthPassword}
      message={authMessage}
      busy={authBusy}
      onSubmit={submitAuth}
    />;
  }

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="brand-lockup">
          <div className="brand-mark"><Layers3 size={22} /></div>
          <div><div className="brand-name">MANA<span>VAULT</span></div><div className="brand-caption">YOUR COLLECTION, CATALOGUED</div></div>
        </div>
        <div className="topbar-right">
          <div className="status-pill"><span className="status-dot" /> CLOUD SYNC</div>
          <button className="icon-button account-button" onClick={signOut} title="Uitloggen"><LogOut size={17} /></button>
          <span className="user-email">{session.user.email}</span>
        </div>
      </header>

      <main className="main-wrap">
        <section className="welcome-row">
          <div>
            <div className="eyebrow">PERSONAL CARD DATABASE</div>
            <h1>{tab === 'collection' ? 'My collection' : tab === 'scan' ? 'Card scanner' : tab === 'deck' ? 'Deck checker' : 'Your tools'}</h1>
            <p className="subhead">Alles wat je bezit. Eén overzicht.</p>
          </div>
          <div className="quick-stats">
            <div><span className="stat-label">CARDS</span><strong>{totalQuantity.toLocaleString('nl-NL')}</strong></div>
            <div className="stat-divider" />
            <div><span className="stat-label">COLLECTION VALUE</span><strong>{euro(totalValue)}</strong></div>
          </div>
        </section>

        <nav className="desktop-tabs" aria-label="Hoofdnavigatie">
          <TabButton active={tab === 'collection'} onClick={() => setTab('collection')} icon={<Library size={17} />} label="Collection" />
          <TabButton active={tab === 'scan'} onClick={() => setTab('scan')} icon={<ScanLine size={17} />} label="Scan" />
          <TabButton active={tab === 'deck'} onClick={() => setTab('deck')} icon={<ClipboardList size={17} />} label="Deck checker" />
          <TabButton active={tab === 'tools'} onClick={() => setTab('tools')} icon={<Sparkles size={17} />} label="More tools" />
        </nav>

        {tab === 'collection' && <section className="content-section">
          <div className="collection-toolbar">
            <div className="search-box"><CardSearchInput value={query} onChange={setQuery} placeholder="Zoek kaarten, typfouten, delen van namen…" /><kbd>⌘ K</kbd></div>
            <button className={`secondary-button ${showFilters ? 'selected' : ''}`} onClick={() => setShowFilters((value) => !value)}><SlidersHorizontal size={16} /> Filters <ChevronDown size={14} /></button>
            <label className="sort-select"><ArrowDownUp size={15} /><select value={sortMode} onChange={(event) => setSortMode(event.target.value as SortMode)}><option value="recent">Recently added</option><option value="name">Name A–Z</option><option value="value">Highest value</option><option value="quantity">Quantity</option></select></label>
          </div>
          {showFilters && <div className="filter-panel">
            <span className="filter-title">COLOR IDENTITY</span>
            <div className="color-filters">
              <button className={colorFilter === 'ALL' ? 'color-filter active' : 'color-filter'} onClick={() => setColorFilter('ALL')}>All</button>
              {colorOptions.map((option) => <button key={option.key} title={option.label} className={colorFilter === option.key ? 'color-filter active' : 'color-filter'} onClick={() => setColorFilter(option.key)}><span style={{ background: option.color }} />{option.key}</button>)}
              <button className={colorFilter === 'C' ? 'color-filter active' : 'color-filter'} onClick={() => setColorFilter('C')}>Colorless</button>
            </div>
          </div>}
          {collectionError && <div className="notice error-notice">{collectionError}</div>}
          {!apiConfigured() && <div className="notice">De kaartserver is nog niet gekoppeld. Bekijk de installatie in README.md.</div>}
          <div className="section-heading"><div><span className="eyebrow">YOUR INVENTORY</span><h2>{searchLoading ? 'Searching…' : visibleItems.length.toLocaleString('nl-NL')} <span>{query.trim().length >= 2 ? 'matches in your collection' : 'printings in your collection'}</span></h2></div><button className="text-action" onClick={() => setTab('scan')}><Plus size={16} /> Add cards</button></div>
          {loadingCollection ? <div className="loading-grid">{collectionLoadStatus || 'Collectie laden…'}</div> : searchLoading ? <div className="loading-grid">Zoeken in je volledige collectie…</div> : pageItems.length ? <div className="card-grid">
            {pageItems.map(({ row, card }) => <CollectionCard key={`${row.scryfall_id}-${row.finish}`} card={card} row={row} onDelta={changeQuantity} />)}
          </div> : query.trim().length >= 2 ? <div className="empty-state"><div className="empty-icon"><Search size={25} /></div><h3>No matching cards</h3><p>Deze kaart staat niet in je collectie of de zoekterm levert geen match op.</p></div> : collectionStats.unique_printings === 0 ? <EmptyState onScan={() => setTab('scan')} /> : <div className="empty-state"><h3>No cards match these filters</h3><p>Pas je zoekterm of kleurfilter aan.</p></div>}
          {!loadingCollection && !searchLoading && visibleItems.length > PAGE_SIZE && <div className="pagination-wrap">
            <span>Toont {firstVisibleIndex + 1}–{Math.min(firstVisibleIndex + PAGE_SIZE, visibleItems.length)} van {visibleItems.length.toLocaleString('nl-NL')} kaarten · pagina {activeCollectionPage} / {collectionPageCount}</span>
            <div className="pagination-controls" aria-label="Collectiepagina's">
              <button className="secondary-button" type="button" title="Eerste pagina" aria-label="Eerste pagina" onClick={() => setCollectionPage(1)} disabled={activeCollectionPage === 1}>«</button>
              <button className="secondary-button" type="button" title="Vorige pagina" aria-label="Vorige pagina" onClick={() => setCollectionPage(activeCollectionPage - 1)} disabled={activeCollectionPage === 1}>‹</button>
              {pageNumbers[0] > 1 && <span className="pagination-ellipsis">…</span>}
              {pageNumbers.map((pageNumber) => <button key={pageNumber} className="secondary-button" type="button" aria-current={pageNumber === activeCollectionPage ? 'page' : undefined} onClick={() => setCollectionPage(pageNumber)}>{pageNumber}</button>)}
              {pageNumbers[pageNumbers.length - 1] < collectionPageCount && <span className="pagination-ellipsis">…</span>}
              <button className="secondary-button" type="button" title="Volgende pagina" aria-label="Volgende pagina" onClick={() => setCollectionPage(activeCollectionPage + 1)} disabled={activeCollectionPage === collectionPageCount}>›</button>
              <button className="secondary-button" type="button" title="Laatste pagina" aria-label="Laatste pagina" onClick={() => setCollectionPage(collectionPageCount)} disabled={activeCollectionPage === collectionPageCount}>»</button>
            </div>
          </div>}
          <div className="catalog-footnote">Prijzen zijn Scryfall-marktindicaties; de beschikbaarheid en actualiteit hangen af van de onderliggende marketplace-data.</div>
        </section>}

        {tab === 'scan' && <ScannerView onAddBatch={addPrintingsBatch} />}
        {tab === 'deck' && <DeckChecker items={collectionItems} />}
        {tab === 'tools' && <ToolsView items={collectionItems} totalQuantity={totalQuantity} totalValue={totalValue} />}
      </main>

      <nav className="mobile-dock" aria-label="Navigatie">
        <TabButton active={tab === 'collection'} onClick={() => setTab('collection')} icon={<Library size={19} />} label="Collection" compact />
        <TabButton active={tab === 'scan'} onClick={() => setTab('scan')} icon={<ScanLine size={20} />} label="Scan" compact />
        <TabButton active={tab === 'deck'} onClick={() => setTab('deck')} icon={<ClipboardList size={19} />} label="Decks" compact />
        <TabButton active={tab === 'tools'} onClick={() => setTab('tools')} icon={<Sparkles size={19} />} label="Tools" compact />
      </nav>
      {toast && <div className="toast"><Check size={16} /> {toast}</div>}
    </div>
  );
}

function LoadingScreen() {
  return <div className="center-screen"><div className="brand-mark large"><Layers3 size={27} /></div><div className="brand-name">MANA<span>VAULT</span></div><p>Je collectie wordt klaargezet…</p></div>;
}

function SetupScreen() {
  return <div className="center-screen setup-screen"><div className="brand-mark large"><Layers3 size={27} /></div><div className="brand-name">MANA<span>VAULT</span></div><h1>Bijna klaar met instellen</h1><p>Vul eerst je Supabase-gegevens in als <code>.env</code>-bestand. Zie <code>README.md</code> voor de stappen.</p><div className="setup-list"><span><Check size={15} /> Frontend geladen</span><span><CircleHelp size={15} /> Supabase nog niet geconfigureerd</span></div></div>;
}

function AuthScreen(props: {
  mode: 'login' | 'signup'; setMode: (mode: 'login' | 'signup') => void;
  email: string; setEmail: (value: string) => void; password: string; setPassword: (value: string) => void;
  message: string; busy: boolean; onSubmit: (event: FormEvent) => void;
}) {
  return <div className="auth-page">
    <div className="auth-art"><div className="auth-orbit orbit-one" /><div className="auth-orbit orbit-two" /><div className="auth-glow" /><div className="auth-card-stack"><div className="fake-card fake-card-back"><span>MTG</span><div className="fake-sigil">✦</div></div><div className="fake-card fake-card-front"><div className="fake-card-title">Mana Vault</div><div className="fake-card-art"><div className="fake-sigil">✦</div></div><div className="fake-card-lines"><i /><i /><i /></div></div></div><div className="auth-art-copy"><span className="eyebrow">ONE PLACE FOR EVERY PRINTING</span><h2>Your collection.<br />Under control.</h2><p>Scan cards, track printings and know what your collection is worth.</p></div></div>
    <div className="auth-panel"><div className="brand-lockup"><div className="brand-mark"><Layers3 size={22} /></div><div><div className="brand-name">MANA<span>VAULT</span></div><div className="brand-caption">PERSONAL MTG DATABASE</div></div></div>
      <div className="auth-form-wrap"><span className="eyebrow">WELCOME {props.mode === 'login' ? 'BACK' : 'TO THE VAULT'}</span><h1>{props.mode === 'login' ? 'Log in to your vault' : 'Create your account'}</h1><p className="subhead">Je collectie wordt veilig opgeslagen en gesynchroniseerd op al je apparaten.</p>
        <form onSubmit={props.onSubmit} className="auth-form"><label>Email address<input type="email" autoComplete="email" value={props.email} onChange={(event) => props.setEmail(event.target.value)} placeholder="you@example.com" required /></label><label>Password<input type="password" autoComplete={props.mode === 'login' ? 'current-password' : 'new-password'} minLength={8} value={props.password} onChange={(event) => props.setPassword(event.target.value)} placeholder="Minimaal 8 tekens" required /></label><button className="primary-button full-button" disabled={props.busy}>{props.busy ? 'Even geduld…' : props.mode === 'login' ? 'Log in' : 'Create account'} <ArrowRight size={17} /></button></form>
        {props.message && <div className="notice auth-notice">{props.message}</div>}
        <p className="auth-switch">{props.mode === 'login' ? 'Nog geen account?' : 'Heb je al een account?'} <button onClick={() => props.setMode(props.mode === 'login' ? 'signup' : 'login')}>{props.mode === 'login' ? 'Maak er een aan' : 'Log in'}</button></p>
        <div className="auth-security"><ShieldCheck size={15} /> Je persoonlijke collectie is afgeschermd met Supabase Row Level Security.</div>
      </div>
    </div>
  </div>;
}

function TabButton({ active, onClick, icon, label, compact = false }: { active: boolean; onClick: () => void; icon: ReactNode; label: string; compact?: boolean }) {
  return <button className={`${compact ? 'dock-item' : 'tab-item'} ${active ? 'active' : ''}`} onClick={onClick}>{icon}<span>{label}</span></button>;
}

function CollectionCard({ card, row, onDelta }: { card: CardRecord; row: CollectionRow; onDelta: (row: CollectionRow, delta: number) => void }) {
  const value = priceFor(card, row.finish);
  const image = card.image_small || card.image_normal;
  return <article className="collection-card">
    <div className="collection-art">{image ? <img src={image} alt={card.name} loading="lazy" /> : <div className="image-placeholder"><Layers3 size={26} /></div>}<span className="finish-tag">{row.finish}</span></div>
    <div className="collection-card-info"><div className="card-title-line"><h3 title={card.name}>{card.name}</h3><span>{row.quantity}×</span></div><p>{card.set_name} <b>·</b> #{card.collector_number}</p><div className="collection-card-bottom"><strong>{euro(value)}</strong><div className="quantity-control"><button onClick={() => onDelta(row, -1)} aria-label="Aantal verlagen"><Minus size={13} /></button><span>{row.quantity}</span><button onClick={() => onDelta(row, 1)} aria-label="Aantal verhogen"><Plus size={13} /></button></div></div></div>
  </article>;
}

function EmptyState({ onScan }: { onScan: () => void }) {
  return <div className="empty-state"><div className="empty-icon"><Layers3 size={29} /></div><h3>Your vault is empty</h3><p>Scan je eerste Magic-kaart of zoek een specifieke printing om je collectie op te bouwen.</p><button className="primary-button" onClick={onScan}><ScanLine size={17} /> Start scanning</button></div>;
}

type InboxStatus = 'queued' | 'processing' | 'review' | 'ready' | 'error';
type InboxStep = 1 | 2;
interface ScanInboxJob {
  id: string;
  createdAt: number;
  status: InboxStatus;
  progress: number;
  stage: string;
  previewUrl: string;
  recognizedName: string;
  selectedName: string;
  collectorNumber: string;
  setCode: string;
  lang: string;
  nameText: string;
  numberText: string;
  options: ScanNameOption[];
  printings: CardRecord[];
  selectedPrinting: CardRecord | null;
  finish: Finish;
  activeStep: InboxStep;
  sharpness: number;
  nameConfidence: number;
  elapsedMs: number;
  message: string;
}

const MAX_INBOX_JOBS = 18;

function withScanTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = window.setTimeout(() => reject(new Error(message)), timeoutMs);
    promise.then(
      (value) => { window.clearTimeout(timer); resolve(value); },
      (error) => { window.clearTimeout(timer); reject(error); },
    );
  });
}

function ScannerView({ onAddBatch }: { onAddBatch: (items: Array<{ card: CardRecord; finish: Finish }>) => Promise<boolean> }) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const overlayRef = useRef<HTMLCanvasElement>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const stableSinceRef = useRef<number | null>(null);
  const lastQuadRef = useRef<CardQuad | null>(null);
  const lastFingerprintRef = useRef<Uint8Array | null>(null);
  const visionFailedRef = useRef(false);
  const autoCaptureArmedRef = useRef(true);
  const captureBusyRef = useRef(false);
  const cardAbsentSinceRef = useRef<number | null>(null);
  const queueRef = useRef<ScanJobQueue | null>(null);
  const jobsRef = useRef<ScanInboxJob[]>([]);
  const cancelQueuedRef = useRef<Map<string, () => void>>(new Map());
  const photoBlobsRef = useRef<Map<string, Blob>>(new Map());
  const captureToastTimerRef = useRef<number | null>(null);
  const touchStartRef = useRef<{ id: string; x: number; y: number } | null>(null);
  const mountedRef = useRef(true);
  const [cameraError, setCameraError] = useState('');
  const [cameraOn, setCameraOn] = useState(false);
  const [focusStatus, setFocusStatus] = useState('Autofocus wordt ingesteld…');
  const [torchAvailable, setTorchAvailable] = useState(false);
  const [torchOn, setTorchOn] = useState(false);
  const [cardDetection, setCardDetection] = useState<CardQuad | null>(null);
  const [stableFor, setStableFor] = useState(0);
  const [visionStatus, setVisionStatus] = useState('Camera klaar — plaats een kaart in het kader.');
  const [scanJobs, setScanJobs] = useState<ScanInboxJob[]>([]);
  const [savingQueue, setSavingQueue] = useState(false);
  const [manualMessage, setManualMessage] = useState('');
  const [captureToast, setCaptureToast] = useState('');
  const [ocrStatus, setOcrStatus] = useState(getCardOcrStatus());

  // Keep the ref in sync immediately. React may defer functional state updaters
  // until a later render; the queue starts in the same event, so reading the
  // ref immediately after setState used to make every task exit at 0%.
  function updateJobs(updater: (current: ScanInboxJob[]) => ScanInboxJob[]) {
    const next = updater(jobsRef.current);
    jobsRef.current = next;
    setScanJobs(next);
  }
  function updateJob(id: string, patch: Partial<ScanInboxJob> | ((job: ScanInboxJob) => ScanInboxJob)) {
    updateJobs((current) => current.map((job) => {
      if (job.id !== id) return job;
      return typeof patch === 'function' ? patch(job) : { ...job, ...patch };
    }));
  }
  function getJob(id: string) { return jobsRef.current.find((job) => job.id === id); }

  useEffect(() => {
    const unsubscribeOcr = subscribeCardOcrStatus(setOcrStatus);
    mountedRef.current = true;
    queueRef.current = new ScanJobQueue(5);
    return () => {
      unsubscribeOcr();
      mountedRef.current = false;
      queueRef.current?.dispose();
      streamRef.current?.getTracks().forEach((track) => track.stop());
      if (captureToastTimerRef.current !== null) window.clearTimeout(captureToastTimerRef.current);
      jobsRef.current.forEach((job) => URL.revokeObjectURL(job.previewUrl));
      photoBlobsRef.current.clear();
    };
  }, []);

  const stopCamera = useCallback(() => {
    streamRef.current?.getTracks().forEach((track) => track.stop());
    streamRef.current = null;
    setCameraOn(false);
    setCardDetection(null);
    setTorchOn(false);
    setStableFor(0);
    stableSinceRef.current = null;
    lastQuadRef.current = null;
    lastFingerprintRef.current = null;
    autoCaptureArmedRef.current = true;
    captureBusyRef.current = false;
    cardAbsentSinceRef.current = null;
  }, []);

  useEffect(() => {
    if (cameraOn && videoRef.current && streamRef.current) {
      videoRef.current.srcObject = streamRef.current;
      void videoRef.current.play().catch(() => undefined);
    }
  }, [cameraOn]);

  async function startCamera() {
    setCameraError('');
    setVisionStatus('Camera starten…');
    visionFailedRef.current = false;
    try {
      let stream: MediaStream;
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 24, max: 30 } },
          audio: false,
        });
      } catch {
        stream = await navigator.mediaDevices.getUserMedia({
          video: { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 24, max: 30 } },
          audio: false,
        });
      }
      streamRef.current = stream;
      const track = stream.getVideoTracks()[0];
      setFocusStatus('Camera-autofocus actief');
      setTorchAvailable(false);
      setCameraOn(true);
      setVisionStatus('Camera gereed — leg een kaart volledig in het kader.');
      if (track) {
        void focusCameraTrack(track).then((focus) => {
          if (streamRef.current !== stream) return;
          setFocusStatus(focus.autofocus ? 'Continue autofocus actief' : 'Autofocus via camera');
          setTorchAvailable(focus.torch);
        });
      }
      window.setTimeout(() => { void warmupCardOcr().catch((error) => { console.info('PaddleOCR kon nog niet worden gestart.', error); if (mountedRef.current) setVisionStatus('Camera gereed; lokale OCR-modellen moeten nog worden gecontroleerd.'); }); }, 500);
    } catch (caught) {
      setCameraError(caught instanceof Error && caught.name === 'NotAllowedError'
        ? 'Cameratoegang geweigerd. Geef deze website cameratoestemming in je browserinstellingen.'
        : 'Camera niet beschikbaar. Geef toestemming of gebruik de uploadknop.');
      setVisionStatus('Camera niet beschikbaar.');
    }
  }

  function showCaptureToast(message: string) {
    setCaptureToast(message);
    if (captureToastTimerRef.current !== null) window.clearTimeout(captureToastTimerRef.current);
    captureToastTimerRef.current = window.setTimeout(() => {
      setCaptureToast('');
      captureToastTimerRef.current = null;
    }, 2300);
  }

  function scheduleScanJob(id: string, sourceBlob: Blob) {
    const queue = queueRef.current;
    if (!queue) {
      updateJob(id, { status: 'error', stage: 'Scanwachtrij niet beschikbaar', progress: 0, message: 'De scanverwerker is niet gestart. Herlaad de scanner en probeer opnieuw.' });
      return;
    }

    updateJob(id, { status: 'queued', progress: 0, stage: 'Wacht op één van de vijf scanplaatsen', message: '' });
    const cancel = queue.enqueue(async () => {
      if (!mountedRef.current || !getJob(id)) return;
      const startedAt = performance.now();
      updateJob(id, { status: 'processing', stage: 'Scan gestart — foto voorbereiden', progress: 0.02, message: '', elapsedMs: 0 });
      let workingBlob = sourceBlob;
      try {
        try {
          workingBlob = await withScanTimeout(
            normalizeScanImage(sourceBlob),
            20000,
            'Foto voorbereiden duurde te lang. Probeer de foto opnieuw.',
          );
        } catch (error) {
          if (error instanceof Error && error.message.includes('duurde te lang')) throw error;
          console.info('Originele scanfoto wordt gebruikt; optimaliseren is overgeslagen.', error);
        }
        if (!mountedRef.current || !getJob(id)) return;

        updateJob(id, { stage: 'Foto klaar — kleine controleminiatuur maken', progress: 0.08 });
        const thumbnail = await withScanTimeout(
          createScanThumbnail(workingBlob).catch(() => workingBlob),
          12000,
          'De voorbeeldfoto maken duurde te lang. Je kunt deze scan opnieuw proberen.',
        );
        const thumbnailUrl = URL.createObjectURL(thumbnail);
        const currentPreviewUrl = getJob(id)?.previewUrl;
        if (!mountedRef.current || !getJob(id)) {
          URL.revokeObjectURL(thumbnailUrl);
          return;
        }
        if (currentPreviewUrl) URL.revokeObjectURL(currentPreviewUrl);
        updateJob(id, { previewUrl: thumbnailUrl, stage: 'Foto klaar — lokale OCR-worker wordt gebruikt', progress: 0.12 });

        const result = await withScanTimeout(
          processScanImage(workingBlob, (progress, stage) => {
            const current = getJob(id);
            if (!mountedRef.current || !current || current.status !== 'processing') return;
            const safeProgress = Math.max(0.12, Math.min(0.98, progress));
            updateJob(id, (job) => ({
              ...job,
              progress: Math.max(job.progress, safeProgress),
              stage,
              elapsedMs: performance.now() - startedAt,
            }));
          }),
          150000,
          'Deze scan reageerde niet binnen 150 seconden. Controleer de OCR-modelstatus en probeer opnieuw.',
        );
        if (!mountedRef.current || !getJob(id)) return;
        photoBlobsRef.current.delete(id);
        updateJob(id, {
          status: 'review', progress: 1, stage: 'Analyse afgerond — controleer de match',
          recognizedName: result.recognizedName, selectedName: result.options[0]?.name || result.recognizedName,
          collectorNumber: result.collectorNumber, nameText: result.nameText, numberText: result.numberText,
          options: result.options, printings: result.printings, sharpness: result.sharpness,
          nameConfidence: result.nameConfidence, elapsedMs: result.elapsedMs || performance.now() - startedAt,
          message: result.notices.join(' '), activeStep: 1,
        });
      } catch (caught) {
        if (mountedRef.current && getJob(id)) updateJob(id, {
          status: 'error', stage: 'Scan gestopt — opnieuw proberen of verwijderen', progress: 0,
          elapsedMs: performance.now() - startedAt,
          message: caught instanceof Error ? caught.message : 'Onbekende fout bij de achtergrondscan.',
        });
      } finally {
        cancelQueuedRef.current.delete(id);
      }
    });
    cancelQueuedRef.current.set(id, cancel);
  }

  function enqueueSnapshot(sourceBlob: Blob, source: 'camera' | 'upload' = 'camera') {
    if (jobsRef.current.length >= MAX_INBOX_JOBS) {
      setManualMessage(`Je scan-inbox zit vol (${MAX_INBOX_JOBS} kaarten). Gooi eerst kaarten weg of voeg gecontroleerde kaarten toe aan je collectie.`);
      return;
    }
    if (sourceBlob.size > 30 * 1024 * 1024) {
      setManualMessage('Deze foto is groter dan 30 MB. Verklein de foto of maak een nieuwe opname.');
      return;
    }

    const id = `scan-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const previewUrl = URL.createObjectURL(sourceBlob);
    const job: ScanInboxJob = {
      id, createdAt: Date.now(), status: 'queued', progress: 0,
      stage: 'Wacht op één van de vijf scanplaatsen',
      previewUrl, recognizedName: '', selectedName: '', collectorNumber: '', setCode: '', lang: 'en', nameText: '', numberText: '',
      options: [], printings: [], selectedPrinting: null, finish: 'nonfoil', activeStep: 1,
      sharpness: 0, nameConfidence: 0, elapsedMs: 0, message: '',
    };
    updateJobs((current) => [...current, job]);
    photoBlobsRef.current.set(id, sourceBlob);
    showCaptureToast(source === 'camera' ? 'Foto gemaakt — leg de volgende kaart voor.' : 'Foto toegevoegd — je kunt de volgende kaart voorleggen.');
    scheduleScanJob(id, sourceBlob);
  }

  function retryJob(id: string) {
    const job = getJob(id);
    const originalPhoto = photoBlobsRef.current.get(id);
    if (!job || job.status !== 'error') return;
    if (!originalPhoto) {
      updateJob(id, { message: 'De oorspronkelijke foto is niet meer beschikbaar. Maak een nieuwe foto of upload deze opnieuw.' });
      return;
    }
    updateJob(id, {
      status: 'queued', progress: 0, stage: 'Opnieuw ingepland — wacht op scanplaats',
      recognizedName: '', selectedName: '', collectorNumber: '', nameText: '', numberText: '',
      options: [], printings: [], selectedPrinting: null, message: '', elapsedMs: 0,
    });
    scheduleScanJob(id, originalPhoto);
  }

  async function captureFrame() {
    const video = videoRef.current;
    if (!video || !video.videoWidth || captureBusyRef.current) return;
    captureBusyRef.current = true;
    autoCaptureArmedRef.current = false;
    stableSinceRef.current = null;
    lastQuadRef.current = null;
    try {
      // Re-trigger camera focus for every new card when the browser exposes a
      // single-shot focus mode, then return to continuous autofocus.
      const track = streamRef.current?.getVideoTracks()[0];
      if (track) {
        const focusMode = await refocusCameraTrack(track);
        if (focusMode === 'single-shot') setFocusStatus('Autofocus opnieuw ingesteld voor deze kaart');
        else if (focusMode === 'continuous') setFocusStatus('Continue autofocus actief');
        else setFocusStatus('Autofocus van de camera actief');
      }
      // A quick 4-frame sharpness burst is copied to a Blob; OCR never blocks capture.
      const snapshot = await captureSharpestVideoFrame(video, 4);
      enqueueSnapshot(snapshot, 'camera');
      setVisionStatus('Foto gemaakt — leg de volgende kaart voor.');
    } catch (caught) {
      setManualMessage(caught instanceof Error ? caught.message : 'Foto maken is mislukt.');
    } finally {
      captureBusyRef.current = false;
    }
  }

  async function focusNow() {
    const track = streamRef.current?.getVideoTracks()[0];
    if (!track) return;
    setFocusStatus('Camera stelt opnieuw scherp…');
    try {
      const capabilities = ((track as any).getCapabilities?.() || {}) as Record<string, any>;
      if (Array.isArray(capabilities.focusMode) && capabilities.focusMode.includes('single-shot')) {
        const apply = track.applyConstraints({ ...track.getConstraints(), advanced: [{ focusMode: 'single-shot' } as MediaTrackConstraintSet] });
        await Promise.race([apply, new Promise<void>((resolve) => window.setTimeout(resolve, 900))]);
        window.setTimeout(() => {
          if (streamRef.current?.getVideoTracks()[0] !== track) return;
          if (Array.isArray(capabilities.focusMode) && capabilities.focusMode.includes('continuous')) {
            void track.applyConstraints({ ...track.getConstraints(), advanced: [{ focusMode: 'continuous' } as MediaTrackConstraintSet] }).catch(() => undefined);
          }
        }, 650);
        setFocusStatus('Scherpstelcommando verstuurd');
      } else {
        await Promise.race([focusCameraTrack(track), new Promise<void>((resolve) => window.setTimeout(resolve, 1000))]);
        setFocusStatus('Autofocus via camera');
      }
    } catch { setFocusStatus('Gebruik de autofocus van je camera'); }
  }

  async function toggleTorch() {
    const track = streamRef.current?.getVideoTracks()[0];
    if (!track) return;
    const next = !torchOn;
    const applied = await setCameraTorch(track, next);
    if (applied) setTorchOn(next);
    else setCameraError('De lamp/torch kan niet door deze camera worden ingesteld.');
  }

  useEffect(() => {
    if (!cameraOn) return;
    let timer = 0;
    let detecting = false;
    let alive = true;
    const tick = () => {
      if (!alive) return;
      const video = videoRef.current;
      if (video?.videoWidth && !detecting && !visionFailedRef.current) {
        detecting = true;
        void detectCardInVideo(video).then((quad) => {
          if (!alive) return;
          const now = performance.now();
          setCardDetection(quad);
          if (quad) {
            cardAbsentSinceRef.current = null;
            const fingerprint = sampleCardFingerprint(video, quad);
            const previousFingerprint = lastFingerprintRef.current;
            const changedCard = Boolean(!autoCaptureArmedRef.current && fingerprint && previousFingerprint
              && cardFingerprintDifference(previousFingerprint, fingerprint) > .21);
            if (changedCard) {
              // A new card can replace the prior one without an empty camera frame.
              autoCaptureArmedRef.current = true;
              stableSinceRef.current = now;
              lastQuadRef.current = quad;
              setStableFor(0);
              setVisionStatus('Nieuwe kaart herkend — beeld wordt opnieuw stabiel gecontroleerd.');
            }
            if (fingerprint) lastFingerprintRef.current = fingerprint;
            const previous = lastQuadRef.current;
            const motion = previous
              ? measureCardMotion(previous, quad, video.videoWidth, video.videoHeight)
              : { score: 1, stable: false };
            if (previous && motion.stable) {
              if (stableSinceRef.current === null) stableSinceRef.current = now;
              setStableFor(Math.max(0, now - stableSinceRef.current));
            } else {
              stableSinceRef.current = now;
              setStableFor(0);
            }
            lastQuadRef.current = quad;
            const stableDuration = stableSinceRef.current ? now - stableSinceRef.current : 0;
            setVisionStatus(stableDuration > 620
              ? 'Kaart stabiel — scherpe foto wordt vastgelegd; OCR draait apart'
              : 'Kaart gevonden — wacht op stabiel beeld');
            if (stableDuration > 620 && autoCaptureArmedRef.current && !captureBusyRef.current) {
              autoCaptureArmedRef.current = false;
              stableSinceRef.current = null;
              lastQuadRef.current = null;
              void captureFrame();
            }
          } else {
            stableSinceRef.current = null;
            lastQuadRef.current = null;
            lastFingerprintRef.current = null;
            setStableFor(0);
            if (cardAbsentSinceRef.current === null) cardAbsentSinceRef.current = now;
            if (now - cardAbsentSinceRef.current > 700) autoCaptureArmedRef.current = true;
            setVisionStatus('Haal de vorige kaart weg en plaats de volgende kaart in het kader.');
          }
        }).catch(() => {
          visionFailedRef.current = true;
          if (alive) setVisionStatus('Kaartdetectie tijdelijk niet beschikbaar — gebruik de fotoknop.');
        }).finally(() => {
          detecting = false;
          if (alive) timer = window.setTimeout(tick, 230);
        });
        return;
      }
      timer = window.setTimeout(tick, 230);
    };
    timer = window.setTimeout(tick, 110);
    return () => { alive = false; window.clearTimeout(timer); };
  }, [cameraOn]);

  useEffect(() => {
    const canvas = overlayRef.current;
    const video = videoRef.current;
    if (!canvas || !video || !cameraOn) return;
    const width = canvas.clientWidth;
    const height = canvas.clientHeight;
    const ratio = window.devicePixelRatio || 1;
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
    const context = canvas.getContext('2d');
    if (!context) return;
    context.scale(ratio, ratio);
    context.clearRect(0, 0, width, height);
    if (!cardDetection || !video.videoWidth) return;
    const scale = Math.max(width / video.videoWidth, height / video.videoHeight);
    const offsetX = (width - video.videoWidth * scale) / 2;
    const offsetY = (height - video.videoHeight * scale) / 2;
    const points = cardDetection.points.map((point) => ({ x: point.x * scale + offsetX, y: point.y * scale + offsetY }));
    context.beginPath();
    points.forEach((point, index) => index === 0 ? context.moveTo(point.x, point.y) : context.lineTo(point.x, point.y));
    context.closePath();
    context.lineWidth = 3;
    context.strokeStyle = stableFor > 600 ? '#79e6ad' : '#f0ce76';
    context.shadowColor = context.strokeStyle;
    context.shadowBlur = 12;
    context.stroke();
    context.shadowBlur = 0;
    for (const point of points) {
      context.beginPath(); context.arc(point.x, point.y, 4, 0, Math.PI * 2);
      context.fillStyle = context.strokeStyle; context.fill();
    }
  }, [cameraOn, cardDetection, stableFor]);

  async function searchNameForJob(id: string) {
    const job = getJob(id);
    if (!job) return;
    const query = job.selectedName.trim() || job.recognizedName.trim();
    if (query.length < 2) { updateJob(id, { message: 'Typ eerst minimaal twee letters van de kaartnaam.' }); return; }
    updateJob(id, { status: 'processing', stage: 'Naamcorrectie en Scryfall-suggesties zoeken', progress: .72, message: '' });
    try {
      const suggestions = await getCardSuggestions(query).catch(() => []);
      const names = rankCardNames(query, [query, ...suggestions]).slice(0, 6);
      const rows = await Promise.all(names.map(async (name) => {
        const result = await searchCards(`!"${name.replaceAll('"', '')}"`).catch(() => ({ data: [] as CardRecord[] }));
        const printings = result.data.filter((card) => normalizeCardName(card.name) === normalizeCardName(name));
        return { name, preview: printings[0] || null, printings, score: scoreCardName(query, name) };
      }));
      const options = rows.filter((entry) => entry.preview).sort((a, b) => b.score - a.score);
      updateJob(id, {
        status: 'review', stage: options.length ? 'Kaartnaam-opties gevonden' : 'Geen kaartnaam gevonden — pas de tekst aan', progress: 1,
        options, selectedName: options[0]?.name || query, printings: options[0]?.printings || [],
        activeStep: options.length ? 2 : 1, message: options.length ? '' : `Geen directe match voor “${query}”. Probeer de naam aan te passen.`,
      });
    } catch (caught) {
      updateJob(id, { status: 'error', stage: 'Naam zoeken mislukt', message: caught instanceof Error ? caught.message : 'Scryfall-zoekopdracht mislukt.' });
    }
  }

  async function searchPrintingsForJob(id: string) {
    const job = getJob(id);
    if (!job) return;
    const name = job.selectedName.trim() || job.recognizedName.trim();
    if (!name) { updateJob(id, { activeStep: 1, message: 'Selecteer of typ eerst een volledige kaartnaam.' }); return; }
    updateJob(id, { status: 'processing', stage: 'Exacte uitgave op naam, set en collector number zoeken', progress: .8, message: '' });
    try {
      let rows: CardRecord[] = [];
      const requestedSet = job.setCode.trim().toLowerCase();
      const requestedLang = job.lang.trim().toLowerCase();
      if (job.collectorNumber.trim()) {
        const collector = job.collectorNumber.trim().split('/')[0].trim();
        const result = await resolvePrint({ name, collector_number: collector, set_code: requestedSet, lang: requestedLang });
        rows = result.data.filter((card) =>
          normalizeCardName(card.name) === normalizeCardName(name)
          && card.collector_number.toLowerCase() === collector.toLowerCase()
          && (!requestedSet || card.set_code.toLowerCase() === requestedSet)
          && (!requestedLang || card.lang.toLowerCase() === requestedLang)
        );
      }
      if (!rows.length) {
        const queryParts = [`!"${name.replaceAll('"', '')}"`];
        if (requestedSet) queryParts.push(`set:${requestedSet}`);
        if (requestedLang) queryParts.push(`lang:${requestedLang}`);
        const result = await searchCards(queryParts.join(' '));
        rows = result.data.filter((card) =>
          normalizeCardName(card.name) === normalizeCardName(name)
          && (!requestedSet || card.set_code.toLowerCase() === requestedSet)
          && (!requestedLang || card.lang.toLowerCase() === requestedLang)
        );
      }
      rows = [...new Map(rows.map((card) => [card.id, card])).values()]
        .sort((a, b) => (b.released_at || '').localeCompare(a.released_at || ''));
      updateJob(id, {
        status: 'review', stage: rows.length ? `${rows.length} mogelijke printings gevonden` : 'Geen printing gevonden',
        progress: 1, printings: rows,
        message: rows.length ? (job.collectorNumber ? 'Controleer set, collector number en taal voordat je kiest.' : 'Kies de juiste uitgave uit de lijst, of vul het collector number in om te filteren.') : 'Controleer de kaartnaam en het collector number. Je kunt beide aanpassen.',
        activeStep: 2,
      });
    } catch (caught) {
      updateJob(id, { status: 'error', stage: 'Printing zoeken mislukt', message: caught instanceof Error ? caught.message : 'Scryfall-zoekopdracht mislukt.' });
    }
  }

  function selectNameOption(id: string, option: ScanNameOption) {
    const currentJob = getJob(id);
    const initialPrintings = currentJob?.collectorNumber.trim()
      && normalizeCardName(currentJob.selectedName || currentJob.recognizedName) === normalizeCardName(option.name)
      && currentJob.printings.length
      ? currentJob.printings
      : option.printings;
    updateJob(id, {
      selectedName: option.name, printings: initialPrintings, selectedPrinting: null,
      status: 'review', activeStep: 2,
      message: initialPrintings.length ? 'Kies nu in stap 2 de exacte set en het collector number.' : 'Zoek de uitgave met het collector number.',
    });
  }

  function selectPrinting(id: string, card: CardRecord) {
    const defaultFinish = card.finishes?.includes('nonfoil') ? 'nonfoil' : card.finishes?.[0] || 'nonfoil';
    updateJob(id, {
      selectedPrinting: card, finish: defaultFinish as Finish, status: 'review', activeStep: 2,
      message: 'Printing geselecteerd. Controleer set, collector number en foil en druk daarna op Goedkeuren.',
    });
  }

  function approveJob(id: string) {
    const job = getJob(id);
    if (!job?.selectedPrinting) {
      updateJob(id, { activeStep: 2, message: 'Kies eerst de exacte printing voordat je deze kaart goedkeurt.' });
      return;
    }
    updateJob(id, {
      status: 'ready',
      activeStep: 2,
      message: `Goedgekeurd: ${job.selectedPrinting.name} · ${job.selectedPrinting.set_code.toUpperCase()} · #${job.selectedPrinting.collector_number} · ${job.finish}. Nog niet opgeslagen in je collectie.`,
    });
  }

  function reopenApproval(id: string) {
    const job = getJob(id);
    if (!job || job.status !== 'ready') return;
    updateJob(id, { status: 'review', message: 'Goedkeuring ingetrokken. Controleer deze kaart opnieuw voordat je opslaat.' });
  }

  function approveAllSelectedJobs() {
    const candidates = jobsRef.current.filter((job) => job.status === 'review' && job.selectedPrinting);
    if (!candidates.length) return;
    const ids = new Set(candidates.map((job) => job.id));
    updateJobs((current) => current.map((job) => ids.has(job.id) ? {
      ...job,
      status: 'ready' as const,
      activeStep: 2 as const,
      message: `Goedgekeurd: ${job.selectedPrinting?.name || job.selectedName}. Nog niet opgeslagen in je collectie.`,
    } : job));
    setManualMessage(`${candidates.length} geselecteerde kaart${candidates.length === 1 ? '' : 'en'} goedgekeurd. Je kunt ze nu samen aan je collectie toevoegen.`);
  }

  function removeJob(id: string) {
    // Remove the scan from the temporary inbox, cancel it if it has not started,
    // and release its preview URL. Running OCR results are ignored because the
    // job no longer exists in the inbox.
    cancelQueuedRef.current.get(id)?.();
    cancelQueuedRef.current.delete(id);
    const job = getJob(id);
    if (job?.previewUrl) URL.revokeObjectURL(job.previewUrl);
    photoBlobsRef.current.delete(id);
    updateJobs((current) => current.filter((entry) => entry.id !== id));
  }

  function removeAllJobs() {
    const jobs = jobsRef.current;
    if (!jobs.length || savingQueue) return;
    const confirmed = window.confirm(
      `Weet je zeker dat je alle ${jobs.length} tijdelijke scans en foto's uit de scan-inbox wilt verwijderen? Kaarten die nog niet aan je collectie zijn toegevoegd, gaan verloren.`,
    );
    if (!confirmed) return;
    jobs.forEach((job) => {
      cancelQueuedRef.current.get(job.id)?.();
      cancelQueuedRef.current.delete(job.id);
      if (job.previewUrl) URL.revokeObjectURL(job.previewUrl);
      photoBlobsRef.current.delete(job.id);
    });
    updateJobs(() => []);
    setManualMessage('Alle tijdelijke scan-foto’s en bijbehorende resultaten zijn uit de inbox verwijderd. Je opgeslagen collectie is niet gewijzigd.');
  }

  function setJobStep(id: string, step: InboxStep) {
    const job = getJob(id);
    if (!job || job.status === 'processing' || job.status === 'queued') return;
    updateJob(id, { activeStep: step });
  }

  async function commitReadyJobs() {
    const ready = jobsRef.current.filter((job) => job.status === 'ready' && job.selectedPrinting);
    if (!ready.length || savingQueue) return;
    setSavingQueue(true);
    try {
      const saved = await onAddBatch(ready.map((job) => ({ card: job.selectedPrinting as CardRecord, finish: job.finish })));
      if (saved) {
        ready.forEach((job) => {
          URL.revokeObjectURL(job.previewUrl);
          photoBlobsRef.current.delete(job.id);
        });
        const ids = new Set(ready.map((job) => job.id));
        updateJobs((current) => current.filter((job) => !ids.has(job.id)));
      }
    } catch (caught) {
      setManualMessage(caught instanceof Error ? caught.message : 'De goedgekeurde scans konden niet worden opgeslagen.');
    } finally { setSavingQueue(false); }
  }

  const readyCount = scanJobs.filter((job) => job.status === 'ready' && job.selectedPrinting).length;
  const reviewSelectedCount = scanJobs.filter((job) => job.status === 'review' && job.selectedPrinting).length;
  const processingCount = scanJobs.filter((job) => job.status === 'processing' || job.status === 'queued').length;
  const activeScanCount = scanJobs.filter((job) => job.status === 'processing').length;
  const queuedScanCount = scanJobs.filter((job) => job.status === 'queued').length;

  return <section className="content-section scanner-layout advanced-scanner-layout">
    <div className="scanner-intro"><span className="eyebrow">MULTI-CAPTURE · PADDLEOCRv6 · SCRYFALL PRINT MATCH</span><h2>Scan door. Controleer ondertussen.</h2><p>Elke duidelijke kaart wordt direct als tijdelijke foto vastgelegd. PP-OCRv6 leest kaartnamen en collector numbers lokaal op je apparaat; Scryfall controleert vervolgens de mogelijke printings.</p></div>

    <div className={`ocr-engine-banner ${ocrStatus.state}`} role="status" aria-live="polite">
      <div className="ocr-engine-banner-top"><span className="ocr-engine-dot" /><strong>PP-OCRv6 Small · lokale AI-herkenning</strong><span className="ocr-engine-state">{ocrStatus.state === 'ready' ? 'ACTIEF' : ocrStatus.state === 'fallback' ? 'COMPATIBILITEITSMODUS' : ocrStatus.state === 'downloading' ? 'MODELLEN LADEN' : ocrStatus.state === 'initializing' ? 'INITIALISEREN' : ocrStatus.state === 'error' ? 'CONTROLE NODIG' : 'NOG NIET GELADEN'}</span></div>
      <p>{ocrStatus.message}</p>
      {(ocrStatus.state === 'downloading' || ocrStatus.state === 'initializing' || ocrStatus.state === 'fallback') && <div className="ocr-engine-progress"><span style={{ width: `${ocrStatus.progress}%` }} /></div>}
      {ocrStatus.state === 'error' && <button type="button" className="text-action" onClick={() => void warmupCardOcr().catch(() => undefined)}>Modellen opnieuw laden</button>}
    </div>

    <div className="scanner-columns advanced-scanner-columns">
      <div className="scanner-capture-panel">
        <div className="panel-heading"><div><span className="eyebrow">01 / LIVE CAPTURE</span><h3>Camera blijft scannen</h3></div><span className="camera-live"><i /> LIVE INBOX</span></div>
        <div className="camera-frame">
          {cameraOn ? <><video ref={videoRef} autoPlay playsInline muted /><canvas ref={overlayRef} className="camera-overlay" /><div className={`camera-card-guide step-1 ${cardDetection ? 'detected' : ''}`}><span className="guide-highlight" /></div><div className={`camera-detection-pill ${cardDetection ? 'found' : ''}`}><i />{cardDetection ? (stableFor > 600 ? 'FOTO WORDT VASTGELEGD' : 'KAART GEVONDEN') : 'PLAATS KAART IN KADER'}</div></> : <div className="camera-placeholder"><div className="camera-placeholder-icon"><Camera size={28} /></div><strong>Houd een kaart in beeld</strong><span>De scanner maakt automatisch een foto wanneer de kaart duidelijk en stabiel zichtbaar is. Haal de kaart daarna weg voor de volgende opname.</span></div>}
          {captureToast && <div className="camera-capture-toast" role="status" aria-live="polite"><Check size={14} />{captureToast}</div>}
        </div>
        {cameraOn && <div className="camera-diagnostics"><span><i className={cardDetection ? 'good' : ''} />{visionStatus}</span><small>{focusStatus}</small></div>}
        {cameraError && <div className="inline-error">{cameraError}</div>}
        <div className="capture-actions">
          {!cameraOn ? <button className="primary-button" onClick={startCamera}><Camera size={17} /> Open camera</button> : <><button className="primary-button" onClick={() => void captureFrame()} disabled={captureBusyRef.current}><ScanLine size={17} /> Foto in inbox</button><button className="secondary-button" onClick={focusNow}><Sparkles size={16} /> Focus</button><button className="secondary-button" onClick={stopCamera}><X size={16} /> Stop camera</button>{torchAvailable && <button className={`secondary-button ${torchOn ? 'selected' : ''}`} onClick={() => void toggleTorch()}>{torchOn ? 'Torch aan' : 'Torch'}</button>}</>}
          <label className="upload-button"><Upload size={16} /> Foto uploaden<input type="file" accept="image/*" capture="environment" onChange={(event) => { const file = event.target.files?.[0]; if (file) enqueueSnapshot(file, 'upload'); event.currentTarget.value = ''; }} /></label>
        </div>
        <div className="scanner-tip"><Sparkles size={15} /><span>De foto wordt tijdelijk in RAM bewaard; alleen de kleine controleminiatuur blijft tot je de scan weggooit of toevoegt. Kaartfoto's worden niet naar Supabase geüpload. De OCR- en Scryfall-taken lopen los van de camera.</span></div>
      </div>

      <div className="scanner-match-panel advanced-scan-status-panel">
        <div className="panel-heading"><div><span className="eyebrow">02 / BACKGROUND ENGINE</span><h3>Scanprocessen</h3><p>Maximaal 5 kaarttaken tegelijk; extra foto's wachten automatisch.</p></div><span className="step-number">{processingCount.toString().padStart(2, '0')}</span></div>
        <div className="scan-engine-stats">
          <div><strong>{scanJobs.length}</strong><span>in inbox</span></div>
          <div><strong>{activeScanCount}/5</strong><span>actief · max. 5</span></div>
          <div><strong>{queuedScanCount}</strong><span>in wachtrij</span></div>
          <div><strong>{readyCount}</strong><span>goedgekeurd</span></div>
        </div>
        <div className="scan-engine-list">
          <div><i className="engine-dot active" /><span><b>PP-OCRv6 Small worker</b><small>Lokale tekstdetectie en tekstherkenning via ONNX Runtime Web</small></span></div>
          <div><i className="engine-dot active" /><span><b>Naamherstel</b><small>Typfouten, gedeeltelijke namen en volledige titelvergelijking</small></span></div>
          <div><i className="engine-dot active" /><span><b>Printing match</b><small>Set, collector number, taal en exacte Scryfall-ID</small></span></div>
          <div><i className="engine-dot" /><span><b>Batch-opslag</b><small>Pas na jouw controle worden kaarten aan je collectie toegevoegd</small></span></div>
        </div>
        <div className="scan-engine-note"><Clock3 size={15} /><span>Een scan mag meerdere OCR- en zoekrondes krijgen. Zodra er voldoende bewijs is, stopt de analyse eerder; er wordt niet onnodig 40 seconden gewacht.</span></div>
        {manualMessage && <div className="notice scan-inbox-notice">{manualMessage}</div>}
      </div>
    </div>

    <div className="scan-inbox-panel">
      <div className="scan-inbox-heading">
        <div><span className="eyebrow">03 / REVIEW IN ANY ORDER</span><h3>Scan-inbox <span>{scanJobs.length} kaarten</span></h3><p>Je kunt oudere resultaten openen, corrigeren of verwijderen terwijl nieuwe kaarten worden verwerkt.</p></div>
        <div className="scan-queue-actions"><button className="text-action scan-delete-all" onClick={removeAllJobs} disabled={!scanJobs.length || savingQueue}><Trash2 size={14} /> Verwijder alle foto's</button><button className="text-action" onClick={() => { scanJobs.filter((job) => job.status === 'ready').forEach((job) => removeJob(job.id)); }} disabled={!readyCount || savingQueue}>Verwijder goedgekeurde</button><button className="secondary-button scan-approve-all" onClick={approveAllSelectedJobs} disabled={!reviewSelectedCount || savingQueue}><Check size={14} /> Keur {reviewSelectedCount} geselecteerd goed</button><button className="primary-button" onClick={() => void commitReadyJobs()} disabled={!readyCount || savingQueue}>{savingQueue ? 'Opslaan…' : `Voeg ${readyCount} goedgekeurde kaarten toe`} <Check size={16} /></button></div>
      </div>
      {!scanJobs.length ? <div className="scan-queue-empty advanced-empty"><Layers3 size={19} /><span>Je inbox is leeg. Start de camera en houd de eerste kaart even stil. Iedere foto wordt hier een aparte controlekaart.</span></div> : <div className="scan-inbox-list">
        {scanJobs.map((job, index) => {
          const finishOptions = job.selectedPrinting?.finishes?.length ? job.selectedPrinting.finishes : ['nonfoil'];
          const swipeProps = {
            onTouchStart: (event: TouchEvent<HTMLElement>) => { const touch = event.touches[0]; touchStartRef.current = { id: job.id, x: touch.clientX, y: touch.clientY }; },
            onTouchEnd: (event: TouchEvent<HTMLElement>) => {
              const start = touchStartRef.current;
              if (!start || start.id !== job.id) return;
              const touch = event.changedTouches[0];
              const dx = touch.clientX - start.x;
              const dy = touch.clientY - start.y;
              if (Math.abs(dx) > 65 && Math.abs(dx) > Math.abs(dy) * 1.25) setJobStep(job.id, dx < 0 ? 2 : 1);
              touchStartRef.current = null;
            },
          };
          return <article className={`scan-inbox-card status-${job.status}`} key={job.id} {...swipeProps}>
            <div className="scan-inbox-card-top">
              <div className="scan-inbox-card-ident"><span className="scan-inbox-number">{String(index + 1).padStart(2, '0')}</span><span className={`scan-status-chip ${job.status}`}>{job.status === 'queued' ? 'IN WACHTRIJ' : job.status === 'processing' ? 'ANALYSE BEZIG' : job.status === 'ready' ? 'GOEDGEKEURD' : job.status === 'error' ? 'CONTROLE NODIG' : 'CONTROLEER MATCH'}</span><small>{new Date(job.createdAt).toLocaleTimeString('nl-NL', { hour: '2-digit', minute: '2-digit', second: '2-digit' })}</small></div>
              <button className="queue-remove" onClick={() => removeJob(job.id)} aria-label="Verwijder volledige scan" title="Verwijder volledige scan"><X size={15} /></button>
            </div>
            <div className="scan-inbox-card-body">
              <div className="scan-inbox-photo"><img src={job.previewUrl} alt="Tijdelijke opname van gescande kaart" /></div>
              <button className="scan-photo-delete" type="button" onClick={() => removeJob(job.id)}><Trash2 size={14} /> Verwijder foto + scan</button>
              <div className="scan-inbox-main">
                <div className="scan-inbox-card-title"><div><b>{job.selectedPrinting?.name || job.selectedName || job.recognizedName || 'Kaart wordt herkend…'}</b><small>{job.selectedPrinting ? `${job.selectedPrinting.set_name} · ${job.selectedPrinting.set_code.toUpperCase()} · #${job.selectedPrinting.collector_number}` : job.stage}</small></div>{job.elapsedMs > 0 && <small>{(job.elapsedMs / 1000).toFixed(1)}s</small>}</div>
                {(job.status === 'queued' || job.status === 'processing') && <div className={`scan-job-progress ${job.status === 'queued' ? 'waiting' : ''}`}><div><span>{job.stage}</span><b>{job.status === 'queued' ? 'WACHT' : `${Math.round(job.progress * 100)}%`}</b></div><i><span style={{ width: `${Math.round(job.progress * 100)}%` }} /></i></div>}
                {job.status === 'ready' && job.selectedPrinting && <div className="scan-ready-meta"><span>{job.selectedPrinting.mana_cost || 'No mana cost'} · Mana value {job.selectedPrinting.mana_value ?? '—'}</span><strong>{euro(priceFor(job.selectedPrinting, job.finish))}</strong></div>}
                {job.message && <p className={`scan-job-message ${job.status === 'error' ? 'error' : ''}`}>{job.message}</p>}
                {job.status === 'error' && <div className="scan-error-actions"><button type="button" className="secondary-button" onClick={() => retryJob(job.id)} disabled={!photoBlobsRef.current.has(job.id)}><RotateCcw size={14} /> Scan opnieuw proberen</button><button type="button" className="text-action" onClick={() => removeJob(job.id)}>Foto verwijderen</button></div>}
                {(job.status === 'review' || job.status === 'ready' || job.status === 'error') && <div className="scan-job-step-switch">
                  <button type="button" className={job.activeStep === 1 ? 'active' : ''} onClick={() => setJobStep(job.id, 1)}><b>Stap 1</b><small>Naam</small></button>
                  <button type="button" className={job.activeStep === 2 ? 'active' : ''} onClick={() => setJobStep(job.id, 2)} disabled={!job.selectedName && !job.recognizedName}><b>Stap 2</b><small>Uitgave / foil</small></button>
                  <span className="scan-swipe-hint">← swipe →</span>
                </div>}

                {(job.status === 'review' || job.status === 'error' || job.status === 'ready') && job.activeStep === 1 && <div className="scan-job-step-content">
                  <label className="scan-job-field">Volledige kaartnaam<input value={job.selectedName || job.recognizedName} onChange={(event) => updateJob(job.id, { selectedName: event.target.value, status: 'review', selectedPrinting: null, printings: [] })} placeholder="Bijv. Dain Ironfoot" /></label>
                  <div className="scan-job-actions"><button className="secondary-button" type="button" onClick={() => void searchNameForJob(job.id)}>Zoek / herstel naam</button><button className="primary-button" type="button" onClick={() => setJobStep(job.id, 2)} disabled={!job.selectedName.trim() && !job.recognizedName.trim()}>Verder naar stap 2 <ArrowRight size={15} /></button></div>
                  {job.options.length > 0 && <div className="scan-name-options"><small>SCRYFALL SUGGESTIONS · {job.options.length} MATCHES</small>{job.options.map((option) => <button key={option.name} type="button" className={`scan-name-option ${job.selectedName === option.name ? 'active' : ''}`} onClick={() => selectNameOption(job.id, option)}>{option.preview?.image_small && <img src={option.preview.image_small} alt="" />}<span><b>{option.name}</b><small>{option.preview?.mana_cost || 'No mana cost'} · mana value {option.preview?.mana_value ?? '—'}</small></span><span className="scan-name-score">{Math.round(option.score * 100)}%</span></button>)}</div>}
                  <details className="scan-ocr-debug"><summary>OCR-bewijs bekijken</summary><div><b>Titel:</b><pre>{job.nameText || 'Geen tekst gelezen'}</pre><b>Collector:</b><pre>{job.numberText || 'Geen tekst gelezen'}</pre></div></details>
                </div>}

                {(job.status === 'review' || job.status === 'error' || job.status === 'ready') && job.activeStep === 2 && <div className="scan-job-step-content">
                  <div className="scan-job-step-two-head"><span>Exacte uitgave zoeken</span><button type="button" className="text-action" onClick={() => setJobStep(job.id, 1)}>Terug naar naam</button></div>
                  <div className="scan-print-fields">
                    <label className="scan-job-field">Collector number<input value={job.collectorNumber} onChange={(event) => updateJob(job.id, { collectorNumber: event.target.value, status: job.status === 'ready' ? 'review' : job.status, selectedPrinting: null, printings: [] })} placeholder="Bijv. 123 of 123a" /></label>
                    <label className="scan-job-field">Setcode<input value={job.setCode} onChange={(event) => updateJob(job.id, { setCode: event.target.value, status: job.status === 'ready' ? 'review' : job.status, selectedPrinting: null, printings: [] })} placeholder="Optioneel" /></label>
                    <label className="scan-job-field">Taal<select value={job.lang} onChange={(event) => updateJob(job.id, { lang: event.target.value, status: job.status === 'ready' ? 'review' : job.status, selectedPrinting: null, printings: [] })}><option value="en">English</option><option value="nl">Nederlands</option><option value="de">Deutsch</option><option value="fr">Français</option><option value="it">Italiano</option><option value="es">Español</option><option value="ja">日本語</option><option value="pt">Português</option><option value="zhs">简体中文</option><option value="zht">繁體中文</option><option value="ko">한국어</option><option value="ru">Русский</option></select></label>
                    <button className="secondary-button scan-find-printings" type="button" onClick={() => void searchPrintingsForJob(job.id)}><Search size={14} /> Zoek uitgaven</button>
                  </div>
                  {job.printings.length > 0 && <div className="scan-printing-list"><small>{job.printings.length} PRINTING{job.printings.length === 1 ? '' : 'S'} · KIES DE JUISTE</small>{job.printings.slice(0, 24).map((card) => <div key={card.id} className={`scan-printing-line ${job.selectedPrinting?.id === card.id ? 'chosen' : ''}`}><button type="button" className="scan-printing-pick" onClick={() => selectPrinting(job.id, card)}><img src={card.image_small || ''} alt="" /><span><b>{card.set_name}</b><small>{card.set_code.toUpperCase()} · #{card.collector_number} · {card.lang.toUpperCase()} · {card.released_at || '—'}</small></span><strong>{euro(priceFor(card, card.finishes?.includes('nonfoil') ? 'nonfoil' : card.finishes?.[0] || 'nonfoil'))}</strong>{job.selectedPrinting?.id === card.id && <Check size={15} />}</button></div>)}</div>}
                  {job.selectedPrinting && <div className="scan-finish-control"><div><b>{job.selectedPrinting.name}</b><small>{job.selectedPrinting.set_name} · {job.selectedPrinting.set_code.toUpperCase()} · #{job.selectedPrinting.collector_number} · {job.selectedPrinting.lang.toUpperCase()}</small></div><div className="finish-picker"><span>Finish</span>{(['nonfoil', 'foil', 'etched'] as Finish[]).map((finish) => <button key={finish} disabled={!finishOptions.includes(finish)} className={`finish-choice ${job.finish === finish ? 'active' : ''}`} onClick={() => updateJob(job.id, { finish })}>{finish === 'nonfoil' ? 'Nonfoil' : finish === 'foil' ? 'Foil' : 'Etched'}</button>)}</div><div className="scan-finish-price">{euro(priceFor(job.selectedPrinting, job.finish))}</div>{job.status === 'ready' ? <div className="scan-approval-row"><span className="scan-ready-confirm"><Check size={14} /> Goedgekeurd — wacht op batch-opslag</span><button type="button" className="text-action scan-reopen-approval" onClick={() => reopenApproval(job.id)}>Controle heropenen</button></div> : <button type="button" className="primary-button scan-approve-one" onClick={() => approveJob(job.id)}><Check size={15} /> Deze kaart goedkeuren</button>}</div>}
                </div>}
              </div>
            </div>
          </article>;
        })}
      </div>}
    </div>
    <div className="catalog-footnote">Kaartfoto's worden alleen tijdelijk in het browsergeheugen verwerkt. De collectie bewaart de Scryfall-ID, finish en hoeveelheid. Maximaal vijf kaarttaken kunnen tegelijk lopen. De tekstvarianten worden waar mogelijk in één gedeelde lokale ONNX-worker gebundeld; vastlopende scans krijgen een foutmelding en kunnen opnieuw worden gestart.</div>
  </section>;
}


interface DeckLine { quantity: number; name: string; match?: CardRecord; owned?: number; status: 'pending' | 'found' | 'missing' }
function DeckChecker({ items }: { items: { row: CollectionRow; card: CardRecord }[] }) {
  const [input, setInput] = useState('4 Lightning Bolt\n4 Counterspell\n2 Sol Ring\n1 Island');
  const [lines, setLines] = useState<DeckLine[]>([]);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  async function checkDeck(event: FormEvent) {
    event.preventDefault(); setBusy(true); setMessage('');
    const parsed = input.split('\n').map((line) => line.trim()).filter(Boolean).map((line) => {
      const match = line.match(/^(\d+)\s*[x×]?\s+(.+)$/i);
      return { quantity: match ? Number(match[1]) : 1, name: match ? match[2].trim() : line, status: 'pending' as const };
    });
    const results: DeckLine[] = [];
    for (const line of parsed) {
      try {
        const response = await searchCards(line.name);
        const match = response.data.find((card) => card.name.toLowerCase() === line.name.toLowerCase());
        const owned = match ? items.filter((item) => item.card.name.toLowerCase() === match.name.toLowerCase()).reduce((sum, item) => sum + item.row.quantity, 0) : 0;
        results.push({ ...line, match, owned, status: match ? 'found' : 'missing' });
      } catch {
        results.push({ ...line, owned: 0, status: 'missing' });
      }
    }
    setLines(results); setBusy(false);
    setMessage(`${results.filter((line) => line.status === 'found').length} van ${results.length} kaartnamen herkend in de catalogus.`);
  }
  const matchedCount = lines.filter((line) => line.status === 'found').length;
  return <section className="content-section tool-page">
    <div className="tool-hero"><div className="tool-icon"><ClipboardList size={25} /></div><div><span className="eyebrow">BUILD SMARTER</span><h2>Deck checker</h2><p>Plak een decklist en controleer welke kaarten je al in je collectie hebt of in de catalogus kunt vinden.</p></div></div>
    <div className="deck-columns"><form className="deck-input-card" onSubmit={checkDeck}><label className="eyebrow" htmlFor="deck-list">PASTE YOUR DECKLIST</label><textarea id="deck-list" value={input} onChange={(event) => setInput(event.target.value)} placeholder={'4 Lightning Bolt\n4 Counterspell\n2 Sol Ring'} rows={12} /><div className="deck-input-footer"><span>Formaat: 4 Card Name</span><button className="primary-button" disabled={busy || !input.trim()}>{busy ? 'Checking…' : 'Check deck'} <ArrowRight size={16} /></button></div></form>
      <div className="deck-results-card"><div className="panel-heading"><div><span className="eyebrow">CATALOG MATCH</span><h3>Results</h3></div><span className="step-number">{lines.length}</span></div>{lines.length ? <><div className="deck-summary"><strong>{matchedCount}/{lines.length}</strong><span>card names found</span></div><div className="deck-result-list">{lines.map((line, index) => <div key={`${line.name}-${index}`} className="deck-result-row">{line.match?.image_small ? <img src={line.match.image_small} alt="" /> : <div className="deck-result-placeholder"><Layers3 size={15} /></div>}<div><b>{line.quantity}× {line.name}</b><small>{line.match ? `${line.match.set_name} · #${line.match.collector_number}` : 'Geen match gevonden'} · {line.owned || 0} in collectie</small></div><span className={line.status === 'found' ? (line.owned && line.owned >= line.quantity ? 'result-status good' : 'result-status warn') : 'result-status bad'}>{line.status === 'found' ? (line.owned && line.owned >= line.quantity ? 'OWNED' : `NEED ${Math.max(0, line.quantity - (line.owned || 0))}`) : 'MISSING'}</span></div>)}</div></> : <div className="deck-empty"><ClipboardList size={26} /><p>Je resultaten verschijnen hier zodra je een decklist controleert.</p></div>}{message && <div className="deck-message">{message}</div>}</div></div>
  </section>;
}

function ToolsView({ items, totalQuantity, totalValue }: { items: { row: CollectionRow; card: CardRecord }[]; totalQuantity: number; totalValue: number }) {
  const uniqueSets = new Set(items.map(({ card }) => card.set_code)).size;
  const colors = colorOptions.map((color) => ({ ...color, count: items.filter(({ card }) => card.color_identity.includes(color.key)).reduce((sum, item) => sum + item.row.quantity, 0) }));
  const mostValuable = [...items].sort((a, b) => (priceFor(b.card, b.row.finish) || 0) * b.row.quantity - (priceFor(a.card, a.row.finish) || 0) * a.row.quantity).slice(0, 5);
  return <section className="content-section tool-page"><div className="tool-hero"><div className="tool-icon"><Sparkles size={25} /></div><div><span className="eyebrow">COLLECTION INTELLIGENCE</span><h2>More tools</h2><p>Een snelle blik op je collectie en de waarde van je verzameling.</p></div></div>
    <div className="tool-stat-grid"><div className="tool-stat-card"><span><Layers3 size={16} /> TOTAL CARDS</span><strong>{totalQuantity.toLocaleString('nl-NL')}</strong><small>Alle exemplaren</small></div><div className="tool-stat-card"><span><Library size={16} /> LOADED PRINTINGS</span><strong>{items.length.toLocaleString('nl-NL')}</strong><small>Huidige pagina</small></div><div className="tool-stat-card"><span><BarChart3 size={16} /> SETS ON PAGE</span><strong>{uniqueSets}</strong><small>Verschillende sets</small></div><div className="tool-stat-card"><span><Wallet size={16} /> LOADED PAGE VALUE</span><strong>{euro(totalValue)}</strong><small>Prijsindicatie van geladen kaarten</small></div></div>
    <div className="tools-lower-grid"><div className="tool-panel"><div className="panel-heading"><div><span className="eyebrow">COLOR BREAKDOWN · LOADED PAGE</span><h3>Color identity</h3></div></div>{colors.map((color) => <div className="color-stat" key={color.key}><span className="color-dot" style={{ background: color.color }} /><b>{color.label}</b><div className="mini-bar"><i style={{ width: `${totalQuantity ? Math.min(100, color.count / totalQuantity * 100) : 0}%` }} /></div><span>{color.count}</span></div>)}</div><div className="tool-panel"><div className="panel-heading"><div><span className="eyebrow">TOP VALUE · LOADED PAGE</span><h3>Most valuable</h3></div></div>{mostValuable.length ? mostValuable.map(({ row, card }) => <div className="top-card-row" key={card.id}><img src={card.image_small || ''} alt="" /><div><b>{card.name}</b><small>{card.set_code.toUpperCase()} · #{card.collector_number}</small></div><strong>{euro((priceFor(card, row.finish) || 0) * row.quantity)}</strong></div>) : <p className="muted-copy">Voeg kaarten toe om je topkaarten te zien.</p>}</div></div>
    <div className="notice tools-note">Deck validity, mana curve en prijsalerts zijn logische uitbreidingen voor een volgende versie. De huidige build bevat collectie-overzicht, kaartscan en basis decklist-herkenning.</div>
  </section>;
}

export default App;
