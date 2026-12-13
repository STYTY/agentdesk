/**
 * Custom titlebar for a `decorations: false` Tauri window.
 *
 * The drag region is marked with `data-tauri-drag-region` (Tauri 2 convention).
 * Every interactive child sits outside it, otherwise the button swallows the
 * drag and the window feels dead. In a plain browser all of this degrades to a
 * normal toolbar.
 */
import { Icon } from '@/components/ui/Icon';
import { useTheme } from '@/store/theme';
import { useNotifications } from '@/store/notifications';

type WinCmd = 'minimize' | 'toggleMaximize' | 'close';

export function isTauri(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

async function runWindowCommand(cmd: WinCmd) {
  if (!isTauri()) return;
  try {
    const { getCurrentWindow } = await import('@tauri-apps/api/window');
    const win = getCurrentWindow();
    if (cmd === 'minimize') await win.minimize();
    else if (cmd === 'toggleMaximize') await win.toggleMaximize();
    else await win.close();
  } catch (err) {
    console.warn('[titlebar] window command failed', err);
  }
}

export function TitleBar({
  engineOk,
  policyMode,
}: {
  engineOk: boolean;
  policyMode: string;
}) {
  const { theme, toggle } = useTheme();
  const { unread, open, setOpen } = useNotifications();

  return (
    <header className="titlebar">
      <div className="brand" data-tauri-drag-region>
        <div className="brand__mark">
          <Icon name="pulse" size={12} strokeWidth={2.2} />
        </div>
        <span className="brand__name">AgentDesk</span>
        <span className="brand__sub">chat → acp → diagnose</span>
      </div>

      <div className="tb-chip" title="后台引擎连接状态">
        <span className={engineOk ? 'led' : 'led led--warn'} />
        {engineOk ? '引擎正常' : '引擎未连接'}
      </div>

      <div className="tb-chip" title="当前审批策略">
        <Icon name="shieldCheck" size={11} />
        <span style={{ fontFamily: 'var(--font-mono)', fontSize: 12.5 }}>
          {policyMode === 'never_ask' ? 'never-ask' : policyMode}
        </span>
      </div>

      <div className="titlebar__drag" data-tauri-drag-region />

      <div className="tb-actions">
        <button
          className="icon-btn"
          onClick={toggle}
          title={theme === 'dark' ? '切换到浅色' : '切换到深色'}
          aria-label="切换主题"
        >
          <Icon name={theme === 'dark' ? 'sun' : 'moon'} size={15} />
        </button>
          <button
            className="icon-btn"
            title="通知"
            aria-label={unread > 0 ? `通知（${unread} 条未读）` : '通知'}
            onClick={() => setOpen(!open)}
          >
            <Icon name="bell" size={15} />
            {unread > 0 && (
              <span className="icon-btn__badge">{unread > 9 ? '9+' : unread}</span>
            )}
          </button>
      </div>

      <div className="win-ctrls">
        <button
          className="win-btn"
          onClick={() => void runWindowCommand('minimize')}
          title="最小化"
          aria-label="最小化"
        >
          <Icon name="minimize" size={10} />
        </button>
        <button
          className="win-btn"
          onClick={() => void runWindowCommand('toggleMaximize')}
          title="最大化"
          aria-label="最大化"
        >
          <Icon name="maximize" size={10} />
        </button>
        <button
          className="win-btn win-btn--close"
          onClick={() => void runWindowCommand('close')}
          title="关闭"
          aria-label="关闭"
        >
          <Icon name="close" size={10} />
        </button>
      </div>
    </header>
  );
}

