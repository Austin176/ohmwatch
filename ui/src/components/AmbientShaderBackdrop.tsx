import React, { Component, useEffect, useState } from 'react';
import { MeshGradient } from '@paper-design/shaders-react';

interface Props {
  theme: 'light' | 'dark';
  scanning?: boolean;
  /** Only mount WebGL shader on welcome/empty dashboard; pause/unmount on active EDA canvas views. */
  active?: boolean;
}

class ShaderErrorBoundary extends Component<
  { children: React.ReactNode },
  { failed: boolean }
> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    if (this.state.failed) return null;
    return this.props.children;
  }
}

function supportsWebGL2(): boolean {
  if (typeof document === 'undefined') return false;
  try {
    const canvas = document.createElement('canvas');
    return Boolean(canvas.getContext('webgl2'));
  } catch {
    return false;
  }
}

const LIGHT_COLORS = ['#F5F7FA', '#E6EEFC', '#E6F4F2', '#EEF2F7'];
const DARK_COLORS = ['#0D1117', '#131D30', '#11262A', '#151B23'];

export function AmbientShaderBackdrop({ theme, scanning = false, active = true }: Props) {
  const [webglOk, setWebglOk] = useState(false);
  const [reducedMotion, setReducedMotion] = useState(false);
  const [hidden, setHidden] = useState(false);

  useEffect(() => {
    setWebglOk(supportsWebGL2());
    const mq = window.matchMedia?.('(prefers-reduced-motion: reduce)');
    if (mq) {
      setReducedMotion(mq.matches);
      const onChange = (e: MediaQueryListEvent) => setReducedMotion(e.matches);
      mq.addEventListener?.('change', onChange);
      return () => mq.removeEventListener?.('change', onChange);
    }
  }, []);

  useEffect(() => {
    const onVis = () => setHidden(document.visibilityState === 'hidden');
    onVis();
    document.addEventListener('visibilitychange', onVis);
    return () => document.removeEventListener('visibilitychange', onVis);
  }, []);

  const isDark = theme === 'dark';

  if (!active) {
    return (
      <div
        aria-hidden="true"
        className="pointer-events-none fixed inset-0 z-0"
        style={{ background: 'var(--bg-main)' }}
      />
    );
  }

  return (
    <div
      aria-hidden="true"
      className="pointer-events-none fixed inset-0 z-0 overflow-hidden"
    >
      {/* Layer 1: Single-context Paper Shaders MeshGradient */}
      {webglOk && (
        <ShaderErrorBoundary>
          <div
            className={`absolute inset-0 transition-opacity duration-700 ${
              isDark ? 'opacity-90' : 'opacity-85'
            }`}
          >
            <MeshGradient
              width="100%"
              height="100%"
              colors={isDark ? DARK_COLORS : LIGHT_COLORS}
              distortion={isDark ? 0.56 : 0.44}
              swirl={0.26}
              grainMixer={0.09}
              grainOverlay={isDark ? 0.05 : 0.025}
              speed={reducedMotion || hidden ? 0 : scanning ? 0.36 : 0.14}
              maxPixelCount={960 * 540}
              style={{ width: '100%', height: '100%' }}
            />
          </div>
        </ShaderErrorBoundary>
      )}

      {/* Layer 2: Precision Engineering Blueprint Dot-Matrix (radially masked) */}
      <div
        className="absolute inset-0"
        style={{
          backgroundImage: isDark
            ? 'radial-gradient(rgba(148, 197, 255, 0.13) 1px, transparent 1px)'
            : 'radial-gradient(rgba(15, 23, 42, 0.09) 1px, transparent 1px)',
          backgroundSize: '26px 26px',
          maskImage: 'radial-gradient(ellipse 80% 72% at 50% 44%, black 25%, transparent 90%)',
          WebkitMaskImage: 'radial-gradient(ellipse 80% 72% at 50% 44%, black 25%, transparent 90%)',
        }}
      />

      {/* Layer 3: Subtle 45-degree Chamfered PCB Differential Signal Traces */}
      <svg
        viewBox="0 0 1440 900"
        preserveAspectRatio="xMidYMid slice"
        className={`absolute inset-0 h-full w-full transition-opacity duration-700 ${
          isDark ? 'opacity-[0.22]' : 'opacity-[0.20]'
        }`}
      >
        <defs>
          <linearGradient id="pcb-trace-grad" x1="0%" y1="0%" x2="100%" y2="0%">
            <stop offset="0%" stopColor="transparent" />
            <stop offset="35%" stopColor={isDark ? '#38BDF8' : '#0071E3'} stopOpacity="0.65" />
            <stop offset="70%" stopColor={isDark ? '#818CF8' : '#4F46E5'} stopOpacity="0.45" />
            <stop offset="100%" stopColor="transparent" />
          </linearGradient>
        </defs>
        <g fill="none" stroke="url(#pcb-trace-grad)" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round">
          {/* Upper-left differential pair */}
          <path d="M 40 160 H 220 L 270 210 H 520" />
          <path d="M 40 174 H 212 L 262 224 H 500" opacity="0.65" />
          <circle cx="520" cy="210" r="3.5" fill={isDark ? '#38BDF8' : '#0071E3'} />
          <circle cx="500" cy="224" r="2.8" fill={isDark ? '#818CF8' : '#4F46E5'} />

          {/* Lower-right bus routing */}
          <path d="M 920 720 H 1150 L 1210 660 H 1410" />
          <path d="M 940 736 H 1158 L 1218 676 H 1410" opacity="0.6" />
          <circle cx="920" cy="720" r="3.5" fill={isDark ? '#38BDF8' : '#0071E3'} />
          <circle cx="940" cy="736" r="2.8" fill={isDark ? '#34D399' : '#0D9488'} />

          {/* Upper-right telemetry stub */}
          <path d="M 1040 130 L 1100 190 H 1380" opacity="0.55" />
          <circle cx="1040" cy="130" r="3" fill={isDark ? '#34D399' : '#0D9488'} />

          {/* Animated luminous signal packets */}
          {!reducedMotion && (
            <>
              <path
                d="M 40 160 H 220 L 270 210 H 520"
                stroke={isDark ? '#7DD3FC' : '#0284C7'}
                strokeWidth="2.2"
                strokeDasharray="36 620"
                className="pcb-signal-pulse"
              />
              <path
                d="M 920 720 H 1150 L 1210 660 H 1410"
                stroke={isDark ? '#A5B4FC' : '#4F46E5'}
                strokeWidth="2.2"
                strokeDasharray="42 660"
                className="pcb-signal-pulse-slow"
              />
            </>
          )}
        </g>
      </svg>

      {/* Layer 4: Active Optical Scan Sweep Beam when auditing */}
      {scanning && !reducedMotion && (
        <div className="optical-scan-beam absolute inset-x-0 top-0 h-44" />
      )}

      {/* Layer 5: Studio Vignette */}
      <div
        className="absolute inset-0"
        style={{
          background: isDark
            ? 'radial-gradient(ellipse at 50% 0%, transparent 32%, rgba(3, 5, 10, 0.65) 100%)'
            : 'radial-gradient(ellipse at 50% 0%, rgba(255, 255, 255, 0.22) 0%, rgba(232, 238, 248, 0.45) 100%)',
        }}
      />
    </div>
  );
}
