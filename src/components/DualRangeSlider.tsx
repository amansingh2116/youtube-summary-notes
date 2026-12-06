import React from 'react';

interface DualRangeSliderProps {
  label: string;
  min: number;
  max: number;
  step?: number;
  value: [number, number];
  onChange: (next: [number, number]) => void;
  formatValue?: (val: number) => string;
  disabled?: boolean;
  helpText?: string;
}

export const DualRangeSlider: React.FC<DualRangeSliderProps> = ({
  label,
  min,
  max,
  step = 1,
  value,
  onChange,
  formatValue = (v) => String(v),
  disabled = false,
  helpText,
}) => {
  const safeMax = max > min ? max : min + 1;
  const low = Math.max(min, Math.min(value[0], value[1]));
  const high = Math.min(safeMax, Math.max(value[0], value[1]));

  const leftPct = ((low - min) / (safeMax - min)) * 100;
  const rightPct = ((high - min) / (safeMax - min)) * 100;

  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between gap-2 text-[11px] font-mono">
        <span className={disabled ? 'text-text-dim/60' : 'text-text-main'}>{label}</span>
        <span className={disabled ? 'text-text-dim/60' : 'text-accent font-semibold'}>
          {formatValue(low)} — {formatValue(high)}
        </span>
      </div>

      <div className="relative h-6 flex items-center select-none">
        {/* Track Background */}
        <div className="w-full h-1.5 bg-bg border border-border rounded-full relative overflow-hidden">
          <div
            className={`absolute top-0 bottom-0 rounded-full ${
              disabled ? 'bg-border/60' : 'bg-accent/70'
            }`}
            style={{
              left: `${Math.max(0, Math.min(100, leftPct))}%`,
              width: `${Math.max(0, Math.min(100, rightPct - leftPct))}%`,
            }}
          />
        </div>

        {/* Lower Handle */}
        <input
          type="range"
          min={min}
          max={safeMax}
          step={step}
          value={low}
          disabled={disabled}
          aria-label={`${label} minimum`}
          onChange={(e) => {
            const nextLow = Math.min(Number(e.target.value), high);
            onChange([nextLow, high]);
          }}
          className="dual-range-input absolute inset-0 w-full h-full m-0"
          style={{ zIndex: low > safeMax - (safeMax - min) * 0.1 ? 4 : 3 }}
        />

        {/* Upper Handle */}
        <input
          type="range"
          min={min}
          max={safeMax}
          step={step}
          value={high}
          disabled={disabled}
          aria-label={`${label} maximum`}
          onChange={(e) => {
            const nextHigh = Math.max(Number(e.target.value), low);
            onChange([low, nextHigh]);
          }}
          className="dual-range-input absolute inset-0 w-full h-full m-0"
          style={{ zIndex: 3 }}
        />
      </div>

      {helpText && <p className="text-[10px] text-text-dim leading-snug">{helpText}</p>}
    </div>
  );
};
