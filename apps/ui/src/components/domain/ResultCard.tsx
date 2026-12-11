import { Icon } from '@/components/ui/Icon';
import { RichText } from './RichText';
import type { JobEvent } from '@/lib/types';

type ResultEvent = Extract<JobEvent, { type: 'result' }>;

const SEV_LABEL: Record<string, string> = {
  low: 'LOW',
  medium: 'MEDIUM',
  high: 'HIGH',
  critical: 'CRITICAL',
};

export function ResultCard({ ev }: { ev: ResultEvent }) {
  return (
    <div className={`result result--${ev.severity}`}>
      <div className="result__h">
        <Icon name="shieldCheck" size={13} />
        {ev.title}
        <span className="result__sev">{SEV_LABEL[ev.severity] ?? ev.severity}</span>
      </div>
      <div className="result__b">
        <div className="result__sec">根因</div>
        <div>
          <RichText text={ev.rootCause} />
        </div>

        <div className="result__sec">建议动作</div>
        <div className="actions">
          {ev.actions.map((a) => (
            <div className="action" key={`${a.level}-${a.text}`}>
              <span className={`action__lvl action__lvl--${a.level}`}>{a.level}</span>
              <span className="action__txt">
                <RichText text={a.text} />
              </span>
              <span className="action__owner">{a.owner}</span>
            </div>
          ))}
        </div>

        {ev.policyNote ? (
          <div className="result__note">
            <Icon name="shield" size={12} />
            <span>
              <RichText text={ev.policyNote} />
            </span>
          </div>
        ) : null}

        {ev.attachments.length > 0 && (
          <div
            style={{
              display: 'flex',
              gap: 6,
              flexWrap: 'wrap',
              marginTop: 10,
              alignItems: 'center',
            }}
          >
            <span className="meta-sm">附件</span>
            {ev.attachments.map((a) => (
              <span className="tag" key={a}>
                <Icon name="file" size={10} />
                {a}
              </span>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
