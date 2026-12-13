import React, { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';

/**
 * Generates a physically-based Rounded-Rect SDF + Convex Squircle (Apple iOS 26 / macOS Tahoe)
 * Snell's Law (IOR 1.5) displacement bitmap encoded into R (X shift) & G (Y shift) channels
 * with 128 as optical neutral (flat crystal-clear center, refracting curved lens bezel).
 */
const mapCache = new Map<string, string>();

function generateSquircleDisplacementMap(
  width: number,
  height: number,
  radius: number,
  bezelWidth: number,
): string {
  // 0.5x optical map resolution: visually identical smooth Snell bevel, 4x faster generation
  const scale = 0.5;
  const w = Math.max(24, Math.min(256, Math.round(width * scale)));
  const h = Math.max(24, Math.min(144, Math.round(height * scale)));
  const r = Math.max(3, Math.min(radius * scale, Math.min(w, h) / 2));
  const bw = Math.max(4, Math.min(bezelWidth * scale, Math.min(w, h) * 0.45));
  const key = `${w}x${h}x${Math.round(r)}x${Math.round(bw)}`;
  const cached = mapCache.get(key);
  if (cached) return cached;

  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  if (!ctx) return '';

  const img = ctx.createImageData(w, h);
  const data = img.data;
  const halfW = w / 2;
  const halfH = h / 2;
  const bx = halfW - r;
  const by = halfH - r;

  // Precompute 1D Snell's Law deflection along convex squircle: h(x) = (1 - (1 - x)^4)^(1/4)
  const SAMPLES = 128;
  const IOR = 1.5;
  const deflections = new Float32Array(SAMPLES);
  let maxDefl = 0.0001;
  for (let i = 0; i < SAMPLES; i++) {
    const t = i / (SAMPLES - 1); // 0 at outer edge -> 1 at flat interior
    const u = 1 - t;
    const u3 = u * u * u;
    const hVal = Math.pow(Math.max(1e-6, 1 - u3 * u), 0.25);
    // Derivative dh/dt of convex squircle bevel
    const slope = Math.min(4.5, u3 / Math.pow(Math.max(1e-4, hVal), 3));
    const incident = Math.atan(slope);
    const sinRefract = Math.sin(incident) / IOR;
    const refracted = Math.asin(Math.min(0.999, sinRefract));
    const defl = Math.tan(incident - refracted) * (1 - t * 0.35);
    deflections[i] = defl;
    if (defl > maxDefl) maxDefl = defl;
  }
  for (let i = 0; i < SAMPLES; i++) {
    deflections[i] /= maxDefl;
  }

  for (let y = 0; y < h; y++) {
    const py = y - halfH + 0.5;
    const ay = Math.abs(py) - by;
    for (let x = 0; x < w; x++) {
      const px = x - halfW + 0.5;
      const ax = Math.abs(px) - bx;

      // Signed distance to rounded-rect boundary (negative inside)
      const qx = Math.max(ax, 0);
      const qy = Math.max(ay, 0);
      const outside = Math.hypot(qx, qy);
      const inside = Math.min(Math.max(ax, ay), 0);
      const sdf = outside + inside - r;
      const distFromEdge = -sdf;

      let rByte = 128;
      let gByte = 128;

      if (distFromEdge > 0 && distFromEdge < bw) {
        const t = distFromEdge / bw;
        const idx = Math.min(SAMPLES - 1, Math.max(0, Math.floor(t * (SAMPLES - 1))));
        const mag = deflections[idx];

        // Outward normal of rounded-rect SDF
        let nx = 0;
        let ny = 0;
        if (qx > 0 || qy > 0) {
          const len = Math.hypot(qx, qy) || 1;
          nx = (px >= 0 ? 1 : -1) * (qx / len);
          ny = (py >= 0 ? 1 : -1) * (qy / len);
        } else if (ax > ay) {
          nx = px >= 0 ? 1 : -1;
        } else {
          ny = py >= 0 ? 1 : -1;
        }

        // Inward lens magnification shift along edge normal
        rByte = Math.max(0, Math.min(255, Math.round(128 - nx * mag * 127)));
        gByte = Math.max(0, Math.min(255, Math.round(128 - ny * mag * 127)));
      }

      const p = (y * w + x) * 4;
      data[p] = rByte;
      data[p + 1] = gByte;
      data[p + 2] = 128;
      data[p + 3] = 255;
    }
  }

  ctx.putImageData(img, 0, 0);
  const url = canvas.toDataURL('image/png');
  if (mapCache.size > 48) mapCache.clear();
  mapCache.set(key, url);
  return url;
}

export interface LiquidGlassProps extends React.HTMLAttributes<HTMLDivElement> {
  radius?: number;
  bezel?: number;
  refraction?: number;
  chromatic?: number;
  blur?: number;
  saturate?: number;
  variant?: 'bar' | 'floating' | 'pill';
}

/**
 * Real optical Apple Liquid Glass container for floating chrome (bars, docks, popovers, modals).
 * Uses a live ResizeObserver-matched Snell's Law SDF displacement map + 3-channel RGB chromatic
 * dispersion in Chromium/WebView2, with crisp frosted-specular fallback elsewhere.
 */
export function LiquidGlass({
  radius = 20,
  bezel = 22,
  refraction = 26,
  chromatic = 3.5,
  blur = 18,
  saturate = 195,
  variant = 'floating',
  className = '',
  style,
  children,
  ...rest
}: LiquidGlassProps) {
  const rawId = useId();
  const filterId = `lg-${rawId.replace(/[^a-zA-Z0-9_-]/g, '')}`;
  const ref = useRef<HTMLDivElement | null>(null);
  const [box, setBox] = useState<{ w: number; h: number }>({ w: 0, h: 0 });
  const [mapUrl, setMapUrl] = useState('');

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const update = () => {
      const rect = el.getBoundingClientRect();
      const w = Math.round(rect.width);
      const h = Math.round(rect.height);
      if (w > 8 && h > 8) {
        setBox((prev) => (Math.abs(prev.w - w) > 2 || Math.abs(prev.h - h) > 2 ? { w, h } : prev));
      }
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    if (box.w < 16 || box.h < 16) return;
    let rafId = 0;
    rafId = window.requestAnimationFrame(() => {
      setMapUrl(generateSquircleDisplacementMap(box.w, box.h, radius, bezel));
    });
    return () => window.cancelAnimationFrame(rafId);
  }, [box.w, box.h, radius, bezel]);

  const variantClass =
    variant === 'bar'
      ? 'lg-surface-bar'
      : variant === 'pill'
        ? 'lg-surface-pill'
        : 'lg-surface-floating';

  const backdropValue = mapUrl
    ? `url(#${filterId}) blur(${blur}px) saturate(${saturate}%)`
    : `blur(${blur}px) saturate(${saturate}%)`;

  return (
    <div
      ref={ref}
      className={`lg-shell ${variantClass} ${className}`}
      style={{
        borderRadius: radius,
        backdropFilter: backdropValue,
        WebkitBackdropFilter: `blur(${blur}px) saturate(${saturate}%)`,
        ...style,
      }}
      {...rest}
    >
      {mapUrl && (
        <svg
          aria-hidden="true"
          width="0"
          height="0"
          style={{ position: 'absolute', width: 0, height: 0, pointerEvents: 'none' }}
        >
          <defs>
            <filter
              id={filterId}
              x="0%"
              y="0%"
              width="100%"
              height="100%"
              colorInterpolationFilters="sRGB"
            >
              <feImage
                href={mapUrl}
                x="0"
                y="0"
                width={box.w}
                height={box.h}
                preserveAspectRatio="none"
                result="dispMap"
              />
              {/* 3-pass RGB chromatic dispersion for real optical edge prism */}
              <feDisplacementMap
                in="SourceGraphic"
                in2="dispMap"
                scale={refraction + chromatic}
                xChannelSelector="R"
                yChannelSelector="G"
                result="dispR"
              />
              <feColorMatrix
                in="dispR"
                type="matrix"
                values="1 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 0 1 0"
                result="redOnly"
              />
              <feDisplacementMap
                in="SourceGraphic"
                in2="dispMap"
                scale={refraction}
                xChannelSelector="R"
                yChannelSelector="G"
                result="dispG"
              />
              <feColorMatrix
                in="dispG"
                type="matrix"
                values="0 0 0 0 0  0 1 0 0 0  0 0 0 0 0  0 0 0 1 0"
                result="greenOnly"
              />
              <feDisplacementMap
                in="SourceGraphic"
                in2="dispMap"
                scale={Math.max(0, refraction - chromatic)}
                xChannelSelector="R"
                yChannelSelector="G"
                result="dispB"
              />
              <feColorMatrix
                in="dispB"
                type="matrix"
                values="0 0 0 0 0  0 0 0 0 0  0 0 1 0 0  0 0 0 1 0"
                result="blueOnly"
              />
              <feBlend in="redOnly" in2="greenOnly" mode="screen" result="rg" />
              <feBlend in="rg" in2="blueOnly" mode="screen" />
            </filter>
          </defs>
        </svg>
      )}
      {children}
    </div>
  );
}

