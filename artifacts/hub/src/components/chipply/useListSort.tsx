import { useState } from 'react';
import { ArrowDown, ArrowUp, ArrowUpDown } from 'lucide-react';

type Column<T> = { label: string; value: (row: T) => string | number | null | undefined; right?: boolean };
const collator = new Intl.Collator('en-US', { numeric: true, sensitivity: 'base' });

export function sortList<T>(rows: T[], column: Column<T>, descending: boolean) {
  const read = (row: T) => {
    const v = column.value(row);
    return v == null || v === '' || (typeof v === 'number' && !Number.isFinite(v)) ? null : v;
  };
  return [...rows].sort((a, b) => {
    const left = read(a), right = read(b);
    if (left === null || right === null) return Number(left === null) - Number(right === null);
    const order = typeof left === 'number' && typeof right === 'number'
      ? left - right : collator.compare(String(left), String(right));
    return descending ? -order : order;
  });
}

export function useListSort<T>(rows: T[], columns: Column<T>[]) {
  const [sort, setSort] = useState({ index: -1, desc: false });
  const toggle = (index: number) => setSort(prev => ({ index, desc: prev.index === index && !prev.desc }));
  const direction = sort.desc ? 'descending' : 'ascending';
  const Arrow = sort.desc ? ArrowDown : ArrowUp;
  const headers = columns.map(({label, right}, i) => {
    const active = sort.index === i;
    const Icon = active ? Arrow : ArrowUpDown;
    return <th key={label} scope="col" aria-sort={active ? direction : undefined} className="px-3 font-semibold">
      <button type="button" onClick={() => toggle(i)}
        className={`flex w-full items-center gap-1 py-3 hover:text-white text-left ${right ? 'justify-end' : ''} ${active ? 'text-emerald-300' : ''}`}>
        {label}<Icon aria-hidden size={13} className="shrink-0" />
      </button>
    </th>;
  });
  const controls = <div className="flex flex-wrap items-center gap-2 text-xs text-slate-300">
    <label className="flex items-center gap-2">Sort by
      <select value={sort.index} onChange={e => setSort({index: Number(e.target.value), desc: false})}
        className="max-w-[12rem] bg-slate-950 border border-slate-700 rounded-md p-2">
        <option value={-1}>Default order</option>
        {columns.map(({label}, i) => <option key={label} value={i}>{label}</option>)}
      </select>
    </label>
    {columns[sort.index] && <button type="button" onClick={() => toggle(sort.index)} aria-label={`Sort ${sort.desc ? 'ascending' : 'descending'}`} className="inline-flex items-center gap-1 p-2 rounded-md border border-slate-700 hover:border-emerald-500"><Arrow size={16}/><span className="hidden sm:inline">{sort.desc ? "Descending" : "Ascending"}</span></button>}
  </div>;
  const mobile = <div className="md:hidden p-3">{controls}</div>;
  return { sorted: columns[sort.index] ? sortList(rows, columns[sort.index], sort.desc) : rows, headers, mobile, controls };
}
