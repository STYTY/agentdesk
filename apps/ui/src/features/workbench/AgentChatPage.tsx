import { useEffect, useRef, useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { Button } from '@/components/ui/Button';
import { Icon } from '@/components/ui/Icon';
import { stateLabel } from '@/components/ui/Badge';
import { useJobStream } from '@/features/job-detail/useJobStream';
import { cancelJob, submitManualDiagnosis, uploadManualFile } from '@/lib/api';
import { formatClock } from '@/lib/format';
import { useToast } from '@/store/toast';
import {
  CAP_LABELS,
  attachmentType,
  useWorkbench,
  type AgentCitation,
  type AgentFile,
  type AgentMessage,
  type CapKey,
} from '@/store/workbench';

const CAP_KEYS: CapKey[] = ['rules', 'knowledge', 'code', 'mechanism', 'history'];
const SAMPLE_FILES: AgentFile[] = [
  { name: 'debug.log', size: '2.1 MB', type: '日志' },
  { name: 'index.agentdesk.json', size: '1.2 KB', type: '解析清单' },
  { name: 'profile.json', size: '1.2 KB', type: '配置' },
  { name: 'screenshot.png', size: '180 KB', type: '截图' },
];

function formatBytes(size: number): string {
  if (size >= 1_048_576) return `${(size / 1_048_576).toFixed(1)} MB`;
  if (size >= 1024) return `${Math.round(size / 1024)} KB`;
  return `${size} B`;
}

function caseStatusLabel(status: string): string {
  if (status === 'running') return '进行中';
  if (status === 'waiting') return '待补证';
  if (status === 'done') return '已完成';
  return '受阻';
}

function RealJobStatus({
  messageId,
  jobId,
  localCaseId,
  storedState,
  storedVerdict,
  storedSeverity,
  onOpen,
}: {
  messageId: string;
  jobId: string;
  localCaseId?: string;
  storedState?: string;
  storedVerdict?: string;
  storedSeverity?: string;
  onOpen: () => void;
}) {
  const wb = useWorkbench();
  const toast = useToast();
  const [cancelling, setCancelling] = useState(false);
  // REST snapshot + SSE tail (merged by seq in the shared job hook). This gives
  // the Agent card real live events instead of only a timer-based full poll.
  const { data, events, isError, streamStatus, refetch } = useJobStream(jobId, 1500);
  const job = data?.job;
  const state = job?.state ?? storedState;
  const verdict = job?.verdict ?? storedVerdict ?? '';
  const terminal = !!state && ['done', 'failed', 'blocked', 'canceled'].includes(state);
  const progress = job && typeof job.progress === 'number' ? Math.max(0, Math.min(100, Math.round(job.progress * 100))) : null;
  const softTimeout = !!state && !terminal && !!job && Date.now() - job.createdAt > 30_000;
  const handleCancel = async () => {
    setCancelling(true);
    try {
      await cancelJob(jobId);
      toast.push('ok', `已请求取消真实任务 ${jobId}`);
      await refetch();
    } catch (err) {
      toast.push('err', err instanceof Error ? err.message : '取消真实任务失败');
    } finally {
      setCancelling(false);
    }
  };
  useEffect(() => {
    if (!job) return;
    if (
      storedState === job.state &&
      storedVerdict === (job.verdict ?? undefined) &&
      storedSeverity === (job.severity ?? undefined)
    ) {
      return;
    }
    wb.applyRealJobResult(messageId, {
      state: job.state,
      verdict: job.verdict,
      severity: job.severity,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [job?.state, job?.verdict, job?.severity, storedState, storedVerdict, storedSeverity, messageId]);
  return (
    <span className="wb-realjob" title="来自真实引擎 /api/jobs/{id}">
      {localCaseId ? `${localCaseId} ↔ ` : ''}真实任务 {jobId} · {state ? stateLabel(state as Parameters<typeof stateLabel>[0]) : isError ? '状态暂不可用' : '读取中…'}
      {!terminal && progress != null ? ` · 进度 ${progress}%` : ''}
      {!terminal && events.length > 0 ? ` · 流事件 ${events.length}${streamStatus === 'live' ? '（SSE 实时）' : ''}` : ''}
      {softTimeout ? ' · 已超过 30s（保留本地草稿，可取消或查看真实任务）' : ''}
      {terminal
        ? ` · 真实结论：${verdict || '任务已结束，无结论文本'}`
        : verdict
          ? ` · 摘要：${verdict.replace(/\s+/g, ' ').slice(0, 48)}`
          : ''}
      {state && !terminal && (
        <button type="button" className="wb-link" disabled={cancelling} onClick={() => void handleCancel()}>
          {cancelling ? '取消中…' : '取消真实任务'}
        </button>
      )}
      <button type="button" className="wb-link" onClick={onOpen}>
        查看
      </button>
    </span>
  );
}

export function AgentChatPage() {
  const location = useLocation();
  const navigate = useNavigate();
  const toast = useToast();
  const wb = useWorkbench();
  const { agent } = wb;
  const conversation = agent.conversations.find((c) => c.id === agent.activeId) ?? agent.conversations[0];
  const [draft, setDraft] = useState('');
  const [pendingFiles, setPendingFiles] = useState<AgentFile[]>([]);
  const [pendingReal, setPendingReal] = useState<(File | null)[]>([]);
  const realFilesByMsg = useRef<Record<string, File[]>>({});
  const [source, setSource] = useState<AgentCitation | null>(null);
  const [realBusy, setRealBusy] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const messagesRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const incoming = (location.state as { draft?: string } | null)?.draft;
    if (incoming) setDraft(incoming);
  }, [location.key, location.state]);

  useEffect(() => {
    const el = messagesRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [conversation?.id, conversation?.messages.length]);

  const activeCase = (() => {
    if (!conversation) return null;
    for (let i = conversation.messages.length - 1; i >= 0; i -= 1) {
      const m = conversation.messages[i];
      if (m.role === 'agent' && m.caseId) return wb.cases.find((c) => c.id === m.caseId) ?? null;
    }
    return null;
  })();

  const addFiles = (files: AgentFile[], real: (File | null)[] = files.map(() => null)) => {
    if (!files.length) return;
    setPendingFiles((prev) => [...prev, ...files]);
    setPendingReal((prev) => [...prev, ...real]);
  };

  const onPickFiles = (list: FileList | null) => {
    if (!list) return;
    const picked = Array.from(list).slice(0, Math.max(0, 16 - pendingFiles.length));
    const next: AgentFile[] = picked.map((f) => ({
      name: f.name,
      size: formatBytes(f.size),
      type: attachmentType(f.name),
    }));
    addFiles(next, picked);
    if (list.length + pendingFiles.length > 16) toast.push('warn', '最多 16 个附件');
  };

  const send = () => {
    if (!draft.trim() && pendingFiles.length === 0) {
      toast.push('info', '先输入消息，或添加文件/清单');
      return;
    }
    const sent = wb.sendAgentMessage(draft, pendingFiles);
    const real = pendingReal.filter((f): f is File => f !== null);
    if (sent.userMessageId && real.length) realFilesByMsg.current[sent.userMessageId] = real;
    const autoText =
      draft.trim() ||
      (pendingFiles.length ? `诊断附件：${pendingFiles.map((f) => f.name).join('、')}` : '真实诊断');
    setDraft('');
    setPendingFiles([]);
    setPendingReal([]);
    // Automatic real diagnosis: every diagnosis reply is submitted to the real
    // engine immediately (no extra click). Answer/read-only replies stay local.
    if (sent.isDiagnosis && sent.agentMessageId) {
      void runRealDiagnosis({
        agentMessageId: sent.agentMessageId,
        text: autoText,
        localCaseId: sent.caseId,
        userMessageId: sent.userMessageId,
        navigateAfter: false,
      });
    }
  };

  const runRealDiagnosis = async (args: {
    agentMessageId: string;
    text: string;
    localCaseId?: string;
    userMessageId?: string;
    navigateAfter: boolean;
  }) => {
    const { agentMessageId, text, localCaseId, userMessageId, navigateAfter } = args;
    setRealBusy(agentMessageId);
    try {
      const realFiles = userMessageId ? realFilesByMsg.current[userMessageId] ?? [] : [];
      const uploaded: string[] = [];
      for (const file of realFiles) {
        const up = await uploadManualFile(file);
        uploaded.push(up.name);
      }
      const res = await submitManualDiagnosis(text, uploaded, localCaseId);
      wb.attachRealJob(agentMessageId, res.id);
      toast.push(
        'ok',
        navigateAfter
          ? `已提交真实诊断 ${res.id}${uploaded.length ? `（${uploaded.length} 个真实附件）` : ''}`
          : `已自动提交真实诊断 ${res.id}${uploaded.length ? `（${uploaded.length} 个真实附件）` : ''}，等待真实引擎结果…`,
      );
      if (navigateAfter) navigate(`/jobs/${res.id}`);
    } catch (err) {
      toast.push('err', err instanceof Error ? err.message : '提交真实诊断失败');
    } finally {
      setRealBusy(null);
    }
  };

  const submitRealDiagnosis = async (m: Extract<AgentMessage, { role: 'agent' }>) => {
    if (m.kind !== 'diagnosis') return;
    const idx = conversation.messages.findIndex((x) => x.id === m.id);
    const previous = [...conversation.messages.slice(0, Math.max(0, idx))].reverse().find((x) => x.role === 'user');
    const text =
      previous && previous.role === 'user' && previous.text.trim()
        ? previous.text.trim()
        : previous && previous.role === 'user' && previous.files.length
          ? `诊断附件：${previous.files.map((f) => f.name).join('、')}`
          : m.title;
    await runRealDiagnosis({
      agentMessageId: m.id,
      text,
      localCaseId: m.caseId,
      userMessageId: previous?.id,
      navigateAfter: true,
    });
  };

  const renderMessage = (m: AgentMessage) => {
    if (m.role === 'user') {
      return (
        <div key={m.id} className="wb-agmsg wb-agmsg--user">
          <div className="wb-agmsg__bubble">
            {m.text && <p>{m.text}</p>}
            {m.files.length > 0 && (
              <div className="wb-agmsg__files">
                {m.files.map((f, i) => (
                  <span key={`${f.name}-${i}`} className="wb-filechip">
                    <Icon name="file" size={11} />
                    {f.name}
                    <em>{f.type}</em>
                  </span>
                ))}
              </div>
            )}
          </div>
        </div>
      );
    }
    const realVerdict = m.kind === 'diagnosis' ? m.realVerdict : undefined;
    const hasRealVerdict = !!realVerdict;
    return (
      <div key={m.id} className="wb-agmsg wb-agmsg--agent">
        <span className="wb-agmsg__av">A</span>
        <div className="wb-agcard">
          <div className="wb-agcard__title">
            <b>{hasRealVerdict ? '真实引擎诊断结论' : m.title}</b>
            {m.kind === 'diagnosis' ? (
              <>
                <span className="tag tag--mention">
                  {hasRealVerdict ? '真实引擎结论' : m.realJobId ? '真实任务处理中 · 本地草稿' : '只读诊断'}
                </span>
                {m.caseId && <span className="tag">{m.caseId}</span>}
              </>
            ) : (
              <span className="tag">只读回答</span>
            )}
          </div>
          <p className="wb-agcard__summary">{hasRealVerdict ? realVerdict : m.summary}</p>
          {hasRealVerdict && (
            <p className="wb-agcard__body">本地预生成草稿已由真实引擎结果接管；真实诊断依据请在真实任务详情查看。</p>
          )}
          {!hasRealVerdict && m.body?.map((p) => (
            <p key={p} className="wb-agcard__body">
              {p}
            </p>
          ))}
          {!hasRealVerdict && <div className="wb-agcard__caps">
            {m.capabilities.map((c) => (
              <span key={c}>{c}</span>
            ))}
          </div>}
          {!hasRealVerdict && m.steps && m.steps.length > 0 && (
            <ol className="wb-agcard__steps">
              {m.steps.map((s) => (
                <li key={s}>{s}</li>
              ))}
            </ol>
          )}
          {!hasRealVerdict && m.findings && m.findings.length > 0 && (
            <ul className="wb-agcard__findings">
              {m.findings.map((f) => (
                <li key={f}>{f}</li>
              ))}
            </ul>
          )}
          {!hasRealVerdict && m.citations.length > 0 && (
            <div className="wb-agcard__cites">
              <span>依据</span>
              {m.citations.map((c, i) => (
                <button key={`${c.path}-${i}`} type="button" onClick={() => setSource(c)}>
                  {i + 1} {c.title}
                </button>
              ))}
            </div>
          )}
          <div className="wb-agcard__foot">
            {m.caseId && (
              <Button size="sm" variant="primary" icon="layers" onClick={() => navigate(`/ask?q=${encodeURIComponent(m.caseId!)}`)}>
                查看问题单 {m.caseId}
              </Button>
            )}
            {m.kind === 'diagnosis' && (
              <Button
                size="sm"
                icon="play"
                disabled={realBusy === m.id || !!m.realJobId}
                title={
                  m.realJobId
                    ? '已提交到真实引擎'
                    : '提交到真实引擎（包含本次会话通过文件选择器选中的真实文件；示例附件仅元数据，重载后仅文本）'
                }
                onClick={() => void submitRealDiagnosis(m)}
              >
                {realBusy === m.id ? '提交中…' : m.realJobId ? '已提交真实诊断' : '提交真实诊断'}
              </Button>
            )}
            {m.kind === 'answer' && m.query && (
              <Button size="sm" onClick={() => navigate(`/ask?q=${encodeURIComponent(m.query!)}`)}>
                在查询与问询中继续
              </Button>
            )}
            <span className="wb-agcard__note">
              {!hasRealVerdict && m.kind === 'diagnosis' && m.confidence != null ? `置信度 ${m.confidence.toFixed(2)} · ` : ''}
              {m.kind === 'diagnosis' ? (hasRealVerdict ? '真实引擎结果（本地草稿已隐藏）' : '不执行写操作') : '只读回答 · 未创建问题单'}
            </span>
            {m.kind === 'diagnosis' && m.realJobId && (
              <RealJobStatus
                messageId={m.id}
                jobId={m.realJobId}
                localCaseId={m.caseId}
                storedState={m.realState}
                storedVerdict={m.realVerdict}
                storedSeverity={m.realSeverity}
                onOpen={() => navigate(`/jobs/${m.realJobId}`)}
              />
            )}
          </div>
        </div>
      </div>
    );
  };

  return (
    <div className="wb-agent-page">
      <div className="wb-head wb-head--compact">
        <div>
          <h1>Agent 对话</h1>
          <p>直接对 Agent 说话：发消息、日志、清单、压缩包或截图，由它调用本机能力做诊断</p>
        </div>
        <div className="wb-head__actions">
          <span className="wb-chip wb-chip--static">
            <Icon name="layers" size={13} />
            {wb.persistence === 'offline' ? '引擎未连接 · 状态仅本会话' : '本地持久化 · 合成诊断演示'}
          </span>
          <Link to="/workbench" className="wb-chip">
            <Icon name="chevronLeft" size={13} />
            命令中心
          </Link>
        </div>
      </div>

      <div className="wb-agent-grid">
        <aside className="wb-col wb-convlist">
          <div className="wb-col__h">
            <b>对话</b>
            <Button
              size="sm"
              icon="plus"
              onClick={() => {
                wb.newConversation();
                setDraft('');
                setPendingFiles([]);
                setPendingReal([]);
              }}
            >
              新对话
            </Button>
          </div>
          <div className="wb-convlist__body">
            {agent.conversations.map((c) => (
              <button
                key={c.id}
                type="button"
                className={`wb-conv ${c.id === conversation.id ? 'is-active' : ''}`}
                onClick={() => wb.selectConversation(c.id)}
              >
                <b>{c.title}</b>
                <span>
                  {formatClock(c.updatedAt)} · {c.messages.length} 条消息
                </span>
              </button>
            ))}
          </div>
        </aside>

        <section className="wb-col wb-thread">
          <div className="wb-col__h">
            <b>{conversation.title}</b>
            <span className="tag tag--mention">与 Agent 对话</span>
            <span className="wb-col__h-note">文件仅本地处理 · 原型不上传</span>
          </div>
          <div className="wb-agmsgs" ref={messagesRef}>
            {conversation.messages.length === 0 ? (
              <div className="wb-empty wb-empty--pad">
                给 Agent 发一条消息，或添加日志/清单/截图开始诊断。
                <br />
                它可以使用：证据解析、本地规则、知识检索、代码仓库、机制问询、历史问题。
              </div>
            ) : (
              conversation.messages.map(renderMessage)
            )}
          </div>
          <div className="wb-composer">
            <div className="wb-composer__attachments">
              {pendingFiles.length > 0 ? (
                pendingFiles.map((f, i) => (
                  <span key={`${f.name}-${i}`} className="wb-filechip">
                    <Icon name="file" size={11} />
                    {f.name}
                    <em>{f.type}</em>
                    <button
                      type="button"
                      aria-label={`移除 ${f.name}`}
                    onClick={() => {
                      setPendingFiles((prev) => prev.filter((_, idx) => idx !== i));
                      setPendingReal((prev) => prev.filter((_, idx) => idx !== i));
                    }}
                    >
                      ×
                    </button>
                  </span>
                ))
              ) : (
                <span className="wb-composer__hint">
                  还没有待发文件。支持：文本、.log/.txt/.jsonl、.agentdesk.json 清单、.zip 清单包、.png/.jpg 截图
                </span>
              )}
              {SAMPLE_FILES.map((f) => (
                <button
                  key={f.name}
                  type="button"
                  className="wb-sample"
                  onClick={() => addFiles([f])}
                  title="添加示例附件（仅读取名称/大小/类型）"
                >
                  + {f.name === 'index.agentdesk.json' ? '清单' : f.name.replace('.', ' ').split(' ')[0]}
                </button>
              ))}
            </div>
            <div className="wb-composer__row">
              <textarea
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.shiftKey) {
                    e.preventDefault();
                    send();
                  }
                }}
                placeholder="给 Agent 发消息，或把日志/清单拖到这里…（Enter 发送，Shift+Enter 换行）"
                aria-label="给 Agent 的消息"
              />
              <Button icon="file" onClick={() => fileRef.current?.click()}>
                文件
              </Button>
              <Button variant="primary" icon="arrowRight" onClick={send}>
                发送
              </Button>
              <input
                ref={fileRef}
                type="file"
                multiple
                hidden
                accept=".log,.txt,.jsonl,.json,.agentdesk.json,.zip,.png,.jpg,.jpeg"
                onChange={(e) => {
                  onPickFiles(e.target.files);
                  e.target.value = '';
                }}
              />
            </div>
            <p className="wb-composer__foot">
              Agent 会用当前程序能力做只读诊断；生成的问题单可在查询与问询里查看。知识文档当前仅支持导入与只读查看。
            </p>
          </div>
        </section>

        <aside className="wb-col wb-agent-context">
          <div className="wb-col__h">
            <b>诊断上下文</b>
            <span className="tag">{conversation.id}</span>
          </div>
          <div className="wb-ctxbody">
            <div className="wb-ctxsec">
              <h4>最近的问题单</h4>
              {activeCase ? (
                <div className="wb-casecard">
                  <span className="wb-mono wb-accent">{activeCase.id}</span>
                  <b>{activeCase.title}</b>
                  <span className="wb-muted">
                    {activeCase.source} · {activeCase.device} · {caseStatusLabel(activeCase.status)}
                  </span>
                  <Button size="sm" variant="primary" onClick={() => navigate(`/ask?q=${encodeURIComponent(activeCase.id)}`)}>
                    查看问题单
                  </Button>
                </div>
              ) : (
                <p className="wb-muted">还没有问题单；发一条诊断消息或添加文件。</p>
              )}
            </div>

            <div className="wb-ctxsec">
              <h4>可用能力（影响下一次回复）</h4>
              <div className="wb-caps">
                {CAP_KEYS.map((key) => (
                  <button
                    key={key}
                    type="button"
                    role="switch"
                    aria-checked={agent.caps[key]}
                    className={`wb-cap ${agent.caps[key] ? 'is-on' : ''}`}
                    onClick={() => wb.toggleCap(key)}
                  >
                    <span className="wb-cap__dot" />
                    {CAP_LABELS[key]}
                  </button>
                ))}
              </div>
            </div>

            <div className="wb-ctxsec">
              <h4>支持的消息与文件</h4>
              <p className="wb-muted">
                文本、<code>.log/.txt/.jsonl</code> 日志、<code>.agentdesk.json</code> 解析清单、
                <code>.zip</code> 清单包、<code>.png/.jpg</code> 截图。原型只读取文件名/大小/类型，
                不读取二进制内容；文件不会发送到外部。
              </p>
            </div>

            <div className="wb-ctxsec">
              <h4>边界</h4>
              <p className="wb-muted">
                只读诊断；不会执行写操作，不会把文件发送到外部。问题单由 Agent 诊断产生；
                对话、能力开关与本地问题单已持久化到当前工作区 SQLite；诊断/模型回复仍是本地合成演示，尚未接入真实 Agent。
              </p>
            </div>
          </div>
        </aside>
      </div>

      {source && (
        <div className="wb-modal-mask" onClick={() => setSource(null)}>
          <div className="wb-modal" onClick={(e) => e.stopPropagation()} role="dialog" aria-modal="true">
            <div className="wb-modal__h">
              <b>{source.title}</b>
              <button type="button" className="icon-btn" onClick={() => setSource(null)} aria-label="关闭">
                <Icon name="close" size={13} />
              </button>
            </div>
            <div className="wb-modal__meta">
              <span className="tag">{source.cat}</span>
              {source.repo && <span className="tag tag--mention">{source.repo}</span>}
              <span className="wb-mono">{source.path}</span>
            </div>
            <pre className="wb-snippet">{source.snippet}</pre>
            <div className="wb-modal__actions">
              <Button
                size="sm"
                icon="copy"
                onClick={() => {
                  void navigator.clipboard?.writeText(source.path).catch(() => undefined);
                  toast.push('ok', '路径已复制');
                }}
              >
                复制路径
              </Button>
              <Button size="sm" variant="primary" onClick={() => setSource(null)}>
                关闭
              </Button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
