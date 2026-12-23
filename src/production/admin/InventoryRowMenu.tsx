import { useEffect, useRef, useState, type CSSProperties, type KeyboardEvent } from 'react';
import { Link } from 'react-router-dom';
import { MoreHorizontal } from 'lucide-react';

export type RowMenuItem = { label: string; to?: string; onSelect?: () => void };

/** A compact "⋯" menu for the rarer per-row actions. It is fixed-positioned so the table's
 * scroll container never clips it, and closes on outside click, Escape, scroll or resize. */
export function RowMenu({ label, items }: { label: string; items: RowMenuItem[] }) {
  const [position, setPosition] = useState<CSSProperties | null>(null);
  const button = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const open = position !== null;

  useEffect(() => {
    if (!open) return;
    menu.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
    const close = () => setPosition(null);
    const outside = (event: MouseEvent) => {
      const target = event.target as Node;
      if (!menu.current?.contains(target) && !button.current?.contains(target)) close();
    };
    document.addEventListener('mousedown', outside);
    window.addEventListener('scroll', close, true);
    window.addEventListener('resize', close);
    return () => {
      document.removeEventListener('mousedown', outside);
      window.removeEventListener('scroll', close, true);
      window.removeEventListener('resize', close);
    };
  }, [open]);

  if (!items.length) return null;

  function toggle() {
    if (open) return setPosition(null);
    const rect = button.current!.getBoundingClientRect();
    const right = Math.max(8, window.innerWidth - rect.right);
    const flip = rect.bottom + 48 * items.length + 16 > window.innerHeight;
    setPosition(
      flip ? { right, bottom: window.innerHeight - rect.top + 4 } : { right, top: rect.bottom + 4 },
    );
  }

  function keys(event: KeyboardEvent<HTMLDivElement>) {
    const all = [...(menu.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])];
    const index = all.indexOf(document.activeElement as HTMLElement);
    if (event.key === 'Escape' || event.key === 'Tab') {
      event.preventDefault();
      setPosition(null);
      button.current?.focus();
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const step = event.key === 'ArrowDown' ? 1 : -1;
      all[(index + step + all.length) % all.length]?.focus();
    }
  }

  return (
    <>
      <button
        ref={button}
        type="button"
        className="icon-btn inv-icon-btn"
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={open}
        title="More actions"
        onClick={toggle}
      >
        <MoreHorizontal size={16} />
      </button>
      {open && (
        <div
          ref={menu}
          role="menu"
          aria-label={label}
          className="inv-menu"
          style={position}
          onKeyDown={keys}
        >
          {items.map((item) =>
            item.to ? (
              <Link key={item.label} role="menuitem" to={item.to} onClick={() => setPosition(null)}>
                {item.label}
              </Link>
            ) : (
              <button
                key={item.label}
                type="button"
                role="menuitem"
                onClick={() => {
                  setPosition(null);
                  item.onSelect?.();
                }}
              >
                {item.label}
              </button>
            ),
          )}
        </div>
      )}
    </>
  );
}
