// SPDX-License-Identifier: AGPL-3.0-only
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

export type SolderMaskColor = 'green' | 'red' | 'yellow' | 'blue' | 'white' | 'black' | 'purple' | 'matte_black' | 'matte_green';
export interface FabProcessConditions {
  layerCount: number; copperOz: number; boardThicknessMm: number; solderMaskColor: SolderMaskColor;
}
export interface EffectiveFabLimits {
  profileId: string; profileName: string; version: string; sourceUrl?: string; verifiedAt?: string; sourceProvenance: string;
  conditions: FabProcessConditions;
  minTraceWidthMm: number; minTraceSpacingMm: number; minDrillHoleMm: number; minViaDiameterMm: number;
  minViaAnnularRingMm?: number; minPthToTrackMm?: number; minInnerPthToCopperMm?: number;
  minAnnularRingMm: number; recommendedAnnularRingMm: number; minNpthAnnularRingMm: number;
  minPlatedSlotWidthMm: number; minHoleToCopperMm: number; minCopperToEdgeMm: number;
  minSolderMaskBridgeMm: number; minSilkscreenWidthMm: number;
  minBoardSizeMm: { x: number; y: number }; maxBoardSizeMm: { x: number; y: number };
}
export interface FabLayerTierLimits {
  minTraceWidth1ozMm: number; minTraceSpacing1ozMm: number; minTraceWidth2ozMm: number; minTraceSpacing2ozMm: number;
  minDrillHoleMm: number; minViaDiameterMm: number;
  minViaAnnularRingMm?: number; minPthToTrackMm?: number; minInnerPthToCopperMm?: number;
  minAnnularRing1ozMm: number; recommendedAnnularRing1ozMm: number; minAnnularRing2ozMm: number;
  minPlatedSlotWidthMm: number; minHoleToCopperMm: number; minCopperToEdgeMm: number;
  maxBoardSizeMm: { x: number; y: number };
}
export interface FabProcessProfile {
  profileId: string; profileName: string; version: string; sourceUrl?: string; verifiedAt?: string; sourceProvenance: string;
  specReferences: string[]; defaultConditions: FabProcessConditions;
  minBoardSizeMm: { x: number; y: number }; minNpthAnnularRingMm: number; minSilkscreenWidthMm: number;
  solderMaskBridgeByColorMm: { green: number; other: number };
  tiers: { singleLayer: FabLayerTierLimits; twoLayer: FabLayerTierLimits; multiLayer: FabLayerTierLimits };
}

const COMMON_1_2_LAYER = {
  minTraceWidth1ozMm: 0.10, minTraceSpacing1ozMm: 0.10, minTraceWidth2ozMm: 0.16, minTraceSpacing2ozMm: 0.16,
  minAnnularRing1ozMm: 0.18, recommendedAnnularRing1ozMm: 0.25, minAnnularRing2ozMm: 0.254,
  minPlatedSlotWidthMm: 0.50, minHoleToCopperMm: 0.20, minCopperToEdgeMm: 0.20, maxBoardSizeMm: { x: 1020, y: 600 },
};

export const JLCPCB_FR4_STANDARD_PROFILE: FabProcessProfile = {
  profileId: 'jlcpcb-fr4',
  profileName: 'JLCPCB Standard FR-4',
  version: '2026.12.21',
  sourceUrl: 'https://jlcpcb.com/capabilities/pcb-capabilities',
  verifiedAt: '2026-12-21',
  sourceProvenance: 'official-jlcpcb-capabilities',
  specReferences: [
    'Ucamco Gerber Layer Format Specification Rev 2026.05 (2026-05-19) https://www.ucamco.com/en/guest/downloads/gerber-format',
    'Ucamco Gerber Job Format Specification Rev 2020.08 / Schema 2023-08-30',
    'Ucamco XNC Format Specification Rev 2021.11',
    'JLCPCB PCB Manufacturing Capabilities https://jlcpcb.com/capabilities/pcb-capabilities (drilling and clearance verified 2026-12-21)',
  ],
  defaultConditions: { layerCount: 2, copperOz: 1, boardThicknessMm: 1.6, solderMaskColor: 'green' },
  minBoardSizeMm: { x: 3.0, y: 3.0 },
  minNpthAnnularRingMm: 0.45,
  minSilkscreenWidthMm: 0.15,
  solderMaskBridgeByColorMm: { green: 0.10, other: 0.15 },
  tiers: {
    singleLayer: { ...COMMON_1_2_LAYER, minDrillHoleMm: 0.30, minViaDiameterMm: 0.50 },
    // JLCPCB specifies via land diameter >= drill + 0.10 mm, separately from component PTH rings.
    twoLayer: { ...COMMON_1_2_LAYER, minDrillHoleMm: 0.15, minViaDiameterMm: 0.25, minViaAnnularRingMm: 0.05, minPthToTrackMm: 0.28 },
    multiLayer: {
      minViaAnnularRingMm: 0.05, minPthToTrackMm: 0.28, minInnerPthToCopperMm: 0.30,
      minTraceWidth1ozMm: 0.09, minTraceSpacing1ozMm: 0.09, minTraceWidth2ozMm: 0.15, minTraceSpacing2ozMm: 0.15,
      minDrillHoleMm: 0.15, minViaDiameterMm: 0.25, minAnnularRing1ozMm: 0.15, recommendedAnnularRing1ozMm: 0.20,
      minAnnularRing2ozMm: 0.254, minPlatedSlotWidthMm: 0.35, minHoleToCopperMm: 0.20, minCopperToEdgeMm: 0.20,
      maxBoardSizeMm: { x: 1016, y: 596 },
    },
  },
};

export const BUILTIN_FAB_PROFILES: Record<string, FabProcessProfile> = { 'jlcpcb-fr4': JLCPCB_FR4_STANDARD_PROFILE };

export function resolveFabProcessProfile(profileIdOrPath?: string, customProfile?: FabProcessProfile): FabProcessProfile | undefined {
  if (customProfile) return customProfile;
  const trimmed = profileIdOrPath?.trim();
  if (!trimmed || trimmed.toLowerCase() === 'none') return undefined;
  const builtin = BUILTIN_FAB_PROFILES[trimmed.toLowerCase()];
  if (builtin) return builtin;

  const abs = resolve(trimmed);
  const raw = JSON.parse(readFileSync(abs, 'utf-8')) as Partial<FabProcessProfile>;
  if (!raw || typeof raw !== 'object' || !raw.profileId || !raw.tiers?.twoLayer) {
    throw new Error(`Invalid custom fab process profile at ${abs}: missing profileId or tiers.twoLayer.`);
  }
  const base = JLCPCB_FR4_STANDARD_PROFILE;
  // Existing custom files did not opt into JLCPCB's separate via and PTH limits.
  const oldLimits = { minViaAnnularRingMm: undefined, minPthToTrackMm: undefined, minInnerPthToCopperMm: undefined };
  return {
    ...base, ...raw,
    profileId: String(raw.profileId),
    profileName: String(raw.profileName ?? raw.profileId),
    version: String(raw.version ?? 'custom-unversioned'),
    sourceProvenance: String(raw.sourceProvenance ?? `custom-file:${abs}`),
    tiers: {
      singleLayer: { ...base.tiers.singleLayer, ...raw.tiers.singleLayer },
      twoLayer: { ...base.tiers.twoLayer, ...oldLimits, ...raw.tiers.twoLayer },
      multiLayer: { ...base.tiers.multiLayer, ...oldLimits, ...raw.tiers.multiLayer },
    },
  };
}

export function resolveEffectiveFabLimits(profile: FabProcessProfile, overrides?: Partial<FabProcessConditions>): EffectiveFabLimits {
  const conditions: FabProcessConditions = { ...profile.defaultConditions, ...overrides };
  const tier = conditions.layerCount <= 1 ? profile.tiers.singleLayer
    : conditions.layerCount <= 2 ? profile.tiers.twoLayer : profile.tiers.multiLayer;
  const heavy = conditions.copperOz >= 2;
  return {
    profileId: profile.profileId, profileName: profile.profileName, version: profile.version,
    sourceUrl: profile.sourceUrl, verifiedAt: profile.verifiedAt, sourceProvenance: profile.sourceProvenance, conditions,
    minTraceWidthMm: heavy ? tier.minTraceWidth2ozMm : tier.minTraceWidth1ozMm,
    minTraceSpacingMm: heavy ? tier.minTraceSpacing2ozMm : tier.minTraceSpacing1ozMm,
    minDrillHoleMm: tier.minDrillHoleMm, minViaDiameterMm: tier.minViaDiameterMm,
    minViaAnnularRingMm: tier.minViaAnnularRingMm, minPthToTrackMm: tier.minPthToTrackMm,
    minInnerPthToCopperMm: tier.minInnerPthToCopperMm,
    minAnnularRingMm: heavy ? tier.minAnnularRing2ozMm : tier.minAnnularRing1ozMm,
    recommendedAnnularRingMm: heavy ? tier.minAnnularRing2ozMm : tier.recommendedAnnularRing1ozMm,
    minNpthAnnularRingMm: profile.minNpthAnnularRingMm, minPlatedSlotWidthMm: tier.minPlatedSlotWidthMm,
    minHoleToCopperMm: tier.minHoleToCopperMm, minCopperToEdgeMm: tier.minCopperToEdgeMm,
    minSolderMaskBridgeMm: conditions.solderMaskColor === 'green' ? profile.solderMaskBridgeByColorMm.green : profile.solderMaskBridgeByColorMm.other,
    minSilkscreenWidthMm: profile.minSilkscreenWidthMm, minBoardSizeMm: profile.minBoardSizeMm, maxBoardSizeMm: tier.maxBoardSizeMm,
  };
}
