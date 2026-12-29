// SPDX-License-Identifier: AGPL-3.0-only
const fields = {
  projectUuid: /^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$/,
  projectProof: /^pp1_[0-9a-f]{32,64}$/,
  boardDigest: /^bd1_[0-9a-f]{24}$/,
  project: /^[\p{L}\p{N} _()+.$@~-]{1,96}$/u,
  ref: /^[A-Za-z][A-Za-z0-9_-]{0,39}$/,
  pin: /^[\p{L}\p{N}_+.$@~/#()[\]-]{1,24}$/u,
  net: /^[\p{L}\p{N}_+.$@~/#()[\]-]{1,128}$/u,
  ruleId: /^[A-Za-z0-9_.-]{1,96}$/,
  summary: /^.{1,512}$/u,
};

export function validFocusField(key: string, value: unknown): value is string {
  if (typeof value !== 'string' || !Object.hasOwn(fields, key) ||
      !fields[key as keyof typeof fields].test(value) || !value.trim()) return false;
  const normalized = value.normalize('NFKC');
  if (key !== 'summary' && /[<>]/.test(normalized)) return false;
  return !/(?:[\\\x00-\x1f\x7f]|\.\.|^[./]|\/\/|[a-z]:\/|(?:^|\s)\/\S|%[0-9a-f]{2}|\.(?:eprj3|epro2?|epcb2|esch2|zip|exe|txt|json|env)\b)/i.test(normalized);
}

export type FocusField = keyof typeof fields;

type ProjectIdentity = {
  projectId: string;
  projectPath: string;
  projectProof?: string;
  boardDigest?: string;
  snapshot?: { projectName?: string; projectUuid?: string };
};

export function projectMatch(focus: Partial<Record<FocusField, string>>, scan: ProjectIdentity | null,
  recent: readonly string[] = [], ambiguous = false): 'match' | 'mismatch' | 'ambiguous' {
  if (!scan) return 'mismatch';
  const { project, projectUuid, projectProof, boardDigest } = focus;
  const uuid = scan.snapshot?.projectUuid;
  if (projectUuid && uuid && projectUuid !== uuid) return 'mismatch';
  if (projectProof && projectProof !== scan.projectProof) return 'mismatch';
  if (projectProof || (projectUuid && uuid)) return 'match';
  if (project && ![scan.projectId, scan.snapshot?.projectName, uuid].includes(project)) return 'mismatch';
  if (boardDigest) return project && boardDigest === scan.boardDigest ? 'match' : 'mismatch';
  if (projectUuid) return 'mismatch';
  if (project) {
    const paths = new Set([scan.projectPath, ...recent].map(p => p.replace(/\\/g, '/').replace(/\/+$/, ''))
      .filter(p => p.split('/').pop()?.replace(/\.epro2?$/i, '') === project));
    if (ambiguous || paths.size > 1) return 'ambiguous';
  }
  return 'match';
}
