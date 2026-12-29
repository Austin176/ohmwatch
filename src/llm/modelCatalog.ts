import { LLM_VENDOR_PRESETS, type VendorProtocol } from './vendorRegistry.ts';

export interface CatalogModel {
  id: string;
  name: string;
  toolCall: boolean;
  reasoning: boolean;
  contextLimit?: number;
}

export interface CatalogProvider {
  id: string;
  name: string;
  protocol: VendorProtocol;
  baseUrl: string;
  envKey: string;
  models: CatalogModel[];
}

export const FALLBACK_CATALOG: CatalogProvider[] = LLM_VENDOR_PRESETS.map(preset => ({
  id: preset.id, name: preset.label, protocol: preset.protocol, baseUrl: preset.baseUrl, envKey: preset.apiKeyEnv,
  models: preset.defaultModel ? [{ id: preset.defaultModel, name: preset.defaultModel, toolCall: false, reasoning: false }] : [],
}));
