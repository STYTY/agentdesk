import { useState, useEffect, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Button } from '@/components/ui/Button';
import { Icon } from '@/components/ui/Icon';
import { Card, CardHeader } from '@/components/ui/Card';
import { Pill } from '@/components/ui/Badge';
import { Chips } from '@/components/ui/Chips';
import { Empty } from '@/components/ui/Empty';
import {
  fetchLogFile,
  fetchLogFiles,
  fetchLogTail,
  fetchLogs,
  setLogLevel,
  type LogLevel,
  type LogRecord,
} from '@/lib/api';
import { useToast } from '@/store/toast';
import { formatBytes, formatClock, relativeTime } from '@/lib/format';

type Tab = 'structured' | 'raw';

const LEVEL_TONE: Record<LogLevel, string> = {
  debug: 'var(--text-4)',
  info: 'var(--accent)',
  warn: 'var(--warn)',
  error: 'var(--err)',
};

export function LogsPage() {
  const toast = useToast();
  const qc = useQueryClient();
  const navigate = useNavigate();

  const [level, setLevel] = useState<'all' | LogLevel>('all');
  const [term, setTerm] = useState('');
  const [tab, setTab] = useState<Tab>('structured');
  const [rawFile, setRawFile] = useState<string | null>(null);

  const viewport = useRef<HTMLDivElement>(null);
  const [scroll, setScroll] = useState(0);
  const [height, setHeight] = useState(window.innerHeight);
  const [query, setQuery] = useState('');
  useEffect(() => {
    const t = setTimeout(() => setQuery(term), 200);
    return () => clearTimeout(t);
  }, [term]);
  useEffect(() => {
    setScroll(0);
    viewport.current?.scrollTo(0, 0);
  }, [query, level, tab]);
  useEffect(() => {
    const resize = () => setHeight(window.innerHeight);
    window.addEventListener('resize', resize);
    return () => window.removeEventListener('resize', resize);
  }, []);

  const logs = useQuery({
    queryKey: ['logs', level, query],
    queryFn: () => fetchLogs({ level, q: query, limit: 300 }),
    enabled: tab === 'structured',
    refetchInterval: 2000,
    staleTime: 1000,
  });

  const files = useQuery({
    queryKey: ['log-files'],
    queryFn: fetchLogFiles,
    refetchInterval: 10_000,
  });

  const tail = useQuery({
    queryKey: ['log-tail', rawFile],
    queryFn: async () => {
      if (rawFile) return await fetchLogFile(rawFile);
      const r = await fetchLogTail(400);
      return r.lines.join('\n');
    },
    enabled: tab === 'raw',
    refetchInterval: tab === 'raw' && !rawFile ? 2000 : false,
  });

  const changeLevel = useMutation({
    mutationFn: (l: LogLevel) => setLogLevel(l),
    onSuccess: (r) => {
      toast.push('ok', `日志级别已切到 ${r.level}`);
      void qc.invalidateQueries({ queryKey: ['logs'] });
      void qc.invalidateQueries({ queryKey: ['log-files'] });
    },
    onError: (e: Error) => toast.push('err', e.message),
  });

  const items: LogRecord[] = logs.data?.items ?? [];
  const start = Math.max(
    0,
    Math.floor(Math.min(scroll, Math.max(0, items.length * 28 - height + 300)) / 28) - 6,
  );
  const currentLevel = logs.data?.level ?? 'info';

  return (
    <div className="page">
      <div className="ph">
        <div className="ph__text">
          <h1>运行日志</h1>
          <p>查看结构化事件或原始日志，点击任务编号可追溯诊断。</p>
        </div>
        <div className="ph__actions">
          <span className="meta-sm">级别</span>
          <div className="mode-switch">
            {(['debug', 'info', 'warn', 'error'] as LogLevel[]).map((l) => (
              <button
                key={l}
                className={currentLevel === l ? 'on' : ''}
                disabled={changeLevel.isPending}
                onClick={() => changeLevel.mutate(l)}
                title={`切换到 ${l}`}
              >
                {l}
              </button>
            ))}
          </div>
        </div>
      </div>

      <div className="toolbar">
        <div className="chips">
          <button
            className={`tab${tab === 'structured' ? ' tab--on' : ''}`}
            onClick={() => setTab('structured')}
          >
            结构化
          </button>
          <button className={`tab${tab === 'raw' ? ' tab--on' : ''}`} onClick={() => setTab('raw')}>
            原始文件
          </button>
        </div>

        {tab === 'structured' ? (
          <>
            <Chips
              items={[
                { value: 'all', label: '全部', count: items.length },
                { value: 'debug', label: 'debug' },
                { value: 'info', label: 'info' },
                { value: 'warn', label: 'warn' },
                { value: 'error', label: 'error' },
              ]}
              value={level}
              onChange={(v) => setLevel(v as 'all' | LogLevel)}
              ariaLabel="按级别筛选"
            />
            <div className="search">
              <Icon name="search" size={13} />
              <input
                placeholder="搜索消息 / target / jobId…"
                value={term}
                onChange={(e) => setTerm(e.target.value)}
              />
            </div>
          </>
        ) : (
          <>
            <select
              className="inp"
              style={{ width: 260 }}
              value={rawFile ?? ''}
              onChange={(e) => setRawFile(e.target.value || null)}
            >
              <option value="">当前文件（实时）</option>
              {(files.data?.files ?? [])
                .filter((f) => !f.current)
                .map((f) => (
                  <option key={f.name} value={f.name}>
                    {f.name} · {formatBytes(f.bytes)}
                  </option>
                ))}
            </select>
            <Button
              icon="file"
              onClick={() => {
                const name = rawFile ?? 'agentdesk.jsonl';
                const blob = new Blob([tail.data ?? ''], { type: 'application/x-ndjson' });
                const url = URL.createObjectURL(blob);
                const a = document.createElement('a');
                a.href = url;
                a.download = name;
                a.click();
                URL.revokeObjectURL(url);
              }}
              disabled={!tail.data}
            >
              下载
            </Button>
          </>
        )}
      </div>

      {tab === 'structured' ? (
        <div className="table-wrap">
          {logs.isLoading ? (
            <div className="empty">加载中…</div>
          ) : logs.isError ? (
            <Empty icon="alert" title="日志不可用" hint="引擎未连接" />
          ) : items.length === 0 ? (
            <Empty icon="terminal" title="没有匹配的日志" hint="换个级别或清空搜索" />
          ) : (
            <div
              ref={viewport}
              onScroll={(e) => setScroll(e.currentTarget.scrollTop)}
              className="evlog"
              style={{ maxHeight: 'calc(100vh - 300px)' }}
            >
              <div
                style={{
                  height: items.length * 28,
                  paddingTop: Math.min(start, items.length) * 28,
                  boxSizing: 'border-box',
                }}
              >
                {items.slice(start, start + Math.ceil(height / 28) + 12).map((r, i) => (
                  <div
                    className="ev"
                    style={{ height: 28, boxSizing: 'border-box' }}
                    key={`${r.at}-${i}`}
                  >
                    <span className="ev__t">{formatClock(r.at)}</span>
                    <span className={`ev__lv ev__lv--${r.level}`} style={{ color: LEVEL_TONE[r.level] }}>
                      {r.level.toUpperCase()}
                    </span>
                    <span className="ev__lv" style={{ color: 'var(--text-4)', width: 76 }}>
                      {r.target}
                    </span>
                    {r.jobId && (
                      <button
                        className="tag tag--link"
                        style={{ marginRight: 6, flex: 'none', fontFamily: 'var(--font-mono)' }}
                        title={
                          r.sessionId ? `打开 ${r.jobId}（会话 ${r.sessionId}）` : `打开 ${r.jobId}`
                        }
                        onClick={() => navigate(`/jobs/${r.jobId}`)}
                      >
                        {r.jobId}
                      </button>
                    )}
                    <span className="ev__m" title={r.fields ? JSON.stringify(r.fields) : r.msg}>
                      {r.msg}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      ) : (
        <Card>
          <CardHeader
            title={rawFile ?? 'agentdesk.jsonl'}
            sub={rawFile ? '历史轮转文件（只读）' : '实时尾随'}
            right={<span className="meta-sm">{tail.data ? tail.data.split('\n').length : 0} 行</span>}
          />
          <pre
            style={{
              margin: 0,
              padding: 14,
              fontFamily: 'var(--font-mono)',
              fontSize: 12.5,
              lineHeight: 1.75,
              color: 'var(--text-2)',
              background: 'var(--code-bg)',
              maxHeight: 'calc(100vh - 300px)',
              overflow: 'auto',
            }}
          >
            {tail.data ?? '加载中…'}
          </pre>
        </Card>
      )}

      <div className="stats" style={{ marginTop: 14, marginBottom: 0 }}>
        <div className="stat">
          <div className="stat__k">日志目录</div>
          <div className="stat__v" style={{ fontSize: 14, fontWeight: 500 }}>
            <span className="mono log-directory" title={files.data?.dir}>
              {files.data?.dir ?? '-'}
            </span>
          </div>
          <div className="stat__d">
            {files.data?.files.length ?? 0} 个文件 · 轮转保留{' '}
            {files.data?.files.filter((f) => !f.current).length ?? 0} 份
          </div>
        </div>
        <div className="stat stat--ok">
          <div className="stat__k">当前级别</div>
          <div className="stat__v" style={{ fontSize: 20 }}>
            {currentLevel}
          </div>
          <div className="stat__d">改级别立即生效，无需重启</div>
        </div>
        <div className="stat stat--warn">
          <div className="stat__k">最近写入</div>
          <div className="stat__v" style={{ fontSize: 20 }}>
            {files.data?.files.find((f) => f.current)?.modifiedAt
              ? relativeTime(files.data.files.find((f) => f.current)!.modifiedAt)
              : '—'}
          </div>
          <div className="stat__d">
            {formatBytes(files.data?.files.find((f) => f.current)?.bytes ?? 0)}
          </div>
        </div>
        <div className="stat stat--violet">
          <div className="stat__k">可查记录</div>
          <div className="stat__v" style={{ fontSize: 20 }}>
            {items.length}
          </div>
          <div className="stat__d">
            <Pill tone="neutral">{level}</Pill>
          </div>
        </div>
      </div>
    </div>
  );
}
