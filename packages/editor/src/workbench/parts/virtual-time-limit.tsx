import type { TimePs } from '@mica-js/core';

export interface VirtualTimeLimitProps {
  readonly maxVirtualTimePs: TimePs;
  readonly phase: 'normal' | 'near' | 'reached';
}

function duration(ps: TimePs): string {
  if (ps >= 1e12) return `${ps / 1e12} s`;
  if (ps >= 1e9) return `${ps / 1e9} ms`;
  if (ps >= 1e6) return `${ps / 1e6} µs`;
  if (ps >= 1e3) return `${ps / 1e3} ns`;
  return `${ps} ps`;
}

export function VirtualTimeLimit({ maxVirtualTimePs, phase }: VirtualTimeLimitProps) {
  const label = phase === 'reached' ? '已达上限' : phase === 'near' ? '临近上限' : '上限';
  return (
    <span
      role="status"
      title={`仿真时间上限：${maxVirtualTimePs} ps`}
      style={{
        whiteSpace: 'nowrap',
        paddingInline: 6,
        fontSize: 12,
        fontWeight: phase === 'normal' ? 400 : 600,
      }}
    >
      {label} {duration(maxVirtualTimePs)}
    </span>
  );
}
