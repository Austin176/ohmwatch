// SPDX-License-Identifier: AGPL-3.0-only
export const externalTable = /\.(?:csv|xlsx?|pos)$/i;
export function externalTables(names: string[]) {
  const files = names.filter(name => externalTable.test(name)).sort();
  if (!files.length) return undefined;
  return {
    status: 'UNKNOWN' as const, files,
    reason: '外部 BOM/CPL 候选附件未比对。未验证底面镜像、英制或公制单位、旋转零点和数量一致性。',
  };
}
export type ExternalTables = ReturnType<typeof externalTables>;

export function combinedTables(snapshot?: {externalTables?: ExternalTables; gerberData?: {externalTables?: ExternalTables}}) {
  const project = snapshot?.externalTables;
  const gerber = snapshot?.gerberData?.externalTables;
  if (!project || !gerber) return project ?? gerber;
  return externalTables([...new Set([...project.files, ...gerber.files])]);
}
