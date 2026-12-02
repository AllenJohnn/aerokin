import React, { useEffect, useRef } from 'react';
import { Slider } from '../ui/Slider';
import { triggerHaptic } from '../../utils/haptics';
import { SpeakerHigh, SpeakerSlash, CornersOut, Minus, Plus } from '@phosphor-icons/react';

export interface MediaSettingsProps {
  volume: number;
  volumeStep?: number;
  muted: boolean;
  seekMethod: 'auto' | 'keys';
  onVolumeChange: (level: number) => void;
  onToggleMute: () => void;
  onToggleFullscreen: () => void;
  onOpenSettingsDrawer?: () => void;
}

export const MediaSettings: React.FC<MediaSettingsProps> = ({
  volume,
  volumeStep = 5,
  muted,
  seekMethod,
  onVolumeChange,
  onToggleMute,
  onToggleFullscreen,
  onOpenSettingsDrawer,
}) => {
  const stepAmount = Math.max(1, Math.min(25, Math.round(volumeStep) || 5));
  const normalizedVolume = Math.max(
    0,
    Math.min(100, Number.isFinite(volume) ? Math.round(volume) : 0)
  );
  const currentVolume = muted ? 0 : normalizedVolume;

  const latestVolumeRef = useRef<number>(currentVolume);
  latestVolumeRef.current = currentVolume;

  const holdTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const holdIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const pointerHandledRef = useRef<boolean>(false);

  const stopHoldRepeat = () => {
    if (holdTimeoutRef.current) {
      clearTimeout(holdTimeoutRef.current);
      holdTimeoutRef.current = null;
    }
    if (holdIntervalRef.current) {
      clearInterval(holdIntervalRef.current);
      holdIntervalRef.current = null;
    }
  };

  useEffect(() => {
    return () => stopHoldRepeat();
  }, []);

  const stepVolume = (delta: number): boolean => {
    const next = Math.max(0, Math.min(100, latestVolumeRef.current + delta));
    if (next === latestVolumeRef.current) {
      return false;
    }
    latestVolumeRef.current = next;
    onVolumeChange(next);
    return true;
  };

  const handleHoldStart = (delta: number, e: React.PointerEvent<HTMLButtonElement>) => {
    if (e.button !== 0) return;
    stopHoldRepeat();
    pointerHandledRef.current = true;
    if (!stepVolume(delta)) return;

    holdTimeoutRef.current = setTimeout(() => {
      holdIntervalRef.current = setInterval(() => {
        if (!stepVolume(delta)) {
          stopHoldRepeat();
        }
      }, 110);
    }, 380);
  };

  const handleStepClick = (delta: number) => {
    if (pointerHandledRef.current) {
      pointerHandledRef.current = false;
      return;
    }
    stepVolume(delta);
  };

  return (
    <div className="w-full rounded-2xl bg-surface border border-border p-4 shadow-sm flex flex-col gap-3">
      {/* Master Volume Row */}
      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={() => {
            triggerHaptic('medium');
            onToggleMute();
          }}
          className={`p-2 rounded-xl border transition-colors min-h-[44px] min-w-[44px] flex items-center justify-center cursor-pointer shrink-0 ${
            muted
              ? 'border-optic-red text-optic-red bg-raised'
              : 'border-border text-muted-foreground hover:text-foreground bg-raised'
          }`}
          aria-label={muted ? 'Unmute volume' : 'Mute volume'}
          title={muted ? 'Unmute' : 'Mute'}
        >
          {muted ? <SpeakerSlash size={20} /> : <SpeakerHigh size={20} />}
        </button>

        <div className="flex-1 min-w-0 flex items-center gap-2">
          <button
            type="button"
            disabled={currentVolume <= 0}
            onPointerDown={(e) => handleHoldStart(-stepAmount, e)}
            onPointerUp={stopHoldRepeat}
            onPointerLeave={stopHoldRepeat}
            onPointerCancel={stopHoldRepeat}
            onClick={() => handleStepClick(-stepAmount)}
            className={`h-11 w-11 min-h-[44px] min-w-[44px] rounded-xl border border-border bg-raised text-muted-foreground flex items-center justify-center transition-colors shrink-0 ${
              currentVolume <= 0
                ? 'opacity-30 cursor-not-allowed'
                : 'hover:bg-border hover:text-foreground active:scale-[0.96] cursor-pointer'
            }`}
            aria-label={`Decrease volume by ${stepAmount}%`}
            title={`Volume -${stepAmount}% (hold to repeat)`}
          >
            <Minus size={16} weight="bold" />
          </button>

          <Slider
            value={[currentVolume]}
            max={100}
            step={1}
            onValueChange={([val]) => onVolumeChange(val)}
            aria-label="Master volume level"
            className="flex-1 min-w-0"
          />

          <button
            type="button"
            disabled={currentVolume >= 100}
            onPointerDown={(e) => handleHoldStart(stepAmount, e)}
            onPointerUp={stopHoldRepeat}
            onPointerLeave={stopHoldRepeat}
            onPointerCancel={stopHoldRepeat}
            onClick={() => handleStepClick(stepAmount)}
            className={`h-11 w-11 min-h-[44px] min-w-[44px] rounded-xl border border-border bg-raised text-muted-foreground flex items-center justify-center transition-colors shrink-0 ${
              currentVolume >= 100
                ? 'opacity-30 cursor-not-allowed'
                : 'hover:bg-border hover:text-foreground active:scale-[0.96] cursor-pointer'
            }`}
            aria-label={`Increase volume by ${stepAmount}%`}
            title={`Volume +${stepAmount}% (hold to repeat)`}
          >
            <Plus size={16} weight="bold" />
          </button>

          <span className="font-mono text-xs tabular-nums text-foreground w-9 text-right shrink-0">
            {`${currentVolume}%`}
          </span>
        </div>
      </div>

      {/* Footer controls: Seek method badge & Quiet fullscreen */}
      <div className="pt-2 border-t border-border flex items-center justify-between text-xs">
        <button
          onClick={onOpenSettingsDrawer}
          className="text-muted-foreground hover:text-foreground flex items-center gap-1.5 transition-colors cursor-pointer"
          title="Configure media seek method in settings"
        >
          <span className="text-[11px] text-muted-foreground/70 uppercase tracking-wider">
            Method:
          </span>
          <span className="font-mono font-medium text-foreground uppercase">
            {seekMethod === 'auto' ? 'Auto (SMTC)' : 'App Keys'}
          </span>
        </button>

        <button
          onClick={() => {
            triggerHaptic('medium');
            onToggleFullscreen();
          }}
          className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl border border-border bg-raised hover:bg-border text-xs text-muted-foreground hover:text-foreground transition-colors active:scale-[0.97] min-h-[40px] cursor-pointer"
          aria-label="Toggle fullscreen"
          title="Toggle Fullscreen (F)"
        >
          <CornersOut size={16} />
          <span>Fullscreen</span>
        </button>
      </div>
    </div>
  );
};
