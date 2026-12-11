import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import {
  ArrowDownUp, ArrowLeft, ArrowRight, BarChart3, Camera, Check, ChevronDown,
  CircleHelp, ClipboardList, Layers3, LogOut, Minus, Plus, Search, Settings2,
  ShieldCheck, Sparkles, Upload, Wallet, X, ScanLine, Library, SlidersHorizontal,
} from 'lucide-react';
import { apiConfigured, euro, getCard, getCardsByIds, getCardSuggestions, priceFor, resolvePrint, searchCards } from './lib/api';
import { isSupabaseConfigured, supabase } from './lib/supabase';
import CardSearchInput from './lib/CardSearchInput';
import { readCardName, readCardNumber, warmupCardOcr } from './lib/scan';
import { captureSharpestVideoFrame, detectCardInVideo, focusCameraTrack, setCameraTorch } from './lib/cardVision';
import type { CardQuad } from './lib/cardVision';
import { measureCardMotion } from './lib/scanMotion';
import type { CardRecord, CollectionRow, Finish } from './types';

type Tab = 'collection' | 'scan' | 'deck' | 'tools';
type SortMode = 'recent' | 'name' | 'value' | 'quantity';

const PAGE_SIZE = 60;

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
  const [collectionError, setCollectionError] = useState('');
  const [hasMoreCollection, setHasMoreCollection] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [collectionStats, setCollectionStats] = useState({ unique_printings: 0, total_quantity: 0 });
  const [searchRows, setSearchRows] = useState<CollectionRow[]>([]);
  const [searchCardRecords, setSearchCardRecords] = useState<CardRecord[]>([]);
  const [searchLoading, setSearchLoading] = useState(false);
  const [query, setQuery] = useState('');
  const [colorFilter, setColorFilter] = useState('ALL');
  const [sortMode, setSortMode] = useState<SortMode>('recent');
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
    setCollectionError('');
    setQuery('');
    try {
      const { data, error } = await supabase
        .from('collection')
        .select('scryfall_id, finish, quantity, created_at')
        .order('created_at', { ascending: false })
        .range(0, PAGE_SIZE - 1);
      if (error) throw error;
      const rows = (data || []) as CollectionRow[];
      setCollectionRows(rows);
      setHasMoreCollection(rows.length === PAGE_SIZE);
      setSearchRows([]);
      setSearchCardRecords([]);
      const { data: statsData } = await supabase.rpc('collection_stats');
      if (statsData && typeof statsData === 'object') {
        const stats = statsData as { unique_printings?: number; total_quantity?: number };
        setCollectionStats({ unique_printings: Number(stats.unique_printings || 0), total_quantity: Number(stats.total_quantity || 0) });
      }
      const ids = [...new Set(rows.map((row) => row.scryfall_id))];
      setCards(await getCardsByIds(ids));
    } catch (error) {
      setCollectionError(error instanceof Error ? error.message : 'Collectie laden is mislukt.');
    } finally {
      setLoadingCollection(false);
    }
  }, [session?.user?.id]);

  useEffect(() => {
    if (session?.user?.id) void loadCollection();
    else {
      setCollectionRows([]);
      setCards([]);
      setCollectionStats({ unique_printings: 0, total_quantity: 0 });
      setHasMoreCollection(false);
    }
  }, [session?.user?.id, loadCollection]);

  const loadMoreCollection = useCallback(async () => {
    if (!supabase || !hasMoreCollection || loadingMore || searchLoading) return;
    setLoadingMore(true);
    setCollectionError('');
    try {
      const start = collectionRows.length;
      const { data, error } = await supabase
        .from('collection')
        .select('scryfall_id, finish, quantity, created_at')
        .order('created_at', { ascending: false })
        .range(start, start + PAGE_SIZE - 1);
      if (error) throw error;
      const rows = (data || []) as CollectionRow[];
      setCollectionRows((current) => [...current, ...rows]);
      setHasMoreCollection(rows.length === PAGE_SIZE);
      const ids = [...new Set(rows.map((row) => row.scryfall_id))];
      const fetched = await getCardsByIds(ids);
      setCards((current) => {
        const merged = new Map(current.map((card) => [card.id, card]));
        fetched.forEach((card) => merged.set(card.id, card));
        return [...merged.values()];
      });
    } catch (error) {
      setCollectionError(error instanceof Error ? error.message : 'Meer kaarten laden is mislukt.');
    } finally {
      setLoadingMore(false);
    }
  }, [hasMoreCollection, loadingMore, searchLoading, collectionRows.length]);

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
  }, [collectionItems, query, colorFilter, sortMode]);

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
            <div><span className="stat-label">PAGE VALUE</span><strong>{euro(totalValue)}</strong></div>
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
          <div className="section-heading"><div><span className="eyebrow">YOUR INVENTORY</span><h2>{searchLoading ? 'Searching…' : visibleItems.length} <span>{query.trim().length >= 2 ? 'matches in your collection' : 'printings on this page'}</span></h2></div><button className="text-action" onClick={() => setTab('scan')}><Plus size={16} /> Add cards</button></div>
          {loadingCollection ? <div className="loading-grid">Collectie laden…</div> : searchLoading ? <div className="loading-grid">Zoeken in je volledige collectie…</div> : visibleItems.length ? <div className="card-grid">
            {visibleItems.map(({ row, card }) => <CollectionCard key={`${row.scryfall_id}-${row.finish}`} card={card} row={row} onDelta={changeQuantity} />)}
          </div> : query.trim().length >= 2 ? <div className="empty-state"><div className="empty-icon"><Search size={25} /></div><h3>No matching cards</h3><p>Deze kaart staat niet in je collectie of de zoekterm levert geen match op.</p></div> : collectionStats.unique_printings === 0 ? <EmptyState onScan={() => setTab('scan')} /> : <div className="empty-state"><h3>No cards on this page</h3><p>Gebruik ‘Load more’ of pas je filters aan.</p></div>}
          {!searchLoading && query.trim().length < 2 && hasMoreCollection && <div className="load-more-wrap"><button className="secondary-button load-more-button" onClick={() => void loadMoreCollection()} disabled={loadingMore}>{loadingMore ? 'Loading…' : 'Load more cards'} <ArrowRight size={15} /></button><span>{collectionRows.length.toLocaleString('nl-NL')} / {collectionStats.unique_printings.toLocaleString('nl-NL')} printings geladen</span></div>}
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

type QueuedScan = { key: string; card: CardRecord; finish: Finish };

function ScannerView({ onAddBatch }: { onAddBatch: (items: Array<{ card: CardRecord; finish: Finish }>) => Promise<boolean> }) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const overlayRef = useRef<HTMLCanvasElement>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const stableSinceRef = useRef<number | null>(null);
  const lastQuadRef = useRef<CardQuad | null>(null);
  const visionFailedRef = useRef(false);
  const autoCaptureArmedRef = useRef(true);
  const autoCaptureBusyRef = useRef(false);
  const cardAbsentSinceRef = useRef<number | null>(null);
  const [cameraError, setCameraError] = useState('');
  const [cameraOn, setCameraOn] = useState(false);
  const [focusStatus, setFocusStatus] = useState('Autofocus wordt ingesteld…');
  const [torchAvailable, setTorchAvailable] = useState(false);
  const [torchOn, setTorchOn] = useState(false);
  const [cardDetection, setCardDetection] = useState<CardQuad | null>(null);
  const [stableFor, setStableFor] = useState(0);
  const [visionStatus, setVisionStatus] = useState('Camera klaar — plaats een kaart in het kader.');
  const [scanQuality, setScanQuality] = useState('');
  const [ocrBusy, setOcrBusy] = useState(false);
  const [ocrProgress, setOcrProgress] = useState(0);
  const [ocrText, setOcrText] = useState('');
  const [cardName, setCardName] = useState('');
  const [scanStep, setScanStep] = useState<1 | 2>(1);
  const [nameCandidates, setNameCandidates] = useState<CardRecord[]>([]);
  const [collectorNumber, setCollectorNumber] = useState('');
  const [setCode, setSetCode] = useState('');
  const [lang, setLang] = useState('en');
  const [finish, setFinish] = useState<Finish>('nonfoil');
  const [matches, setMatches] = useState<CardRecord[]>([]);
  const [selected, setSelected] = useState<CardRecord | null>(null);
  const [searching, setSearching] = useState(false);
  const [error, setError] = useState('');
  const [liveCard, setLiveCard] = useState<CardRecord | null>(null);
  const [scanQueue, setScanQueue] = useState<QueuedScan[]>([]);
  const [savingQueue, setSavingQueue] = useState(false);

  const stopCamera = useCallback(() => {
    streamRef.current?.getTracks().forEach((track) => track.stop());
    streamRef.current = null;
    setCameraOn(false);
    setCardDetection(null);
    setTorchOn(false);
    setStableFor(0);
    stableSinceRef.current = null;
    lastQuadRef.current = null;
    autoCaptureArmedRef.current = true;
    autoCaptureBusyRef.current = false;
    cardAbsentSinceRef.current = null;
  }, []);

  useEffect(() => () => streamRef.current?.getTracks().forEach((track) => track.stop()), []);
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
      // Request a modest preview size for fast, reliable startup on phones.
      // The still-photo camera pipeline is used at capture time when supported.
      // Prefer the rear camera on phones. Desktop/laptop webcams often do not
      // expose a facingMode, so retry with a plain video constraint if needed.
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
      setFocusStatus('Autofocus van telefoon actief');
      setTorchAvailable(false);
      setCameraOn(true);
      setVisionStatus('Camera gereed — plaats de volledige kaart in het kader.');

      // Camera preview is already visible. Focus/exposure controls are applied
      // in the background and can never delay the first frame from appearing.
      if (track) {
        void focusCameraTrack(track).then((focus) => {
          if (streamRef.current !== stream) return;
          setFocusStatus(focus.autofocus ? 'Continue autofocus actief' : 'Autofocus via camera');
          setTorchAvailable(focus.torch);
        });
      }
      // Warm OCR after the preview has appeared. Any network/model loading is
      // kept off the camera startup path and benefits from browser caching.
      window.setTimeout(() => { void warmupCardOcr().catch((error) => console.info('OCR wordt bij de eerste scan geladen.', error)); }, 700);
    } catch (caught) {
      setCameraError(caught instanceof Error && caught.name === 'NotAllowedError'
        ? 'Cameratoegang geweigerd. Geef deze website cameratoestemming in je browserinstellingen.'
        : 'Camera niet beschikbaar. Geef toestemming of gebruik de uploadknop.');
      setVisionStatus('Camera niet beschikbaar.');
    }
  }

  async function lookupCardName(name: string) {
    const clean = name.trim();
    if (clean.length < 2) { setError('Vul eerst een kaartnaam in.'); return; }
    setSearching(true); setError(''); setMatches([]); setSelected(null); setLiveCard(null);
    try {
      const quoted = clean.replaceAll('"', '');
      const normalized = (value: string) => value.toLocaleLowerCase().normalize('NFKC').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
      let exact: CardRecord[] = [];
      // 1) Exact title lookup is fastest and protects full multi-word names.
      try {
        const exactResult = await searchCards(`!"${quoted}"`);
        exact = exactResult.data.filter((card) => normalized(card.name) === normalized(clean));
      } catch { /* continue with the recovery ladder */ }

      // 2) Scryfall autocomplete is a card-name dictionary, not a generic
      // language model. It can complete an OCR-truncated prefix such as Dain.
      if (!exact.length) {
        const suggestions = await getCardSuggestions(clean).catch(() => [] as string[]);
        const prefixMatches = suggestions
          .filter((suggestion) => normalized(suggestion).startsWith(normalized(clean)))
          .sort((a, b) => a.length - b.length);
        for (const suggestion of [...prefixMatches, ...suggestions].filter((value, index, all) => all.indexOf(value) === index).slice(0, 8)) {
          const candidateResult = await searchCards(`!"${suggestion.replaceAll('"', '')}"`).catch(() => ({ data: [] as CardRecord[] }));
          const candidateCards = candidateResult.data.filter((card) => normalized(card.name) === normalized(suggestion));
          if (candidateCards.length) { exact = candidateCards; break; }
        }
      }

      // 3) Search only the name field for partial OCR fragments. This catches
      // first-word reads ("Dain") that autocomplete may not return on its own.
      if (!exact.length && !/[():]/.test(clean)) {
        const partial = await searchCards(`name:${clean}`).catch(() => ({ data: [] as CardRecord[] }));
        const needle = normalized(clean);
        const partialNames = [...new Set(partial.data
          .filter((card) => normalized(card.name).startsWith(needle) || normalized(card.name).split(' ')[0] === needle)
          .map((card) => card.name))];
        if (partialNames.length === 1) {
          exact = partial.data.filter((card) => normalized(card.name) === normalized(partialNames[0]));
        } else if (partialNames.length > 1) {
          // Prefer the candidate with the closest title length; don't silently
          // choose a different card when the OCR fragment is ambiguous.
          const ranked = partialNames.sort((a, b) => Math.abs(a.length - clean.length) - Math.abs(b.length - clean.length));
          const bestLength = Math.abs(ranked[0].length - clean.length);
          const tied = ranked.filter((candidate) => Math.abs(candidate.length - clean.length) === bestLength);
          if (tied.length === 1) exact = partial.data.filter((card) => normalized(card.name) === normalized(tied[0]));
        }
      }

      // 4) Last-resort fuzzy recovery for character-level OCR mistakes.
      if (!exact.length) {
        const suggestions = await getCardSuggestions(clean).catch(() => [] as string[]);
        for (const suggestion of suggestions.slice(0, 5)) {
          const candidateResult = await searchCards(`!"${suggestion.replaceAll('"', '')}"`).catch(() => ({ data: [] as CardRecord[] }));
          const candidateCards = candidateResult.data.filter((card) => normalized(card.name) === normalized(suggestion));
          if (candidateCards.length) { exact = candidateCards; break; }
        }
      }
      if (!exact.length) {
        setNameCandidates([]);
        setError(`Geen betrouwbare volledige kaartnaam gevonden voor “${clean}”. De scanner heeft mogelijk maar een deel gelezen; scan opnieuw of vul de volledige naam in.`);
        return;
      }
      const unique = [...exact].sort((a, b) => (b.released_at || '').localeCompare(a.released_at || ''));
      setCardName(unique[0].name);
      setNameCandidates(unique.slice(0, 30));
      setScanStep(1);
      setScanQuality(`Volledige kaartnaam bevestigd · mana value ${unique[0].mana_value ?? 'onbekend'}`);
    } catch (caught) {
      setNameCandidates([]);
      setError(caught instanceof Error ? caught.message : 'Kaartnaam zoeken bij Scryfall is mislukt.');
    } finally { setSearching(false); }
  }

  async function recognizeImage(blob: Blob) {
    setOcrBusy(true); setOcrProgress(0); setError(''); setScanQuality('');
    try {
      if (scanStep === 1) {
        const result = await readCardName(blob, setOcrProgress);
        setOcrText(result.text);
        const qualityLabel = result.cardDetected
          ? `Kaart gevonden (${Math.round(result.confidence * 100)}% vormmatch)`
          : 'Kaartvorm niet gevonden — titelzone uit het middenkader gelezen';
        setScanQuality(`${qualityLabel} · scherpte ${Math.round(result.sharpness)}`);
        if (result.name) {
          setCardName(result.name);
          if (result.sharpness < 24) setError('De foto is onscherp. Je kunt de naam aanpassen of opnieuw scannen.');
          else await lookupCardName(result.name);
        } else {
          setError('De kaartnaam is niet goed gelezen. Richt de camera op de bovenrand van de kaart en probeer opnieuw, of typ de naam zelf.');
        }
      } else {
        const result = await readCardNumber(blob, setOcrProgress);
        setOcrText(result.text);
        const qualityLabel = result.cardDetected
          ? `Kaart gevonden (${Math.round(result.confidence * 100)}% vormmatch)`
          : 'Kaartvorm niet gevonden — voettekst uit het middenkader gelezen';
        setScanQuality(`${qualityLabel} · scherpte ${Math.round(result.sharpness)}`);
        if (result.collectorNumber) setCollectorNumber(result.collectorNumber);
        if (result.sharpness < 24) setError('De foto is waarschijnlijk bewogen. Probeer de kaart even stil te houden en scan de onderrand opnieuw.');
        else if (!result.collectorNumber) setError('Het kaartnummer is niet herkend. Maak een scherpe foto van alleen de onderste rand of vul het nummer handmatig in.');
      }
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'OCR is mislukt. Vul de gegevens handmatig in.');
    } finally { setOcrBusy(false); }
  }

  async function handleNameSearch(event: FormEvent) {
    event.preventDefault();
    await lookupCardName(cardName);
  }

  async function focusNow() {
    const track = streamRef.current?.getVideoTracks()[0];
    if (!track) return;
    setFocusStatus('Camera stelt opnieuw scherp…');
    try {
      const capabilities = ((track as any).getCapabilities?.() || {}) as Record<string, any>;
      if (Array.isArray(capabilities.focusMode) && capabilities.focusMode.includes('single-shot')) {
        // Bound camera-driver calls: some mobile browsers never resolve these.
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
    } catch {
      setFocusStatus('Gebruik de autofocus van je camera');
    }
  }

  async function toggleTorch() {
    const track = streamRef.current?.getVideoTracks()[0];
    if (!track) return;
    const next = !torchOn;
    const applied = await setCameraTorch(track, next);
    if (applied) setTorchOn(next);
    else setCameraError('De lamp/torch kan niet door deze camera worden ingesteld.');
  }

  async function captureFrame() {
    const video = videoRef.current;
    const track = streamRef.current?.getVideoTracks()[0];
    if (!video || !video.videoWidth) return;
    await focusNow();
    // ImageCapture uses the camera's still-photo pipeline where available; the fallback uses the live stream.
    const ImageCaptureCtor = (window as Window & { ImageCapture?: new (track: MediaStreamTrack) => { takePhoto?: () => Promise<Blob> } }).ImageCapture;
    if (track && ImageCaptureCtor) {
      try {
        const photoPromise = new ImageCaptureCtor(track).takePhoto?.();
        const photo = photoPromise
          ? await Promise.race([photoPromise, new Promise<null>((resolve) => window.setTimeout(() => resolve(null), 650))])
          : null;
        if (photo) { await recognizeImage(photo); return; }
      } catch { /* Fall back to the already-running video stream on unsupported devices. */ }
    }
    try {
      // Select the least motion-blurred frame from a short 3-frame burst.
      const bestFrame = await captureSharpestVideoFrame(video, 3);
      await recognizeImage(bestFrame);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Camera-opname is mislukt.');
    }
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
            setVisionStatus(stableDuration > 850
              ? 'Kaart stabiel — multi-frame scan…'
              : 'Kaart gevonden — houd hem even stil');
            // Capture automatically after sustained stability. The burst selector
            // chooses the sharpest frame, so a briefly moving card is less likely
            // to produce a blurred OCR input.
            if (stableDuration > 850 && autoCaptureArmedRef.current && !autoCaptureBusyRef.current) {
              autoCaptureArmedRef.current = false;
              autoCaptureBusyRef.current = true;
              stableSinceRef.current = null;
              lastQuadRef.current = null;
              void captureFrame().finally(() => {
                autoCaptureBusyRef.current = false;
                // Do not immediately rescan the same card. The no-card detector
                // rearms step 1 after removal; step 2 rearms after removal too.
              });
            }
          } else {
            stableSinceRef.current = null;
            lastQuadRef.current = null;
            setStableFor(0);
            if (autoCaptureBusyRef.current === false && scanStep === 2) {
              if (cardAbsentSinceRef.current === null) cardAbsentSinceRef.current = now;
              if (now - cardAbsentSinceRef.current > 650) autoCaptureArmedRef.current = true;
            } else if (scanStep === 1) {
              autoCaptureArmedRef.current = true;
            }
            setVisionStatus('Plaats de volledige kaart binnen het kader.');
          }
        }).catch(() => {
          visionFailedRef.current = true;
          if (alive) setVisionStatus('Kaartdetectie tijdelijk niet beschikbaar — gebruik het kader en maak een foto.');
        }).finally(() => {
          detecting = false;
          if (alive) timer = window.setTimeout(tick, 260);
        });
        return;
      }
      timer = window.setTimeout(tick, 260);
    };
    timer = window.setTimeout(tick, 120);
    return () => { alive = false; window.clearTimeout(timer); };
  }, [cameraOn, scanStep]);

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
    context.strokeStyle = stableFor > 700 ? '#79e6ad' : '#f0ce76';
    context.shadowColor = context.strokeStyle;
    context.shadowBlur = 12;
    context.stroke();
    context.shadowBlur = 0;
    for (const point of points) {
      context.beginPath(); context.arc(point.x, point.y, 4, 0, Math.PI * 2);
      context.fillStyle = context.strokeStyle; context.fill();
    }
  }, [cameraOn, cardDetection, stableFor]);

  async function searchPrintings(event: FormEvent) {
    event.preventDefault();
    if (!cardName.trim() || !collectorNumber.trim()) {
      setError('Vul de kaartnaam en het collector number in.');
      return;
    }
    setSearching(true); setError(''); setSelected(null); setLiveCard(null); setMatches([]);
    try {
      const result = await resolvePrint({ name: cardName, collector_number: collectorNumber, set_code: setCode, lang });
      const exactName = result.data.filter((card) => card.name.toLocaleLowerCase() === cardName.trim().toLocaleLowerCase());
      setMatches(exactName.length ? exactName : result.data);
      if (!result.data.length) setError('Geen printing gevonden met dit kaartnummer. Controleer het nummer en eventueel de setcode.');
    } catch (caught) { setError(caught instanceof Error ? caught.message : 'Zoeken is mislukt.'); }
    finally { setSearching(false); }
  }

  async function chooseCard(card: CardRecord) {
    setSelected(card);
    setFinish(card.finishes?.includes('nonfoil') ? 'nonfoil' : card.finishes?.[0] || 'nonfoil');
    setLiveCard(null);
    try {
      const detail = await getCard(card.id);
      setLiveCard(detail.data);
    } catch {
      setLiveCard(card);
    }
  }

  const chosen = liveCard || selected;
  const availableFinishes = selected?.finishes?.length ? selected.finishes : ['nonfoil'];

  function queueChosenCard() {
    if (!chosen) return;
    setScanQueue((current) => [...current, { key: `${chosen.id}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`, card: chosen, finish }]);
    setSelected(null);
    setLiveCard(null);
    setMatches([]);
    setCardName('');
    setNameCandidates([]);
    setScanStep(1);
    setCollectorNumber('');
    setSetCode('');
    setOcrText('');
    setScanQuality('');
    setError('');
  }

  async function commitQueue() {
    if (!scanQueue.length || savingQueue) return;
    setSavingQueue(true);
    try {
      const saved = await onAddBatch(scanQueue.map(({ card, finish: cardFinish }) => ({ card, finish: cardFinish })));
      if (saved) setScanQueue([]);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'De scanrij kon niet worden opgeslagen. Probeer het opnieuw.');
    } finally {
      setSavingQueue(false);
    }
  }

  return <section className="content-section scanner-layout">
    <div className="scanner-intro"><span className="eyebrow">CAMERA · OCR · SCRYFALL PRINT MATCH</span><h2>Herken kaarten in twee stappen.</h2><p>Eerst de kaartnaam en mana value, daarna het setnummer om de exacte uitgave en prijs te vinden.</p></div>
    <div className="scanner-columns">
      <div className="scanner-capture-panel">
        <div className="panel-heading"><div><span className="eyebrow">01 / CAPTURE</span><h3>Scan je kaart</h3></div><span className="camera-live"><i /> LIVE SCAN</span></div>
        <div className="camera-frame">
          {cameraOn ? <><video ref={videoRef} autoPlay playsInline muted /><canvas ref={overlayRef} className="camera-overlay" /><div className={`camera-card-guide step-${scanStep} ${cardDetection ? 'detected' : ''}`}><span className="guide-highlight" /></div><div className={`camera-detection-pill ${cardDetection ? 'found' : ''}`}><i />{cardDetection ? (stableFor > 850 ? 'AUTOMATISCHE OPNAME' : 'KAART GEVONDEN') : 'PLAATS KAART IN KADER'}</div></> : <div className="camera-placeholder"><div className="camera-placeholder-icon"><Camera size={28} /></div><strong>Houd een kaart in beeld</strong><span>De camera start direct. Plaats de kaart in het kader; autofocus wordt door je telefoon geregeld.</span></div>}
        </div>
        {cameraOn && <div className="camera-diagnostics"><span><i className={cardDetection ? 'good' : ''} />{visionStatus}</span><small>{focusStatus}</small></div>}
        {cameraError && <div className="inline-error">{cameraError}</div>}
        {scanQuality && <div className={`scan-quality ${scanQuality.includes('niet gevonden') ? 'warn' : ''}`}><Sparkles size={14} />{scanQuality}</div>}
        {ocrBusy && <div className="progress-wrap"><div className="progress-label"><span>{scanStep === 1 ? 'Kaartnaam lezen…' : 'Set / collector number lezen…'}</span><b>{Math.round(ocrProgress * 100)}%</b></div><div className="progress-track"><i style={{ width: `${ocrProgress * 100}%` }} /></div></div>}
        <div className="capture-actions">
          {!cameraOn ? <button className="primary-button" onClick={startCamera}><Camera size={17} /> Open camera</button> : <><button className="primary-button" onClick={captureFrame} disabled={ocrBusy}><ScanLine size={17} /> {scanStep === 1 ? 'Maak handmatig foto' : 'Maak handmatig foto'}</button><button className="secondary-button" onClick={focusNow}><Sparkles size={16} /> Focus</button><button className="secondary-button" onClick={stopCamera}><X size={16} /> Stop</button>{torchAvailable && <button className={`secondary-button ${torchOn ? 'selected' : ''}`} onClick={() => void toggleTorch()}>{torchOn ? 'Torch on' : 'Torch'}</button>}</>}
          <label className="upload-button"><Upload size={16} /> Upload foto<input type="file" accept="image/*" capture="environment" onChange={(event) => { const file = event.target.files?.[0]; if (file) void recognizeImage(file); event.currentTarget.value = ''; }} /></label>
        </div>
        <div className="scanner-tip"><Sparkles size={15} /><span>Automatisch scannen: houd de kaart ongeveer 0,9 seconde stil. De scanner kiest de scherpste opname. Je kunt ook handmatig een foto maken. {scanStep === 1 ? 'Stap 1 leest de naam; mana value komt van Scryfall.' : 'Stap 2 leest set- en collector number.'}</span></div>
      </div>

      <div className="scanner-match-panel">
        <div className="panel-heading"><div><span className="eyebrow">02 / TWO-STEP RECOGNITION</span><h3>Kaart herkennen</h3></div><span className="step-number">0{scanStep}</span></div>
        <div className="scan-step-switcher">
          <button type="button" className={`scan-step-tab ${scanStep === 1 ? 'active' : nameCandidates.length ? 'complete' : ''}`} onClick={() => { setScanStep(1); autoCaptureArmedRef.current = true; stableSinceRef.current = null; lastQuadRef.current = null; setError(''); }}>
            <span className="scan-step-index">{nameCandidates.length ? <Check size={14} /> : '1'}</span><span><b>Scan naam</b><small>Naam + mana value</small></span>
          </button>
          <button type="button" className={`scan-step-tab ${scanStep === 2 ? 'active' : ''}`} disabled={!nameCandidates.length} onClick={() => { setScanStep(2); autoCaptureArmedRef.current = true; stableSinceRef.current = null; lastQuadRef.current = null; setError(''); }}>
            <span className="scan-step-index">2</span><span><b>Scan set / nummer</b><small>Exacte uitgave</small></span>
          </button>
        </div>
        {scanStep === 1 ? <>
          <form className="identify-form" onSubmit={handleNameSearch}>
            <label>1. Scan de kaartnaam<CardSearchInput value={cardName} onChange={(value) => { setCardName(value); setNameCandidates([]); setScanQuality(''); }} onSubmit={(value) => { if (value) void lookupCardName(value); }} placeholder="Bijv. Lightning Bolt (ook met typfouten)" /></label>
            <p className="scan-helper-text">Maak eerst alleen een opname van de bovenkant. Scryfall haalt daarna de officiële mana cost en mana value op; die kleine symbolen hoeven we dus niet met OCR te lezen.</p>
            <button className="primary-button full-button" disabled={searching || ocrBusy || !cardName.trim()}>{searching ? 'Kaartnaam zoeken…' : 'Zoek naam + mana value'} <ArrowRight size={17} /></button>
          </form>
          {nameCandidates.length > 0 && <div className="name-confirm-card">
            <img src={nameCandidates[0].image_small || nameCandidates[0].image_normal || ''} alt={nameCandidates[0].name} />
            <div className="name-confirm-meta"><span className="eyebrow">SCRYFALL CARD MATCH</span><b>{nameCandidates[0].name}</b><span>{nameCandidates[0].mana_cost || 'No mana cost'}</span><strong>Mana value: {nameCandidates[0].mana_value ?? '—'}</strong><small>{nameCandidates[0].type_line || ''}</small></div>
            <Check className="name-confirm-check" size={19} />
          </div>}
          <button type="button" className="primary-button full-button scan-next-step" disabled={!nameCandidates.length} onClick={() => { setScanStep(2); setCollectorNumber(''); setSetCode(''); setMatches([]); setError(''); }}>
            Naam klopt — scan set / nummer <ArrowRight size={17} />
          </button>
        </> : <>
          <div className="scan-stage-card-summary">
            <div><span className="eyebrow">STAP 1 BEVESTIGD</span><b>{nameCandidates[0]?.name || cardName}</b><small>{nameCandidates[0]?.mana_cost || 'No mana cost'} · Mana value {nameCandidates[0]?.mana_value ?? '—'}</small></div>
            <button type="button" className="text-action" onClick={() => { setScanStep(1); autoCaptureArmedRef.current = true; stableSinceRef.current = null; lastQuadRef.current = null; setError(''); }}>Wijzig naam</button>
          </div>
          <form className="identify-form" onSubmit={searchPrintings}>
            <label>2. Scan het collector number<input value={collectorNumber} onChange={(event) => setCollectorNumber(event.target.value)} placeholder="e.g. 123 or 123/280" required /></label>
            <label>Setcode <span className="optional-label">OPTIONAL</span><input value={setCode} onChange={(event) => setSetCode(event.target.value)} placeholder="e.g. mkm" /></label>
            <label>Kaarttaal<select value={lang} onChange={(event) => setLang(event.target.value)}><option value="en">English</option><option value="nl">Nederlands</option><option value="de">Deutsch</option><option value="fr">Français</option><option value="it">Italiano</option><option value="es">Español</option><option value="ja">日本語</option><option value="pt">Português</option><option value="zhs">简体中文</option><option value="zht">繁體中文</option><option value="ko">한국어</option><option value="ru">Русский</option></select></label>
            <button className="primary-button full-button" disabled={searching || !cardName.trim() || !collectorNumber.trim()}>{searching ? 'Exacte printing zoeken…' : 'Zoek exacte uitgave'} <ArrowRight size={17} /></button>
          </form>
        </>}
        {error && <div className="inline-error">{error}</div>}
        {ocrText && <details className="ocr-details"><summary>OCR-herkenning bekijken ({scanStep === 1 ? 'kaartnaam' : 'set / nummer'})</summary><pre>{ocrText}</pre></details>}
        {matches.length > 0 && <div className="match-results"><div className="result-label">{matches.length} UITGAVE{matches.length === 1 ? '' : 'N'} GEVONDEN — KIES DE JUISTE</div>
          {matches.map((card) => <button key={card.id} className={`printing-option ${selected?.id === card.id ? 'chosen' : ''}`} onClick={() => void chooseCard(card)} type="button"><img src={card.image_small || ''} alt="" /><span className="printing-meta"><b>{card.set_name}</b><small>{card.set_code.toUpperCase()} · #{card.collector_number} · {card.lang.toUpperCase()}</small></span><span className="printing-price">{euro(priceFor(card, finish))}</span>{selected?.id === card.id ? <Check size={16} /> : <ArrowRight size={15} />}</button>)}
        </div>}
      </div>
    </div>
    {chosen && <div className="selected-printing-panel"><div className="selected-image">{(chosen.image_normal || chosen.image_small) && <img src={chosen.image_normal || chosen.image_small || ''} alt={chosen.name} />}</div><div className="selected-content"><span className="eyebrow">03 / ADD TO SCAN ROW</span><h3>{chosen.name}</h3><p>{chosen.mana_cost || 'No mana cost'} · {chosen.type_line || ''}</p><p>{chosen.set_name} · #{chosen.collector_number} · {chosen.lang.toUpperCase()}</p>{chosen.oracle_text && <div className="oracle-preview">{chosen.oracle_text}</div>}<div className="selected-price"><span>SCRYFALL PRICE REFERENCE</span><strong>{euro(priceFor(chosen, finish))}</strong>{chosen.prices_live && <small>API refreshed</small>}</div><div className="finish-picker"><span>Finish</span>{availableFinishes.map((item) => <button key={item} className={finish === item ? 'finish-choice active' : 'finish-choice'} onClick={() => setFinish(item as Finish)}>{item}</button>)}</div><button className="primary-button add-card-button" onClick={queueChosenCard}><Plus size={17} /> Add to scan row</button></div></div>}
    <div className="scan-queue-panel">
      <div className="scan-queue-heading"><div><span className="eyebrow">04 / REVIEW BEFORE SAVING</span><h3>Scan row <span>{scanQueue.length} {scanQueue.length === 1 ? 'card' : 'cards'}</span></h3></div><div className="scan-queue-actions"><button className="text-action" onClick={() => setScanQueue([])} disabled={!scanQueue.length || savingQueue}>Clear row</button><button className="primary-button" onClick={() => void commitQueue()} disabled={!scanQueue.length || savingQueue}>{savingQueue ? 'Adding…' : `Add ${scanQueue.length || ''} to collection`} <Check size={16} /></button></div></div>
      {scanQueue.length ? <div className="scan-queue-strip">{scanQueue.map((item, index) => <article className="scan-queue-card" key={item.key}><span className="scan-queue-index">{index + 1}</span><img src={item.card.image_small || item.card.image_normal || ''} alt={item.card.name} /><div className="scan-queue-meta"><b title={item.card.name}>{item.card.name}</b><small>{item.card.set_code.toUpperCase()} · #{item.card.collector_number}</small><small>{item.finish} · {euro(priceFor(item.card, item.finish))}</small></div><button className="queue-remove" onClick={() => setScanQueue((current) => current.filter((entry) => entry.key !== item.key))} aria-label={`Verwijder ${item.card.name} uit scanrij`}><X size={14} /></button></article>)}</div> : <div className="scan-queue-empty"><Layers3 size={18} /><span>Scan kaart voor kaart. Elke herkende printing verschijnt hier; controleer de hele rij en voeg alles in één keer toe.</span></div>}
    </div>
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
