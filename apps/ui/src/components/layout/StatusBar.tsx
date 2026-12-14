import { useEffect, useState } from 'react';
import { Icon } from '@/components/ui/Icon';
import { formatClock } from '@/lib/format';

export function StatusBar({
  engineOk,
  poolBusy,
  poolCapacity,
  queueDepth,
  cliLatency,
}: {
  engineOk: boolean;
  poolBusy: number;
  poolCapacity: number;
  queueDepth: number;
  cliLatency: number;
}) {
  const [clock, setClock] = useState(() => formatClock(Date.now()));

  useEffect(() => {
    const id = window.setInterval(() => setClock(formatClock(Date.now())), 1000);
    return () => window.clearInterval(id);
  }, []);

  return (
    <footer className="statusbar">
      <div className="st">
        <span className={engineOk ? 'led' : 'led led--warn'} />
        {engineOk ? '引擎运行中' : '引擎未连接'}
      </div>
      <div className="st-sep" />
      <div className="st">
        <Icon name="cpu" size={10} />
        槽位 {poolBusy}/{poolCapacity}
      </div>
      <div className="st-sep" />
      <div className="st">队列 {queueDepth}</div>
      <div className="st-sep" />
      <div className="st">{cliLatency ? "CLI "+cliLatency+"ms" : "本地引擎"}</div>

      <div className="statusbar__right">
        <div className="st">Tauri 2 · WebView2</div>
        <div className="st-sep" />
        <div className="st">{clock}</div>
      </div>
    </footer>
  );
}
