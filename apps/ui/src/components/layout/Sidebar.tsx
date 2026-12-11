import { NavLink } from 'react-router-dom';
import { Icon, type IconName } from '@/components/ui/Icon';
import { cx } from '@/lib/cn';

interface NavEntry {
  to: string;
  label: string;
  icon: IconName;
  badge?: number;
  badgeAlert?: boolean;
}

export function Sidebar({
  blockedCount,
  poolBusy,
  poolCapacity,
}: {
  blockedCount: number;
  poolBusy: number;
  poolCapacity: number;
}) {
  const primary: NavEntry[] = [
    { to: '/jobs', label: '诊断任务', icon: 'list' },
    {
      to: '/policy',
      label: '策略执行',
      icon: 'shield',
      badge: blockedCount || undefined,
      badgeAlert: blockedCount > 0,
    },
    { to: '/rules', label: '触发规则', icon: 'sliders' },
  ];

  const secondary: NavEntry[] = [
    { to: '/metrics', label: '指标看板', icon: 'chart' },
    { to: '/system', label: '系统状态', icon: 'cpu' },
  ];

  const renderItem = (item: NavEntry) => (
    <NavLink
      key={item.to}
      to={item.to}
      className={({ isActive }) => cx('nav-item', isActive && 'nav-item--active')}
    >
      <Icon name={item.icon} size={15} />
      <span className="nav-item__txt">{item.label}</span>
      {item.badge != null && (
        <span
          className={cx(
            'nav-item__badge',
            item.badgeAlert && 'nav-item__badge--alert',
          )}
        >
          {item.badge}
        </span>
      )}
    </NavLink>
  );

  return (
    <nav className="sidebar">
      <div className="nav-label">工作台</div>
      {primary.map(renderItem)}
      <div className="nav-label">观测</div>
      {secondary.map(renderItem)}

      <div className="sidebar__foot">
        <div className="engine-card">
          <Icon name="zap" size={13} />
          <div>
            ACP Agent 池
            <b>
              {poolBusy} / {poolCapacity} 占用
            </b>
          </div>
        </div>
      </div>
    </nav>
  );
}
