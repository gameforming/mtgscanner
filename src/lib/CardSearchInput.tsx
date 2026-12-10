import { useEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import { Check, Clock3, Search, Sparkles } from 'lucide-react';
import { getCardSuggestions } from './api';
import { rankCardName } from './searchRank';

type Props = {
  value: string;
  onChange: (value: string) => void;
  onSubmit?: (value?: string) => void;
  placeholder?: string;
  className?: string;
  label?: string;
  autoFocus?: boolean;
};

export default function CardSearchInput({ value, onChange, onSubmit, placeholder = 'Zoek een Magic-kaart…', className = '', label, autoFocus }: Props) {
  const [suggestions, setSuggestions] = useState<string[]>([]);
  const [loading, setLoading] = useState(false);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const [recent, setRecent] = useState<string[]>([]);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    try { setRecent(JSON.parse(sessionStorage.getItem('mtg-search-recent') || '[]').slice(0, 5)); } catch { setRecent([]); }
  }, []);

  useEffect(() => {
    const term = value.trim();
    if (term.length < 2) { setSuggestions([]); setLoading(false); return; }
    let cancelled = false;
    const timer = window.setTimeout(async () => {
      setLoading(true);
      try {
        const names = await getCardSuggestions(term);
        if (!cancelled) {
          const ranked = names.map((name) => ({ name, score: rankCardName(name, term) }))
            .filter((item) => item.score >= 0)
            .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
          setSuggestions(ranked.slice(0, 8).map((item) => item.name));
          setActive(0);
        }
      } catch { if (!cancelled) setSuggestions([]); }
      finally { if (!cancelled) setLoading(false); }
    }, 240);
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [value]);

  const options = useMemo(() => suggestions.length ? suggestions : (value.trim().length < 2 ? recent : []), [suggestions, value, recent]);
  function choose(name: string) {
    onChange(name);
    setOpen(false);
    const next = [name, ...recent.filter((item) => item.toLowerCase() !== name.toLowerCase())].slice(0, 5);
    setRecent(next);
    try { sessionStorage.setItem('mtg-search-recent', JSON.stringify(next)); } catch { /* private browsing */ }
    onSubmit?.(name);
  }
  function handleKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === 'ArrowDown' && options.length) { event.preventDefault(); setOpen(true); setActive((current) => (current + 1) % options.length); }
    else if (event.key === 'ArrowUp' && options.length) { event.preventDefault(); setOpen(true); setActive((current) => (current - 1 + options.length) % options.length); }
    else if (event.key === 'Escape') setOpen(false);
    else if (event.key === 'Enter' && open && options[active]) { event.preventDefault(); choose(options[active]); }
    else if (event.key === 'Enter') { event.preventDefault(); setOpen(false); onSubmit?.(value); }
  }

  return <div className={`smart-search ${className}`} ref={rootRef}>
    {label && <span className="smart-search-label">{label}</span>}
    <div className="smart-search-field"><Search size={16} /><input autoFocus={autoFocus} value={value} onFocus={() => setOpen(true)} onChange={(event) => { onChange(event.target.value); setOpen(true); }} onKeyDown={handleKeyDown} placeholder={placeholder} autoComplete="off" role="combobox" aria-expanded={open && options.length > 0} aria-autocomplete="list" /><span className="smart-search-state">{loading ? <span className="smart-search-spinner" /> : value.trim().length >= 2 ? <Sparkles size={14} /> : null}</span></div>
    {open && options.length > 0 && <div className="smart-search-dropdown" role="listbox">
      <div className="smart-search-heading">{suggestions.length ? 'KAARTSUGGESTIES' : 'RECENT GEZOCHT'}{loading && <span> · zoeken…</span>}</div>
      {options.map((name, index) => <button type="button" role="option" aria-selected={index === active} key={`${name}-${index}`} className={`smart-search-option ${index === active ? 'active' : ''}`} onMouseEnter={() => setActive(index)} onMouseDown={(event) => event.preventDefault()} onClick={() => choose(name)}><span className="smart-search-option-icon">{suggestions.length ? <Sparkles size={14} /> : <Clock3 size={14} />}</span><span>{name}</span>{value.trim().toLowerCase() === name.toLowerCase() && <Check size={14} />}</button>)}
      <div className="smart-search-footer">Typfouten, gedeeltelijke namen en beginletters worden meegenomen</div>
    </div>}
  </div>;
}
