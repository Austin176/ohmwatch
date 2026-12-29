import { useMemo } from 'react';
import { useI18n } from '../lib/i18n.tsx';
import { displayName, readStats } from '../lib/revisions.ts';

export function RecentBoards({ paths, open, clear, showEmpty }: {
  paths: string[]; open: (path: string) => void; clear?: () => void; showEmpty?: boolean;
}) {
  const { locale, t } = useI18n();
  const rows = useMemo(readStats, [paths]);
  if (!paths.length && !showEmpty) return null;
  return <section className="recent-boards">
    <div className="flex items-center justify-between">
      <strong>{t('最近审查工程', 'Recent Boards')}</strong>
      {paths.length > 0 && clear && <button onClick={clear}>{t('清除记录', 'Clear history')}</button>}
    </div>
    {!paths.length && t('暂无最近工程记录。', 'No recent projects.')}
    {paths.map((path, i) => {
      const stats = rows.find(r => r.path === path);
      const name = stats?.name || path.split(/[/\\]/).filter(Boolean).pop() || path;
      const label = displayName(name, locale === 'en', 'Board ' + (i + 1));
      return <button className="recent-board" key={path} onClick={() => open(path)}
        title={displayName(path, locale === 'en', label)}>
        <strong className="truncate">{label}</strong>
        <span>{t('重扫', 'Rescan')} ↗</span>
        {stats && <><time dateTime={stats.at}>{new Date(stats.at).toLocaleString(locale, { dateStyle: 'short', timeStyle: 'short' })}</time>
          <span><b>FAIL {stats.fail}</b> · RISK {stats.risk}</span></>}
      </button>;
    })}
  </section>;
}
