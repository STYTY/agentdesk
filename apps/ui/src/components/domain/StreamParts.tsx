/**
 * Stream parts that are specific to the diagnosis pipeline:
 * the parsed log file, the agent's decision to diagnose, and the skill run.
 *
 * These are rendered inline in the conversation so the reader can see *why* the
 * agent acted, not just what it concluded.
 */
import { Icon } from '@/components/ui/Icon';
import { RichText } from './RichText';
import { formatBytes } from '@/lib/format';
import type { Citation, FileFacts, Finding } from '@/lib/types';

/* ── conversation aggregation ───────────────────────────────────── */

export function ConversationCard({
  messages,
  windowMs,
}: {
  messages: string[];
  windowMs: number;
}) {
  return (
    <div className="ctx">
      <span className="ctx__label">对话聚合</span>
      <span className="ctx__item">
        <Icon name="layers" size={11} />
        合并 <b>{messages.length}</b> 条
      </span>
      <span className="ctx__item">
        <Icon name="clock" size={11} />
        静默 {Math.round(windowMs / 1000)}s 后结算
      </span>
      {messages.slice(0, 3).map((m, i) => (
        <span className="ctx__item" key={i} title={m}>
          {m.slice(0, 18)}
          {m.length > 18 ? '…' : ''}
        </span>
      ))}
    </div>
  );
}

/* ── knowledge citations (no log attachment) ─────────────────────── */

export function KnowledgeCard({
  reason,
  citations,
}: {
  reason: string;
  citations: Citation[];
}) {
  return (
    <div className="fcard">
      <div className="fcard__h">
        <span className="fcard__ic">
          <Icon name="database" size={12} />
        </span>
        <span className="fcard__name">知识检索</span>
        <span className="fcard__meta">code / docs</span>
        <span className="fcard__sep" />
        <span className="fcard__stat">{citations.length} 处依据</span>
      </div>
      <div className="fcard__b">
        <div className="fcard__label">{reason}</div>
        {citations.length === 0 ? (
          <div style={{ fontSize: 13, color: 'var(--text-3)' }}>
            没有匹配片段，检查 docsDir / repos 配置
          </div>
        ) : (
          citations.slice(0, 6).map((c, i) => (
            <div className="fcard__sig" key={`${c.source}-${c.path}-${i}`}>
              <span className="fcard__n">{c.score}</span>
              <code title={c.snippet}>
                {c.source}:{c.path}:{c.line} — {c.snippet}
              </code>
            </div>
          ))
        )}
      </div>
    </div>
  );
}

/* ── uploaded + parsed file ─────────────────────────────────────── */

export function FileFactsCard({ file }: { file: FileFacts }) {
  return (
    <div className="fcard">
      <div className="fcard__h">
        <span className="fcard__ic">
          <Icon name="file" size={12} />
        </span>
        <span className="fcard__name">{file.name}</span>
        <span className="fcard__meta">{formatBytes(file.sizeBytes)}</span>
        <span className="fcard__sep" />
        <span className="fcard__stat">{file.lines} 行</span>
        {file.errorLines > 0 && (
          <span className="fcard__stat fcard__stat--err">{file.errorLines} ERROR</span>
        )}
        {file.warnLines > 0 && (
          <span className="fcard__stat fcard__stat--warn">{file.warnLines} WARN</span>
        )}
      </div>
      {file.topSignatures.length > 0 && (
        <div className="fcard__b">
          <div className="fcard__label">高频错误签名</div>
          {file.topSignatures.slice(0, 3).map(([sig, n]) => (
            <div className="fcard__sig" key={sig}>
              <span className="fcard__n">×{n}</span>
              <code>{sig}</code>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/* ── the agent decides this needs diagnosing ────────────────────── */

export function ThoughtBlock({ text }: { text: string }) {
  return (
    <div className="thought">
      <span className="thought__ic">
        <Icon name="zap" size={11} />
      </span>
      <div className="thought__b">
        <span className="thought__tag">判断</span>
        <RichText text={text} />
      </div>
    </div>
  );
}

/* ── skill run ──────────────────────────────────────────────────── */

const SEV_CLS: Record<string, string> = {
  critical: 'crit',
  high: 'hi',
  medium: 'md',
  low: 'lo',
};

export function SkillCard({
  name,
  description,
  reason,
  findings,
  steps,
}: {
  name: string;
  description: string;
  reason: string;
  findings: Finding[];
  steps: number;
}) {
  return (
    <div className="skill">
      <div className="skill__h">
        <span className="skill__ic">
          <Icon name="layers" size={12} />
        </span>
        <span className="skill__tag">SKILL</span>
        <b>{name}</b>
        <span className="skill__meta">
          {steps} 步规则 · 命中 {findings.length} 项
        </span>
      </div>
      <div className="skill__b">
        <div className="skill__desc">{description}</div>
        <div className="skill__reason">
          <Icon name="arrowRight" size={10} />
          {reason}
        </div>
        {findings.length > 0 && (
          <div className="skill__findings">
            {findings.map((f) => (
              <div className="finding" key={f.stepId}>
                <span className={`finding__sev finding__sev--${SEV_CLS[f.severity] ?? 'lo'}`}>
                  {f.severity.toUpperCase()}
                </span>
                <div className="finding__c">
                  <div className="finding__t">
                    {f.title} <span className="finding__hits">×{f.hits}</span>
                  </div>
                  <div className="finding__m">
                    <RichText text={f.message} />
                  </div>
                  {f.samples.length > 0 && (
                    <div className="finding__samples">
                      {f.samples.map((s, i) => (
                        <code key={i}>{s}</code>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
        {findings.length === 0 && (
          <div className="skill__none">所有规则均未命中，日志里没有该 skill 认识的故障特征。</div>
        )}
      </div>
    </div>
  );
}


