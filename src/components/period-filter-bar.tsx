import { PERIOD_PRESETS, type PeriodPreset } from "@/lib/period";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";

export interface PeriodFilterBarProps {
  startInput: string;
  endInput: string;
  dateError: string | null;
  activePreset: PeriodPreset | null;
  onStartChange: (next: string) => void;
  onEndChange: (next: string) => void;
  onApplyPreset: (preset: PeriodPreset) => void;
  onRestoreValid?: () => void;
  variant?: "workbench" | "toolbar";
  className?: string;
}

export function PeriodFilterBar({
  startInput,
  endInput,
  dateError,
  activePreset,
  onStartChange,
  onEndChange,
  onApplyPreset,
  onRestoreValid,
  variant = "workbench",
  className,
}: PeriodFilterBarProps) {
  if (variant === "workbench") {
    return (
      <div className={cn("flex flex-col items-end gap-2", className)}>
        <div className="inline-flex flex-wrap items-center justify-end gap-1 rounded-xl border border-border/80 bg-card p-1 shadow-[0_1px_2px_rgba(15,23,42,0.03)]">
          {PERIOD_PRESETS.map((preset) => (
            <button
              key={preset.id}
              type="button"
              aria-label={preset.label}
              aria-pressed={activePreset === preset.id}
              className={cn(
                "!border-transparent !px-2.5 !py-1 !text-xs !shadow-none !rounded-lg",
                activePreset === preset.id
                  ? "primary"
                  : "!bg-transparent !text-muted-foreground hover:!bg-muted/70 hover:!text-foreground",
              )}
              onClick={() => onApplyPreset(preset.id)}
            >
              {preset.label}
            </button>
          ))}
        </div>
        <div className="tools items-center">
          <label className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
            <span>De</span>
            <input
              type="date"
              aria-label="Data inicial"
              value={startInput}
              onChange={(e) => onStartChange(e.target.value)}
            />
          </label>
          <label className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
            <span>Até</span>
            <input
              type="date"
              aria-label="Data final"
              value={endInput}
              onChange={(e) => onEndChange(e.target.value)}
            />
          </label>
        </div>
        {dateError && (
          <div className="flex flex-wrap items-center justify-end gap-2">
            <p role="alert" className="text-xs font-medium text-destructive">
              {dateError}
            </p>
            {onRestoreValid && (
              <button type="button" className="text-xs px-2 py-0.5" onClick={onRestoreValid}>
                Restaurar válido
              </button>
            )}
          </div>
        )}
      </div>
    );
  }

  return (
    <div className={cn("flex flex-col gap-1.5", className)}>
      <div className="flex flex-wrap items-center gap-1.5">
        <div className="flex flex-wrap items-center gap-1">
          {PERIOD_PRESETS.map((preset) => (
            <Button
              key={preset.id}
              type="button"
              size="sm"
              variant={activePreset === preset.id ? "default" : "outline"}
              className="h-8 px-2 text-xs"
              aria-label={preset.label}
              aria-pressed={activePreset === preset.id}
              onClick={() => onApplyPreset(preset.id)}
            >
              {preset.label}
            </Button>
          ))}
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <Input
            type="date"
            value={startInput}
            onChange={(e) => onStartChange(e.target.value)}
            className="h-8 w-[140px]"
            aria-label="Data inicial"
          />
          <Input
            type="date"
            value={endInput}
            onChange={(e) => onEndChange(e.target.value)}
            className="h-8 w-[140px]"
            aria-label="Data final"
          />
        </div>
      </div>
      {dateError && (
        <div className="flex flex-wrap items-center gap-2">
          <p role="alert" className="text-xs font-medium text-destructive">
            {dateError}
          </p>
          {onRestoreValid && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-6 px-2 text-xs"
              onClick={onRestoreValid}
            >
              Restaurar válido
            </Button>
          )}
        </div>
      )}
    </div>
  );
}
