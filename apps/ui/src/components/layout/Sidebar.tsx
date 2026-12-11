import { NavLink } from 'react-router-dom';
import { Icon } from '@/components/ui/Icon';
import { cx } from '@/lib/cn';
import { NAV_GROUPS, NAV_PAGES, type BadgeContext } from '@/app/pages';

/**
 * Rendered entirely from the page manifest — there is no second list to keep in
 * sync when a page is added.
 */
export function Sidebar({
  blockedCount,
  poolBusy,
  poolCapacity,
}: {
  blockedCount: number;
  poolBusy: number;
  poolCapacity: number;
}) {
  const ctx: BadgeContext = { blockedCount };

  return (
    <nav className="sidebar">
      {NAV_GROUPS.map((group) => (
        <div key={group}>
          <div className="nav-label">{group}</div>
          {NAV_PAGES.filter((p) => p.group === group).map((p) => {
            const badge = p.badge?.(ctx);
            return (
              <NavLink
                key={p.id}
                to={p.path}
                className={({ isActive }) => cx('nav-item', isActive && 'nav-item--active')}
              >
                <Icon name={p.icon} size={15} />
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
