const DIGITS = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9] as const;

function RollingNumber({ prefix, value }: { prefix: string; value: number }) {
  const safeValue = Math.max(0, Math.trunc(value));
  const digits = String(safeValue).split("");
  return (
    <span className="inline-flex items-center leading-[1.2em]" aria-label={`${prefix}${safeValue}`}>
      <span aria-hidden="true" className="inline-block h-[1.2em] leading-[1.2em]">{prefix}</span>
      {digits.map((char, index) => {
        const digit = Number(char);
        // 按位权（个位=0、十位=1...）固定节点，位数增加时低位轨道继续平滑滚动。
        const place = digits.length - 1 - index;
        return (
          <span key={place} aria-hidden="true" className="inline-block h-[1.2em] overflow-hidden leading-[1.2em]">
            <span
              className="flex flex-col transition-transform duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] will-change-transform motion-reduce:transition-none"
              style={{ transform: `translateY(-${digit * 10}%)` }}
            >
              {DIGITS.map((item) => (
                <span key={item} className="block h-[1.2em] leading-[1.2em]">
                  {item}
                </span>
              ))}
            </span>
          </span>
        );
      })}
    </span>
  );
}

export function ChangeCounts({
  additions,
  deletions,
  colorOnHover = false,
  animated = false,
}: {
  additions: number;
  deletions: number;
  colorOnHover?: boolean;
  animated?: boolean;
}) {
  const addedClass = colorOnHover
    ? "text-current transition-colors motion-reduce:transition-none group-hover/change-counts:text-emerald-600 dark:group-hover/change-counts:text-emerald-400 group-focus-visible/change-counts:text-emerald-600 dark:group-focus-visible/change-counts:text-emerald-400"
    : "text-emerald-600 dark:text-emerald-400";
  const removedClass = colorOnHover
    ? "text-current transition-colors motion-reduce:transition-none group-hover/change-counts:text-rose-600 dark:group-hover/change-counts:text-rose-400 group-focus-visible/change-counts:text-rose-600 dark:group-focus-visible/change-counts:text-rose-400"
    : "text-rose-600 dark:text-rose-400";

  if (animated) {
    return (
      <span data-slot="change-counts" data-live="true" className="inline-flex shrink-0 items-baseline gap-1 font-mono text-[11px] tabular-nums">
        <span className={addedClass}><RollingNumber prefix="+" value={additions} /></span>
        <span className={removedClass}><RollingNumber prefix="−" value={deletions} /></span>
      </span>
    );
  }

  return (
    <span data-slot="change-counts" className="inline-flex shrink-0 items-baseline gap-1 font-mono text-[11px] tabular-nums">
      <span className={addedClass}>+{additions}</span>
      <span className={removedClass}>−{deletions}</span>
    </span>
  );
}
