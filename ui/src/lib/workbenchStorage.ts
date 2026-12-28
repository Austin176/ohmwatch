// Compatibility entry for synchronous callers. UI code imports workbenchCore directly
// so the offline HTML renderer stays behind the report request's dynamic import.
export * from './workbenchCore.ts';
export { buildInteractiveHtmlReport } from './localHtmlReport.ts';
