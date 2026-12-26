// SPDX-License-Identifier: AGPL-3.0-only
import { extractJsonObject } from '../analyzer/semanticAudit.ts';
import { checkDocumentApplicability, DATASHEET_EXTRACTOR_VERSION, type DeviceFactKey, type ExtractedDeviceFact, type FactParameterType } from '../datasheet/datasheetExtractor.ts';
import type { OpenDeviceIdentity } from '../datasheet/deviceIdentity.ts';
import type { DeviceCapabilityModel } from '../datasheet/deviceModels.ts';
import { verifyExtractedDeviceFacts, type FactVerificationReport } from '../datasheet/factVerifier.ts';
import type { KnowledgeSourceId } from '../datasheet/sourceAdapters.ts';
import type { ControlledLLMGateway } from '../llm/controlledGateway.ts';

const ALLOWED_FACT_KEYS = new Set<DeviceFactKey>([
  'operating_voltage_range', 'absolute_maximum_voltage', 'ldo_vout_nominal', 'ldo_dropout_voltage',
  'ldo_max_output_current', 'ldo_min_input_cap_uf', 'ldo_min_output_cap_uf', 'ldo_esr_range_ohm',
  'thermal_rtheta_ja', 'mosfet_channel', 'mosfet_vds_max', 'mosfet_vgs_max', 'mosfet_vgs_test',
  'mosfet_rds_on_max', 'mosfet_id_cont_max', 'digital_io_max_input_v', 'digital_io_five_volt_tolerant',
  'digital_io_vih_min', 'digital_io_vil_max', 'exposed_pad_connection', 'buck_fb_vref',
]);
const ALLOWED_PARAM_TYPES = new Set<FactParameterType>(['min', 'typ', 'max', 'abs_max', 'range', 'nominal', 'categorical']);
const INJECTION_OR_CODE_RE = /(?:ignore\s+(?:all\s+)?previous\s+instructions|system\s+prompt|<script\b|\beval\s*\(|\bnew\s+Function\s*\(|\bchild_process\b|\brequire\s*\(\s*['"][^'"]+['"]\s*\))/i;

export interface AiDatasheetUnderstandingResult {
  executed: boolean;
  candidateCount: number;
  verification?: FactVerificationReport;
  legalAlternatives: string[];
  errataNotes: string[];
  tokensUsed: number;
  warnings: string[];
}

const emptyResult = (executed: boolean, warnings: string[], tokensUsed = 0): AiDatasheetUnderstandingResult =>
  ({ executed, candidateCount: 0, legalAlternatives: [], errataNotes: [], tokensUsed, warnings });

export async function extractDatasheetFactsWithAiAssistance(params: {
  gateway: ControlledLLMGateway;
  runId: string;
  identity: OpenDeviceIdentity;
  rawDocumentText: string;
  pdfIndex?: Parameters<typeof verifyExtractedDeviceFacts>[0]['pdfIndex'];
  documentSha256: string;
  source: KnowledgeSourceId;
  sourceUrl?: string;
  capabilities?: DeviceCapabilityModel[];
}): Promise<AiDatasheetUnderstandingResult> {
  if (!params.gateway.isEnabled()) return emptyResult(false, ['AI review disabled; skipped AI-assisted datasheet deep understanding.']);

  const excerpt = (params.pdfIndex?.pages.map((page, i) => '[page ' + (i + 1) + ']\n' + page).join('\n') ?? params.rawDocumentText).slice(0, 14_000);
  const warnings: string[] = [];
  if (INJECTION_OR_CODE_RE.test(excerpt)) {
    warnings.push('EXTERNAL_DATASHEET_INJECTION_DETECTED: external document contains prompt-injection or executable-code patterns; treated strictly as untrusted data and never executed.');
  }

  try {
    const input = {
      targetIdentity: { manufacturer: params.identity.manufacturer, fullMpn: params.identity.fullMpn, packageName: params.identity.packageName, lcscId: params.identity.lcscId },
      capabilities: params.capabilities ?? [], datasheetExcerpt: excerpt,
    };
    while (!params.gateway.fitsInputBudget(input, 'DYNAMIC_DATASHEET_DEEP_EXTRACT')) {
      const end = input.datasheetExcerpt.lastIndexOf('\n', Math.floor(input.datasheetExcerpt.length * 0.8));
      if (end <= 0) return emptyResult(false, [...warnings, 'No complete source line fits the gateway input budget.']);
      input.datasheetExcerpt = input.datasheetExcerpt.slice(0, end);
    }
    if (input.datasheetExcerpt.length < excerpt.length) warnings.push('Partial excerpt due to gateway input budget.');
    const res = await params.gateway.invoke({
      runId: params.runId, taskLabel: 'DYNAMIC_DATASHEET_DEEP_EXTRACT', untrustedData: input,
      maxOutputTokens: Math.min(1500, params.gateway.getBudget().maxOutputTokens),
    });
    if (!res.executed || !res.output) return emptyResult(false, ['Gateway did not execute AI datasheet extraction.']);

    const tokensUsed = (res.output.usage?.inputTokens ?? 0) + (res.output.usage?.outputTokens ?? 0);
    const parsed = extractJsonObject(res.output.payload.content) as Record<string, unknown> | null;
    if (!parsed) return emptyResult(true, ['AI datasheet extraction returned non-JSON content.'], tokensUsed);

    const extractedFacts: ExtractedDeviceFact[] = [];
    for (const item of Array.isArray(parsed.candidateFacts) ? parsed.candidateFacts : []) {
      if (!item || typeof item !== 'object') continue;
      const obj = item as Record<string, unknown>;
      const factKey = String(obj.factKey ?? '').trim() as DeviceFactKey;
      const parameterType = String(obj.parameterType ?? '').trim() as FactParameterType;
      const sourceQuote = String(obj.sourceQuote ?? '').trim();
      if (!ALLOWED_FACT_KEYS.has(factKey) || !ALLOWED_PARAM_TYPES.has(parameterType) || !sourceQuote) {
        warnings.push(`Ignored malformed AI candidate fact (${factKey || 'unknown'}).`);
        continue;
      }
      const val = obj.value;
      const isValidVal = typeof val === 'number' || typeof val === 'string' || typeof val === 'boolean' ||
        (val !== null && typeof val === 'object' && typeof (val as Record<string, unknown>).min === 'number' && typeof (val as Record<string, unknown>).max === 'number');
      if (!isValidVal) continue;

      extractedFacts.push({
        ...(typeof obj.page === 'number' && Number.isSafeInteger(obj.page) && obj.page > 0 && { page: obj.page }),
        factKey, value: val as ExtractedDeviceFact['value'], parameterType, sourceQuote,
        sectionRef: String(obj.sectionRef ?? 'Datasheet Excerpt').trim(),
        ...(typeof obj.unit === 'string' && obj.unit.trim() ? { unit: obj.unit.trim() } : {}),
        ...(typeof obj.conditions === 'string' && obj.conditions.trim() ? { conditions: obj.conditions.trim() } : {}),
        ...(Array.isArray(obj.applicableVariants) ? { applicableVariants: obj.applicableVariants.map((v) => String(v).trim()).filter(Boolean) } : {}),
        documentSha256: params.documentSha256, source: params.source,
        ...(params.sourceUrl ? { sourceUrl: params.sourceUrl } : {}),
      });
    }

    const applicability = checkDocumentApplicability({
      text: params.rawDocumentText, documentSha256: params.documentSha256,
      targetMpn: params.identity.fullMpn, basePartNumber: params.identity.basePartNumber, targetManufacturer: params.identity.manufacturer,
    });
    const verification = verifyExtractedDeviceFacts({
      identity: params.identity, pdfIndex: params.pdfIndex,
      extraction: {
        extractorVersion: `${DATASHEET_EXTRACTOR_VERSION}+ai-assist`, documentSha256: params.documentSha256,
        applicability, facts: extractedFacts, unparsedReasons: {}, errataHighlights: [],
        rawText: params.rawDocumentText, fromDedupeCache: false,
      },
      capabilities: params.capabilities,
    });
    const strList = (x: unknown) => (Array.isArray(x) ? x.map((v) => String(v).trim()).filter(Boolean) : []);
    return {
      executed: true, candidateCount: extractedFacts.length, verification,
      legalAlternatives: strList(parsed.legalAlternatives), errataNotes: strList(parsed.errataNotes), tokensUsed, warnings,
    };
  } catch (err) {
    return emptyResult(false, [...warnings, `AI datasheet understanding failed safely (${err instanceof Error ? err.message : String(err)}).`]);
  }
}
