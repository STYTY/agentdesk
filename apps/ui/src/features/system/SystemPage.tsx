import { Button } from '@/components/ui/Button';
import { Icon } from '@/components/ui/Icon';
import { Card, CardHeader } from '@/components/ui/Card';
import { Pill } from '@/components/ui/Badge';
import { Empty, SkeletonRows } from '@/components/ui/Empty';
import { useSystemQuery } from './useSystem';
import { useAgentQuery, useSetAgentMode } from '@/features/agent/useAgent';
import { useQuery } from '@tanstack/react-query';
import { fetchConfig, fetchSchema } from '@/lib/api';
import { formatClock, formatElapsed, formatNumber, relativeTime } from '@/lib/format';

export function SystemPage() {
  const { data, isLoading, isError, refetch, isFetching } = useSystemQuery();
  const agent = useAgentQuery();
  const setMode = useSetAgentMode();
  const schema = useQuery({ queryKey: ['schema'], queryFn: fetchSchema, refetchInterval: 15_000 });
  const cfg = useQuery({ queryKey: ['config'], queryFn: fetchConfig, refetchInterval: 15_000 });

  if (isLoading) {
    return (
      <div className="page">
        <div className="ph">
          <div className="ph__text">
            <h1>系统状态</h1>
          </div>
        </div>
        <SkeletonRows rows={4} height={100} />
      </div>
    );
  }

  if (isError || !data) {
    return (
      <div className="page">
        <div className="card">
          <Empty icon="alert" title="引擎不可达" hint="确认 mock engine 在 127.0.0.1:8021 运行" />
        </div>
      </div>
    );
  }

  const busy = data.pool.filter((s) => s.state === 'busy').length;
  const queueMax = Math.max(data.queue.capacity, data.queue.depth, 1);

  return (
    <div className="page">
      <div className="ph">
        <div className="ph__text">
          <h1>系统状态</h1>
          <p>CLI 接入 · ACP 进程池 · 任务队列 · 策略引擎</p>
        </div>
        <div className="ph__actions">
          <Pill tone={busy >= data.queue.capacity ? 'warn' : 'ok'} icon="check">
            {busy >= data.queue.capacity ? '槽位已满' : '全部正常'}
          </Pill>
          <Button icon="refresh" onClick={() => void refetch()} disabled={isFetching}>
            刷新
          </Button>
          <Button icon="network">重连 CLI</Button>
        </div>
      </div>

      <div className="sys-grid">
        <Card>
          <CardHeader
            title="Agent 后端"
            sub="切换诊断由谁执行"
            right={
              <Pill tone={agent.data?.available ? 'ok' : 'warn'}>
                {agent.data?.available ? 'opencode 可用' : '仅确定性 skill'}
              </Pill>
            }
          />
          <div className="health">
            <div className="h-row">
              <span className="h-row__k">当前模式</span>
              <span className="h-row__v">
                <div className="mode-switch">
                  <button
                    className={agent.data?.mode === 'skill' ? 'on' : ''}
                    onClick={() => setMode.mutate('skill')}
                    disabled={setMode.isPending}
                  >
                    确定性 skill
                  </button>
                  <button
                    className={agent.data?.mode === 'opencode' ? 'on' : ''}
                    onClick={() => setMode.mutate('opencode')}
                    disabled={setMode.isPending || !agent.data?.available}
                    title={agent.data?.available ? '' : '未找到 opencode 可执行文件'}
                  >
                    真 ACP (opencode)
                  </button>
                </div>
              </span>
              <span className="h-row__ok">{agent.data?.mode}</span>
            </div>
            <div className="h-row">
              <span className="h-row__k">可执行文件</span>
              <span className="h-row__v" title={agent.data?.opencodePath ?? ''}>
                {agent.data?.opencodePath ?? '未找到'}
              </span>
              <span className="h-row__ok">ACP v1</span>
            </div>
            <div className="h-row">
              <span className="h-row__k">已装载 skill</span>
              <span className="h-row__v">{agent.data?.skills ?? 0} 个</span>
              <span className="h-row__ok">热加载</span>
            </div>
            <div className="h-row">
              <span className="h-row__k">最近错误</span>
              <span
                className="h-row__v"
                style={{ color: agent.data?.lastError ? 'var(--warn)' : 'var(--text-4)' }}
                title={agent.data?.lastError ?? ''}
              >
                {agent.data?.lastError ?? '无'}
              </span>
              <span className="h-row__ok">—</span>
            </div>
          </div>
        </Card>

        <Card>
          <CardHeader
            title="ACP Agent 进程池"
            sub={`预热 ${data.pool.length} · 占用 ${busy}`}
            right={<Pill tone="accent">{formatElapsed(data.uptimeMs)} 运行</Pill>}
          />
          <div className="pool">
            {data.pool.map((s) => (
              <div className={`slot slot--${s.state}`} key={s.slot}>
                <div className="slot__t">
                  <b>slot-{s.slot}</b>
                  <span className={`slot__st slot__st--${s.state}`}>
                    {s.state === 'busy' ? 'BUSY' : s.state === 'idle' ? 'IDLE' : 'STARTING'}
                  </span>
                </div>
                <div className="slot__m">
                  pid <em>{s.pid}</em>
                  {s.sessionId ? (
                    <>
                      {' · '}
                      {s.sessionId}
                    </>
                  ) : (
                    <> · 已预热，等待 session/new</>
                  )}
                  {s.jobId && (
                    <>
                      <br />
                      <em>{s.jobId}</em> · 已运行 {formatElapsed(s.uptimeMs)}
                    </>
                  )}
                </div>
              </div>
            ))}
          </div>
        </Card>

        <Card>
          <CardHeader title="聊天 CLI 接入" sub={`${data.cli.mode} 模式 · ${data.cli.intervalMs}ms 轮询`} />
          <div className="health">
            <div className="h-row">
              <span className="h-row__k">连接状态</span>
              <span className="h-row__v">{data.cli.status}</span>
              <span className="h-row__ok">
                <Icon name="check" size={11} /> 正常
              </span>
            </div>
            <div className="h-row">
              <span className="h-row__k">CLI 版本</span>
              <span className="h-row__v">{data.cli.version}</span>
              <span className="h-row__ok">ok</span>
            </div>
            <div className="h-row">
              <span className="h-row__k">最后轮询</span>
              <span className="h-row__v">{Math.round(data.cli.lastPollMsAgo)}ms 前</span>
              <span className="h-row__ok">延迟 {data.cli.latencyMs}ms</span>
            </div>
            <div className="h-row">
              <span className="h-row__k">游标</span>
              <span className="h-row__v">msg #{data.cli.cursor}</span>
              <span className="h-row__ok">连续</span>
            </div>
            <div className="h-row">
              <span className="h-row__k">今日拉取</span>
              <span className="h-row__v">{formatNumber(data.cli.fetchedToday)} 条</span>
              <span className="h-row__ok">去重 {data.cli.duplicates}</span>
            </div>
            <div className="h-row">
              <span className="h-row__k">最近错误</span>
              <span className="h-row__v" style={{ color: 'var(--text-4)' }}>
                {data.cli.lastError ?? '无'}
              </span>
              <span className="h-row__ok">—</span>
            </div>
          </div>
        </Card>

        <Card>
          <CardHeader
            title="任务队列"
            sub={`深度 ${data.queue.depth} · 并发上限 ${data.queue.capacity}`}
          />
          <div className="qdepth">
            <div className="qd">
              <span className="qd__nm">高</span>
              <span className="qd__track">
                <span
                  className="qd__fill"
                  style={{
                    width: `${(data.queue.high / queueMax) * 100}%`,
                    background: 'var(--err)',
                  }}
                />
              </span>
              <span className="qd__vl">{data.queue.high}</span>
            </div>
            <div className="qd">
              <span className="qd__nm">普通</span>
              <span className="qd__track">
                <span
                  className="qd__fill"
                  style={{
                    width: `${Math.max(2, (data.queue.normal / queueMax) * 100)}%`,
                    background: 'var(--accent)',
                  }}
                />
              </span>
              <span className="qd__vl">{data.queue.normal}</span>
            </div>
            <div className="qd">
              <span className="qd__nm">低</span>
              <span className="qd__track">
                <span
                  className="qd__fill"
                  style={{
                    width: `${(data.queue.low / queueMax) * 100}%`,
                    background: 'var(--text-3)',
                  }}
                />
              </span>
              <span className="qd__vl">{data.queue.low}</span>
            </div>
            <div className="footer-stats">
              <span>
                等待 <b>{data.queue.depth}</b>
              </span>
              <span>
                运行 <b style={{ color: 'var(--accent)' }}>{data.queue.running}</b>
              </span>
              <span>
                今日拒绝 <b>{data.queue.rejectedToday}</b>
              </span>
            </div>
          </div>
        </Card>

        <Card>
          <CardHeader
            title="策略引擎"
            sub="never-ask"
            right={<Pill tone="violet" icon="shieldCheck">{data.policy.mode}</Pill>}
          />
          <div className="health">
            <div className="h-row">
              <span className="h-row__k">生效规则</span>
              <span className="h-row__v">
                {data.policy.rulesActive} / {data.policy.rulesTotal}
              </span>
              <span className="h-row__ok">
                <Icon name="check" size={11} /> 兜底启用
              </span>
            </div>
            <div className="h-row">
              <span className="h-row__k">累计裁决</span>
              <span className="h-row__v">{data.policy.decisionsTotal}</span>
              <span className="h-row__ok">{data.policy.decisionsPerMin}/min</span>
            </div>
            <div className="h-row">
              <span className="h-row__k">P99 耗时</span>
              <span className="h-row__v">{data.policy.p99DecidedMs.toFixed(2)}ms</span>
              <span className="h-row__ok">远低于阻塞阈值</span>
            </div>
            <div className="h-row">
              <span className="h-row__k">人工介入</span>
              <span className="h-row__v">{data.policy.humanInterventions}</span>
              <span className="h-row__ok">
                <Icon name="check" size={11} /> 0
              </span>
            </div>
          </div>
        </Card>

        <Card>
          <CardHeader
            title="最近事件"
            right={<span className="sub mono">{formatClock(Date.now())}</span>}
          />
          <div className="evlog">
            {data.events.length === 0 ? (
              <Empty icon="message" title="暂无事件" />
            ) : (
              data.events.map((ev, i) => (
                <div className="ev" key={`${ev.at}-${i}`}>
                  <span className="ev__t">{formatClock(ev.at)}</span>
                  <span className={`ev__lv ev__lv--${ev.level}`}>{ev.level.toUpperCase()}</span>
                  <span className="ev__m" title={ev.msg}>
                    {ev.msg}
                  </span>
                </div>
              ))
            )}
          </div>
        </Card>

        <Card>
          <CardHeader
            title="数据版本"
            sub="启动时备份 → 迁移 → 校验"
            right={
              <Pill tone={schema.data?.healthy ? 'ok' : 'warn'}>
                v{schema.data?.version ?? '—'} / v{schema.data?.target ?? '—'}
              </Pill>
            }
          />
          <div className="health">
            <div className="h-row">
              <span className="h-row__k">Schema</span>
              <span className="h-row__v">
                v{schema.data?.version ?? '-'} → 目标 v{schema.data?.target ?? '-'}
              </span>
              <span className="h-row__ok">
                {schema.data?.healthy ? '一致' : '待检查'}
              </span>
            </div>
            <div className="h-row">
              <span className="h-row__k">上次迁移</span>
              <span className="h-row__v" title={schema.data?.migration?.applied?.join('; ') ?? ''}>
                {schema.data?.migration
                  ? `v${schema.data.migration.from} → v${schema.data.migration.to} · ${
                      schema.data.migration.applied.length
                    } 步`
                  : '本次启动无需迁移'}
              </span>
              <span className="h-row__ok">
                {schema.data?.migration?.restored ? '已回滚' : 'ok'}
              </span>
            </div>
            <div className="h-row">
              <span className="h-row__k">备份</span>
              <span className="h-row__v">
                {schema.data?.backups.length ?? 0} 份
                {schema.data?.backups[0] ? ` · 最新 ${schema.data.backups[0].name}` : ''}
              </span>
              <span className="h-row__ok">可 --rollback</span>
            </div>
            <div className="h-row">
              <span className="h-row__k">配置修复</span>
              <span
                className="h-row__v"
                style={{ color: schema.data?.configNotes.length ? 'var(--warn)' : 'var(--text-4)' }}
                title={schema.data?.configNotes.join('; ') ?? ''}
              >
                {schema.data?.configNotes.length
                  ? `${schema.data.configNotes.length} 项被自动修正`
                  : '无'}
              </span>
              <span className="h-row__ok">—</span>
            </div>
          </div>
        </Card>

        <Card>
          <CardHeader title="优化开关" sub="异地调参前先确认这几个值" />
          <div className="health">
            <div className="h-row">
              <span className="h-row__k">prompt 模板</span>
              <span className="h-row__v mono">{cfg.data?.config.promptVersion ?? '-'}</span>
              <span className="h-row__ok">v2 = 证据包</span>
            </div>
            <div className="h-row">
              <span className="h-row__k">诊断快照</span>
              <span className="h-row__v">{cfg.data?.config.snapshotEnabled ? '开启' : '关闭'}</span>
              <span className="h-row__ok">评测依赖</span>
            </div>
            <div className="h-row">
              <span className="h-row__k">agent 模式</span>
              <span className="h-row__v mono">{cfg.data?.config.agentMode ?? '-'}</span>
              <span className="h-row__ok">skill / opencode</span>
            </div>
            <div className="h-row">
              <span className="h-row__k">日志级别</span>
              <span className="h-row__v mono">{cfg.data?.config.logLevel ?? '-'}</span>
              <span className="h-row__ok">{cfg.data?.workspace ? '数据目录已解析' : '数据目录未知'}</span>
            </div>
          </div>
        </Card>

        <Card>
          <CardHeader title="引擎信息" />
          <div className="health">
            <div className="h-row">
              <span className="h-row__k">运行时长</span>
              <span className="h-row__v">{formatElapsed(data.uptimeMs)}</span>
              <span className="h-row__ok">稳定</span>
            </div>
            <div className="h-row">
              <span className="h-row__k">审批策略</span>
              <span className="h-row__v">never-ask</span>
              <span className="h-row__ok">无人工环路</span>
            </div>
            <div className="h-row">
              <span className="h-row__k">ACP 协议</span>
              <span className="h-row__v">JSON-RPC over stdio (v1)</span>
              <span className="h-row__ok">ok</span>
            </div>
            <div className="h-row">
              <span className="h-row__k">数据刷新</span>
              <span className="h-row__v">{relativeTime(data.events[0]?.at)}</span>
              <span className="h-row__ok">5s 轮询</span>
            </div>
          </div>
        </Card>
      </div>
    </div>
  );
}

