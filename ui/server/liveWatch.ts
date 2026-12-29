import { lstatSync, readdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';

type State = 'missing' | 'writing' | 'changed' | 'idle';

// Bind the monitor to the exact project published by /scan. A poll never supplies a path.
export function createWatch(path: string) {
  try {
    const root = realpathSync(path);
    const directory = lstatSync(root).isDirectory();
    if (directory ? !readdirSync(root).some(n => /\.eprj3$/i.test(n)) : !/\.(eprj3|epro2|zip)$/i.test(root)) return;
    function stamp() {
      if (realpathSync(path) !== root) return;
      const parts: string[] = [];
      let budget = 4096;
      let manifest = !directory;
      function visit(file: string, depth: number): boolean {
        if (--budget < 0 || depth > 8) return false;
        const stat = lstatSync(file);
        if (stat.isSymbolicLink()) return false;
        if (stat.isDirectory()) {
          if (!directory) return false;
          for (const entry of readdirSync(file, { withFileTypes: true })) {
            if (entry.isSymbolicLink() || entry.name.startsWith('.')) continue;
            if (!entry.isDirectory() && !/\.(eprj3|esch2|epcb2|epan2|ecfg)$/i.test(entry.name)) continue;
            if (!visit(join(file, entry.name), depth + 1)) return false;
          }
        } else {
          if (!stat.isFile() || !stat.size) return false;
          if (depth === 1 && /\.eprj3$/i.test(file)) manifest = true;
          parts.push(JSON.stringify([file, stat.mtimeMs, stat.size]));
        }
        return true;
      }
      return visit(root, 0) && manifest ? parts.sort().join('\n') : undefined;
    }
    let initial = stamp();
    if (!initial) return;
    let pending = '';
    let since = 0;
    return (now = Date.now()): State => {
      let current;
      try { current = stamp(); } catch { /* atomic rename in progress */ }
      if (!current || current === initial) {
        pending = '';
        return current ? 'idle' : 'missing';
      }
      if (pending !== current) {
        pending = current;
        since = now;
      }
      if (now - since < 400) return 'writing';
      // Claim this fingerprint once, even if the attempted scan fails.
      initial = current;
      pending = '';
      return 'changed';
    };
  } catch { return; }
}
