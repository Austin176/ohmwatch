import { resolveTrustedProjectPath, sameCanonicalPath } from '../security/pathGuard.ts';
import { discoverPolicyFile } from '../policy/boardPolicy.ts';
import type { WorkflowStore } from '../security/approval.ts';

interface Access {
  store: WorkflowStore;
  allowedRoots?: readonly string[];
  authorizedProjectId?: string;
  authorizedProjectPath?: string;
}

export function trustedPath(path: string, ctx: Access): string {
  return resolveTrustedProjectPath(path, { allowedRoots: ctx.allowedRoots?.slice() }).realPath;
}

export function trustedProject(path: string, ctx: Access): string {
  const real = trustedPath(path, ctx);
  if (ctx.authorizedProjectPath && !sameCanonicalPath(real, trustedPath(ctx.authorizedProjectPath, ctx))) {
    throw new Error('Policy error [POLICY_VIOLATION]: CROSS_PROJECT_DENIED');
  }
  const policy = discoverPolicyFile(real);
  if (policy) trustedPath(policy, ctx);
  return real;
}

export function trustedScan(id: string, ctx: Access, explicitPath?: string) {
  const scan = ctx.store.getScan(id.trim());
  if (!scan) throw new Error(`Scan not found: ${id}`);
  const projectPath = trustedProject(scan.projectPath, ctx);
  if (scan.scanId !== id.trim() || (ctx.authorizedProjectId && scan.projectId !== ctx.authorizedProjectId) ||
      (explicitPath && !sameCanonicalPath(projectPath, trustedProject(explicitPath, ctx)))) {
    throw new Error('Policy error [POLICY_VIOLATION]: CROSS_PROJECT_DENIED — scanId and project do not match.');
  }
  return { ...scan, projectPath };
}
