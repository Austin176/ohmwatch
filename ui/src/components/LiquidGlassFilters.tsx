import type React from 'react';

/**
 * Shared SVG optical displacement filters for Chromium / Tauri WebView2 Liquid Glass chrome.
 * Mounted once at app root; strictly reserved for floating chrome (titlebar, popovers, modals, pills)
 * and never applied to dense reading surfaces or tables.
 */
export function LiquidGlassFilters() {
  return (
    <svg
      aria-hidden="true"
      width="0"
      height="0"
      style={{ position: 'fixed', width: 0, height: 0, pointerEvents: 'none' }}
    >
      <defs>
        {/* Subtle wide-aperture optical lens refraction for floating bars & modals */}
        <filter
          id="ohm-liquid-glass"
          x="-10%"
          y="-10%"
          width="120%"
          height="120%"
          colorInterpolationFilters="sRGB"
        >
          <feTurbulence
            type="fractalNoise"
            baseFrequency="0.008 0.008"
            numOctaves="2"
            seed="17"
            result="noise"
          />
          <feGaussianBlur in="noise" stdDeviation="2.5" result="softNoise" />
          <feDisplacementMap
            in="SourceGraphic"
            in2="softNoise"
            scale="10"
            xChannelSelector="R"
            yChannelSelector="G"
          />
        </filter>

        {/* Tighter glossy refraction for compact pills & floating action buttons */}
        <filter
          id="ohm-liquid-pill"
          x="-12%"
          y="-12%"
          width="124%"
          height="124%"
          colorInterpolationFilters="sRGB"
        >
          <feTurbulence
            type="fractalNoise"
            baseFrequency="0.015 0.015"
            numOctaves="2"
            seed="42"
            result="pillNoise"
          />
          <feGaussianBlur in="pillNoise" stdDeviation="1.6" result="softPillNoise" />
          <feDisplacementMap
            in="SourceGraphic"
            in2="softPillNoise"
            scale="6"
            xChannelSelector="R"
            yChannelSelector="G"
          />
        </filter>
      </defs>
    </svg>
  );
}

/**
 * Zero-re-render pointer spotlight tracker for high-craft hardware cards.
 * Sets CSS custom properties --mx / --my directly on the hovered card element.
 */
export function handleSpotlightMove(e: React.MouseEvent<HTMLElement>) {
  const el = e.currentTarget;
  const rect = el.getBoundingClientRect();
  el.style.setProperty('--mx', `${e.clientX - rect.left}px`);
  el.style.setProperty('--my', `${e.clientY - rect.top}px`);
}
