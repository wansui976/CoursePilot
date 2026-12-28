import { formatMs } from "@/lib/time";

/** 没有依据的时间：不带底色、不能点，和正文区分得开，但不当成警告。 */
export function PlainTimestamp({ ms, reason }: { ms: number; reason: string }) {
  return (
    <span
      title={reason}
      className="ca-ts-plain mx-0.5 [font-family:var(--font-mono)] text-[0.82em] tabular-nums text-[var(--text-muted)]"
    >
      {formatMs(ms)}
    </span>
  );
}
