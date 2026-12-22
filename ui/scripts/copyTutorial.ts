import { cpSync, lstatSync } from 'node:fs';
import { join } from 'node:path';

export function copyTutorial(source: string, destination: string) {
  if (!lstatSync(source).isDirectory()) return;
  for (const sub of ['rev1', 'rev2', 'rev1_v2', 'rev2_v2', 'gerber', 'images', 'images_v2']) {
    const src = join(source, sub);
    if (!lstatSync(src, { throwIfNoEntry: false })?.isDirectory()) continue;
    cpSync(src, join(destination, sub), {
      recursive: true,
      filter: path => {
        const stat = lstatSync(path);
        if (stat.isSymbolicLink() || path.includes('.ohmwatch') || path.includes('node_modules')) return false;
        return stat.isDirectory() || (stat.isFile() && (!sub.startsWith('images') || /\.(png|jpe?g|webp)$/i.test(path)));
      },
    });
  }
}
