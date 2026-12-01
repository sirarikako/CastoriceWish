import { useId, useLayoutEffect, useRef, useState } from 'react';
import { Check, ChevronDown } from 'lucide-react';
import './select.css';

type Option = { value: string; label: string };

export default function Select({ label, value, options, onChange, disabled = false, searchable = false }: {
  label: string; value: string; options: Option[]; onChange: (value: string) => void; disabled?: boolean; searchable?: boolean;
}) {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const [query, setQuery] = useState('');
  const visible = options.filter(option => !searchable || option.label.toLocaleLowerCase().includes(query.toLocaleLowerCase()));
  const choices = searchable ? visible : options;
  const selected = Math.max(0, options.findIndex(option => option.value === value));
  const expand = () => { setQuery(''); setActive(searchable ? 0 : selected); setOpen(true); };
  const choose = (index: number) => { if (!choices[index]) return; onChange(choices[index].value); setOpen(false); trigger.current?.focus(); };

  useLayoutEffect(() => {
    if (!open || !trigger.current || !menu.current) return;
    const popup = menu.current;
    // The top layer avoids clipping inside scrollable panels and record cards.
    popup.style.removeProperty('width');
    popup.style.removeProperty('max-height');
    popup.showPopover();
    const bounds = trigger.current.getBoundingClientRect();
    const width = Math.min(Math.max(bounds.width, popup.getBoundingClientRect().width, 148), innerWidth - 16);
    const below = innerHeight - bounds.bottom - 14;
    const above = bounds.top - 14;
    const upward = below < Math.min(popup.scrollHeight, 260) && above > below;
    popup.style.width = `${width}px`;
    popup.style.maxHeight = `${Math.max(40, Math.min(260, upward ? above : below))}px`;
    popup.style.left = `${Math.max(8, Math.min(bounds.left, innerWidth - width - 8))}px`;
    popup.style.top = `${upward ? bounds.top - popup.offsetHeight - 6 : bounds.bottom + 6}px`;
    const dismiss = (event: PointerEvent) => {
      if (!popup.contains(event.target as Node) && !trigger.current?.contains(event.target as Node)) setOpen(false);
    };
    const reposition = (event: Event) => { if (!(event.target instanceof Node) || !popup.contains(event.target)) setOpen(false); };
    document.addEventListener('pointerdown', dismiss);
    window.addEventListener('resize', reposition);
    window.addEventListener('scroll', reposition, true);
    return () => {
      popup.hidePopover();
      document.removeEventListener('pointerdown', dismiss);
      window.removeEventListener('resize', reposition);
      window.removeEventListener('scroll', reposition, true);
    };
  }, [open]);

  useLayoutEffect(() => {
    if (open) menu.current?.querySelectorAll('[role=option]')[active]?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [open, active, query]);

  return <div className="custom-select">
    <button ref={trigger} type="button" disabled={disabled} className="select-trigger" role="combobox" aria-label={label}
      aria-expanded={open} aria-controls={id} aria-haspopup="listbox"
      aria-activedescendant={open ? `${id}-${active}` : undefined}
      onBlur={event => { if (!menu.current?.contains(event.relatedTarget)) setOpen(false); }} onClick={() => open ? setOpen(false) : expand()}
      onKeyDown={event => {
        if (event.key === 'Escape' && open) { event.preventDefault(); event.stopPropagation(); setOpen(false); }
        else if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
          event.preventDefault();
          if (!open) { expand(); return; }
          setActive(index => event.key === 'Home' ? 0 : event.key === 'End' ? choices.length - 1 : (index + (event.key === 'ArrowDown' ? 1 : -1) + choices.length) % choices.length);
        } else if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          if (open) choose(active); else expand();
        } else if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
          const match = options.findIndex(option => option.label.toLocaleLowerCase().startsWith(event.key.toLocaleLowerCase()));
          if (match >= 0) { event.preventDefault(); setActive(match); setOpen(true); }
        }
      }}><span>{options[selected]?.label}</span><ChevronDown size={14} aria-hidden="true" /></button>
    <div ref={menu} popover="manual" className="select-menu"
      onPointerDown={event => { if (!(event.target instanceof HTMLInputElement)) event.preventDefault(); }}>
      {searchable && <input className="select-search" aria-label={`搜索${label}`} placeholder="输入名称或 ID 搜索" value={query}
        onChange={event => { setQuery(event.target.value); setActive(0); }}
        onBlur={event => { if (!menu.current?.contains(event.relatedTarget) && event.relatedTarget !== trigger.current) setOpen(false); }}
        onKeyDown={event => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); setOpen(false); trigger.current?.focus(); } else if (event.key === 'Enter') { event.preventDefault(); choose(active); } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') { event.preventDefault(); setActive(index => Math.max(0, Math.min(choices.length - 1, index + (event.key === 'ArrowDown' ? 1 : -1)))); } }} />}
      <div id={id} className="select-options" role="listbox" aria-label={label}>
      {choices.map((option, index) => <div key={option.value} id={`${id}-${index}`} role="option"
        aria-selected={option.value === value} className={`select-option ${active === index ? 'is-active' : ''}`}
        onPointerMove={() => setActive(index)} onClick={event => { event.preventDefault(); event.stopPropagation(); choose(index); }}>
        <span>{option.label}</span>{option.value === value && <Check size={14} aria-hidden="true" />}
      </div>)}
      {!choices.length && <div className="select-empty">没有匹配的物品</div>}
      </div>
    </div>
  </div>;
}
