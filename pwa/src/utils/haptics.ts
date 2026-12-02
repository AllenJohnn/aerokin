/**
 * Tactile & Detent Haptics for iOS Safari & Android
 * Uses navigator.vibrate when available with fallback to iOS switch tap trick.
 */

let hapticElement: HTMLInputElement | null = null;

const BASE_DURATIONS: Record<'detent' | 'light' | 'medium' | 'heavy', number> = {
  detent: 6,
  light: 10,
  medium: 18,
  heavy: 28,
};

const INTENSITY_SCALE: Record<'light' | 'medium' | 'heavy', number> = {
  light: 1,
  medium: 1.4,
  heavy: 2,
};

function getHapticSettings(): { enabled: boolean; intensity: 'light' | 'medium' | 'heavy' } {
  try {
    if (typeof localStorage === 'undefined') {
      return { enabled: true, intensity: 'light' };
    }
    const enabled = localStorage.getItem('aerokin_haptics_enabled') !== 'false';
    const rawIntensity = localStorage.getItem('aerokin_haptics_intensity');
    const intensity =
      rawIntensity === 'medium' || rawIntensity === 'heavy' ? rawIntensity : 'light';
    return { enabled, intensity };
  } catch {
    return { enabled: true, intensity: 'light' };
  }
}

export function triggerHaptic(
  type: 'light' | 'medium' | 'heavy' | 'detent' | 'success' | 'alert' = 'light'
): void {
  try {
    const { enabled, intensity } = getHapticSettings();
    if (!enabled) return;

    const scale = INTENSITY_SCALE[intensity];

    if (typeof navigator !== 'undefined' && 'vibrate' in navigator) {
      if (type === 'success') {
        navigator.vibrate([Math.round(12 * scale), 40, Math.round(18 * scale)]);
      } else if (type === 'alert') {
        navigator.vibrate([Math.round(25 * scale), 30, Math.round(25 * scale)]);
      } else {
        navigator.vibrate(Math.round(BASE_DURATIONS[type] * scale));
      }
    }

    // iOS 17.4+ Safari switch haptic trick
    if (typeof document !== 'undefined') {
      if (!hapticElement) {
        hapticElement = document.createElement('input');
        hapticElement.id = 'aerokin-haptic-switch';
        hapticElement.type = 'checkbox';
        hapticElement.setAttribute('switch', '');
        hapticElement.style.position = 'fixed';
        hapticElement.style.top = '-9999px';
        hapticElement.style.left = '-9999px';
        hapticElement.style.opacity = '0';
        hapticElement.style.pointerEvents = 'none';
        document.body.appendChild(hapticElement);
      }
      hapticElement.click();
    }
  } catch {
    // Silently ignore
  }
}
