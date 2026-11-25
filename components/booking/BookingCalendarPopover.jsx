'use client';

import { useEffect, useMemo, useRef, useState } from 'react';

const WEEKDAYS = ['Su', 'Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa'];
const MONTHS = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

function parseIsoDate(iso) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(iso || ''))) return null;
  const [y, m, d] = iso.split('-').map(Number);
  return { year: y, month: m - 1, day: d };
}

function toIsoDate(year, monthIndex, day) {
  return `${String(year).padStart(4, '0')}-${String(monthIndex + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

export default function BookingCalendarPopover({
  id = 'booking-date',
  value,
  min,
  disabled = false,
  onChange,
  inputClassName = 'min-h-10 cursor-pointer rounded-lg border border-white/10 bg-gray-900 px-3 text-sm text-white',
}) {
  const containerRef = useRef(null);
  const [open, setOpen] = useState(false);

  const initialAnchor = useMemo(() => {
    const parsed = parseIsoDate(value) || parseIsoDate(min);
    if (parsed) return { year: parsed.year, month: parsed.month };
    const now = new Date();
    return { year: now.getFullYear(), month: now.getMonth() };
  }, [value, min]);

  const [viewYear, setViewYear] = useState(initialAnchor.year);
  const [viewMonth, setViewMonth] = useState(initialAnchor.month);

  useEffect(() => {
    if (!open) return undefined;
    const handleOutside = (event) => {
      if (containerRef.current && !containerRef.current.contains(event.target)) {
        setOpen(false);
      }
    };
    const handleEscape = (event) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', handleOutside);
    document.addEventListener('keydown', handleEscape);
    return () => {
      document.removeEventListener('mousedown', handleOutside);
      document.removeEventListener('keydown', handleEscape);
    };
  }, [open]);

  const openCalendar = () => {
    if (disabled) return;
    const anchor = parseIsoDate(value) || parseIsoDate(min);
    if (anchor) {
      setViewYear(anchor.year);
      setViewMonth(anchor.month);
    }
    setOpen((prev) => !prev);
  };

  const days = useMemo(() => {
    const firstWeekday = new Date(viewYear, viewMonth, 1).getDay();
    const daysInMonth = new Date(viewYear, viewMonth + 1, 0).getDate();
    const cells = [];
    for (let i = 0; i < firstWeekday; i += 1) cells.push(null);
    for (let day = 1; day <= daysInMonth; day += 1) {
      const iso = toIsoDate(viewYear, viewMonth, day);
      cells.push({
        day,
        iso,
        disabled: Boolean(min && iso < min),
        selected: iso === value,
        isToday: iso === min,
      });
    }
    return cells;
  }, [viewYear, viewMonth, min, value]);

  const minParsed = parseIsoDate(min);
  const canGoPrev = !minParsed || viewYear > minParsed.year || (viewYear === minParsed.year && viewMonth > minParsed.month);

  const stepMonth = (delta) => {
    const next = new Date(viewYear, viewMonth + delta, 1);
    setViewYear(next.getFullYear());
    setViewMonth(next.getMonth());
  };

  return (
    <div ref={containerRef} className="relative inline-block">
      <input
        id={id}
        type="date"
        min={min}
        value={value}
        disabled={disabled}
        style={{ colorScheme: 'dark' }}
        onClick={(event) => {
          event.preventDefault();
          openCalendar();
        }}
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            openCalendar();
          }
        }}
        onChange={(event) => {
          onChange(event.target.value);
          setOpen(false);
        }}
        className={inputClassName}
        aria-haspopup="dialog"
      />

      {open && (
        <div
          role="dialog"
          aria-label="Choose booking date"
          className="absolute left-0 top-full z-50 mt-2 w-72 rounded-2xl border border-white/15 bg-gray-950 p-4 shadow-2xl shadow-black/80"
        >
          <div className="mb-3 flex items-center justify-between">
            <button
              type="button"
              disabled={!canGoPrev}
              onClick={() => stepMonth(-1)}
              aria-label="Previous month"
              className="flex h-8 w-8 items-center justify-center rounded-lg border border-white/10 text-sm font-bold text-gray-200 transition hover:border-yellow-300/60 hover:text-yellow-300 disabled:cursor-not-allowed disabled:opacity-30"
            >
              ‹
            </button>
            <span className="text-xs font-black uppercase tracking-widest text-white">
              {MONTHS[viewMonth]} {viewYear}
            </span>
            <button
              type="button"
              onClick={() => stepMonth(1)}
              aria-label="Next month"
              className="flex h-8 w-8 items-center justify-center rounded-lg border border-white/10 text-sm font-bold text-gray-200 transition hover:border-yellow-300/60 hover:text-yellow-300"
            >
              ›
            </button>
          </div>

          <div className="mb-1 grid grid-cols-7 text-center text-[10px] font-bold uppercase tracking-wider text-gray-500">
            {WEEKDAYS.map((weekday) => (
              <span key={weekday} className="py-1">{weekday}</span>
            ))}
          </div>

          <div className="grid grid-cols-7 gap-1">
            {days.map((cell, index) => {
              if (!cell) return <span key={`empty-${index}`} />;
              return (
                <button
                  key={cell.iso}
                  type="button"
                  disabled={cell.disabled}
                  onClick={() => {
                    onChange(cell.iso);
                    setOpen(false);
                  }}
                  aria-label={cell.iso}
                  aria-pressed={cell.selected}
                  className={`flex h-9 w-9 items-center justify-center rounded-lg text-xs font-bold transition ${
                    cell.selected
                      ? 'bg-yellow-300 text-gray-950 shadow-sm'
                      : cell.disabled
                        ? 'cursor-not-allowed text-gray-700'
                        : cell.isToday
                          ? 'border border-green-500/60 bg-green-950/50 text-green-300 hover:bg-yellow-300 hover:text-gray-950'
                          : 'text-gray-200 hover:bg-white/10 hover:text-white'
                  }`}
                >
                  {cell.day}
                </button>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
