/** 掌握依据的几行事实：左边一列说是什么，右边写实际情况。知识点页和考纲对照共用这一种写法。 */
export function EvidenceRows({ rows, none }: { rows: { label: string; value: string }[]; none: string }) {
  if (rows.length === 0) return <p className="mt-1 text-xs leading-5 text-[var(--text-muted)]">{none}</p>;
  return (
    <dl className="mt-1 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-0.5 text-xs leading-5 tabular-nums">
      {rows.map((row) => (
        <div key={row.label} className="contents">
          <dt className="text-[var(--text-faint)]">{row.label}</dt>
          <dd className="min-w-0 break-words text-[var(--text-muted)]">{row.value}</dd>
        </div>
      ))}
    </dl>
  );
}
