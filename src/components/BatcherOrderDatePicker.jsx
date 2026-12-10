import React from 'react';
import { Calendar, RefreshCw } from 'lucide-react';

export default function BatcherOrderDatePicker({ date, onChange, loading, disabled }) {
  return (
    <div className="flex flex-wrap items-center gap-2 ml-1 text-xs text-white">
      <label className="flex items-center gap-2 bg-slate-700 rounded px-2 py-1">
        <Calendar className="w-3.5 h-3.5 text-blue-400" aria-hidden="true" />
        <span>Order date (Pacific)</span>
        <input type="date" aria-label="Order date (Pacific)" value={date || ''}
          onChange={event => onChange(event.target.value)} disabled={disabled}
          className="bg-slate-700 text-white rounded px-1 py-1 [color-scheme:dark]" />
      </label>
      <button type="button" onClick={() => onChange(date)} disabled={!date || loading || disabled}
        className="flex items-center gap-1 px-2 py-2 bg-slate-700 rounded disabled:opacity-40"
        aria-label="Reload selected order date" title="Reload this day's paid orders">
        <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} aria-hidden="true" />
        Reload day
      </button>
    </div>
  );
}
