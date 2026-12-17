import { Link, NavLink, useLocation } from 'react-router-dom';
import { Icon, type IconName } from '@/components/ui/Icon';
import { NAV_GROUPS, NAV_PAGES, type BadgeContext } from '@/app/pages';
import { cx } from '@/lib/cn';

interface TopItem {
  path: string;
  label: string;
  icon: IconName;
  isActive: (pathname: string) => boolean;
}

const CHAT_SEGMENTS = new Set([
  'jobs',
  'incidents',
  'skills',
  'knowledge',
  'connect',
  'policy',
  'rules',
  'settings',
  'evolution',
  'evaluation',
  'metrics',
  'logs',
  'system',
]);

function isChatDiagnosisPath(pathname: string): boolean {
  if (pathname.startsWith('/knowledge-docs')) return false;
  const segment = pathname.split('/')[1] ?? '';
  return CHAT_SEGMENTS.has(segment);
}

const TOP_ITEMS: TopItem[] = [
  { path: '/workbench', label: '工作台', icon: 'pulse', isActive: (p) => p === '/workbench' },
  { path: '/jobs', label: '聊天诊断', icon: 'message', isActive: isChatDiagnosisPath },
  { path: '/agent', label: 'Agent 对话', icon: 'network', isActive: (p) => p.startsWith('/agent') },
  { path: '/proactive', label: '主动诊断', icon: 'zap', isActive: (p) => p.startsWith('/proactive') },
  { path: '/ask', label: '查询与问询', icon: 'search', isActive: (p) => p.startsWith('/ask') },
  {
    path: '/knowledge-docs',
    label: '知识管理',
    icon: 'database',
    isActive: (p) => p.startsWith('/knowledge-docs'),
  },
];

export function WorkbenchSidebar({
  blockedCount,
  poolBusy,
  poolCapacity,
}: {
  blockedCount: number;
  poolBusy: number;
  poolCapacity: number;
}) {
  const { pathname } = useLocation();
  const chatActive = isChatDiagnosisPath(pathname);
  const ctx: BadgeContext = { blockedCount };

  return (
    <div className="wb-side">
      <nav className="wb-rail" aria-label="工作台模块">
        {TOP_ITEMS.map((item) => {
          const active = item.isActive(pathname);
          return (
            <Link
              key={item.path}
              to={item.path}
              className={cx('wb-rail__item', active && 'wb-rail__item--active')}
              title={item.label}
              aria-current={active ? 'page' : undefined}
            >
              <Icon name={item.icon} size={18} />
              <span>{item.label}</span>
            </Link>
          );
        })}
      </nav>

      {chatActive && (
        <nav className="wb-subnav" aria-label="聊天诊断子模块">
          {NAV_GROUPS.map((group) => (
            <div key={group}>
              <div className="nav-label">{group}</div>
              {NAV_PAGES.filter((p) => p.group === group).map((p) => {
                const badge = p.badge?.(ctx);
                return (
                  <NavLink
                    key={p.id}
                    to={p.path}
                    end={p.path === '/jobs'}
                    className={({ isActive }) => cx('nav-item', isActive && 'nav-item--active')}
                  >
                    <Icon name={p.icon} size={14} />
                    <span className="nav-item__txt">{p.label}</span>
                    {badge != null && (
                      <span
                        className={cx(
                          'nav-item__badge',
                          p.badgeAlert && 'nav-item__badge--alert',
                        )}
                      >
                        {badge}
                      </span>
                    )}
                  </NavLink>
                );
              })}
            </div>
          ))}
          <div className="wb-subnav__foot">
            <div className="engine-card">
              <Icon name="zap" size={12} />
              <div>
                诊断并发
                <b>
                  {poolBusy} / {poolCapacity} 占用
                </b>
              </div>
            </div>
          </div>
        </nav>
      )}
    </div>
  );
}
