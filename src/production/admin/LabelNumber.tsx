import { useState } from 'react';

// Keep incomplete input such as "1." or an empty selection local. Never put an
// invalid dimension in the canvas, the sheet pagination loop or local storage.
export function LabelNumber({
  value,
  min = 0,
  max = 300,
  whole = false,
  label,
  onValue,
}: {
  value: number;
  min?: number;
  max?: number;
  whole?: boolean;
  label?: string;
  onValue: (next: number) => void;
}) {
  const [typing, setTyping] = useState<string | null>(null);
  const commit = (n: number) => {
    const next = Math.min(max, Math.max(min, whole ? Math.floor(n) : Math.round(n * 10) / 10));
    if (next !== value) onValue(next);
  };
  return (
    <input
      aria-label={label}
      inputMode={whole ? 'numeric' : 'decimal'}
      value={typing ?? String(value)}
      onFocus={(e) => e.currentTarget.select()}
      onChange={(e) => {
        const raw = e.target.value.replace(',', '.');
        if (!(whole ? /^\d*$/ : /^\d*\.?\d*$/).test(raw)) return;
        setTyping(raw);
        if (raw && Number.isFinite(Number(raw))) commit(Number(raw));
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter') e.currentTarget.blur();
      }}
      onBlur={() => setTyping(null)}
    />
  );
}
