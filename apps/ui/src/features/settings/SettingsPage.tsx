/**
 * 设置：代码库（诊断引用来源）与聊天白名单。
 *
 * 二者都落在 config 上，保存走 POST /api/config；白名单为空表示不限制，
 * 代码库改动对下一次知识检索生效（索引按 mtime 增量重建）。
 */
import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Button } from '@/components/ui/Button';
import { Card, CardHeader } from '@/components/ui/Card';
import { Icon } from '@/components/ui/Icon';
import { useToast } from '@/store/toast';
import {
  fetchConfig,
  fetchKnowledgeHealth,
  patchConfig,
  searchKnowledge,
  type ChatWhitelist,
  type RepoSpec,
} from '@/lib/api';
import type { Citation } from '@/lib/types';

function emptyRepo(): RepoSpec {
  return { name: '', path: null, url: null, branch: null, kind: 'code' };
}

export function SettingsPage() {
  const qc = useQueryClient();
  const toast = useToast();
  const cfgQ = useQuery({ queryKey: ['config'], queryFn: fetchConfig });
  const healthQ = useQuery({
    queryKey: ['knowledge-health'],
    queryFn: fetchKnowledgeHealth,
    staleTime: 10_000,
  });

  const [repos, setRepos] = useState<RepoSpec[]>([]);
  const [wl, setWl] = useState<ChatWhitelist>({ users: [], channels: [] });
  const [loaded, setLoaded] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [query, setQuery] = useState('');
  const [hits, setHits] = useState<Citation[]>([]);
  const [searching, setSearching] = useState(false);

  useEffect(() => {
    if (cfgQ.data && !loaded) {
      const c = cfgQ.data.config;
      setRepos((c.repos ?? []).map((r) => ({ ...r })));
      setWl(c.chatWhitelist ?? { users: [], channels: [] });
      setLoaded(true);
    }
  }, [cfgQ.data, loaded]);

  const healthByName = useMemo(() => {
    const map = new Map<string, string | null>();
    for (const r of healthQ.data?.roots ?? []) {
      if (r.name) map.set(r.name, r.resolved ?? null);
    }
    return map;
  }, [healthQ.data]);

  const save = useMutation({
    mutationFn: () => patchConfig({ repos, chatWhitelist: wl }),
    onSuccess: () => {
      setDirty(false);
      void qc.invalidateQueries({ queryKey: ['config'] });
      void qc.invalidateQueries({ queryKey: ['knowledge-health'] });
      toast.push('ok', '设置已保存');
    },
    onError: (e) => toast.push('err', `保存失败：${(e as Error).message}`),
  });

  const touchRepo = (i: number, patch: Partial<RepoSpec>) => {
    setRepos((list) => list.map((r, idx) => (idx === i ? { ...r, ...patch } : r)));
    setDirty(true);
  };
  const removeRepo = (i: number) => {
    setRepos((list) => list.filter((_, idx) => idx !== i));
    setDirty(true);
  };
  const addRepo = () => {
    setRepos((list) => [...list, emptyRepo()]);
    setDirty(true);
  };

  const setWhitelist = (next: ChatWhitelist) => {
    setWl(next);
    setDirty(true);
  };

  const runSearch = async () => {
    const q = query.trim();
    if (!q) return;
    setSearching(true);
    try {
      const r = await searchKnowledge(q, 5);
      setHits(r.citations ?? []);
      if (!r.count) toast.push('info', '没有命中任何引用');
    } catch {
      toast.push('err', '检索失败（引擎是否在运行？）');
    } finally {
      setSearching(false);
    }
  };

  return (
    <div className="page">
      <div className="ph">
        <div className="ph__text">
          <h1>设置</h1>
          <p>代码库用于诊断引用；白名单控制哪些人和频道可以触发诊断</p>
        </div>
        <div className="ph__actions">
          {dirty && <span className="meta-sm">有未保存的修改</span>}
          <Button
            variant="primary"
            icon="check"
            disabled={!dirty || save.isPending}
            onClick={() => save.mutate()}
          >
            {save.isPending ? '保存中…' : '保存'}
          </Button>
        </div>
      </div>

      <Card>
        <CardHeader
          title="代码库（诊断用）"
          sub={`${repos.length} 个来源 · 知识检索会在这里找 path:line 引用`}
          right={
            <Button icon="plus" onClick={addRepo}>
              添加代码库
            </Button>
          }
        />
        <div className="card__b" style={{ display: 'grid', gap: 12 }}>
          {repos.length === 0 && (
            <div className="meta-sm">
              还没有代码库。加一个本地路径或 Git URL，诊断时就能引用源码行。
            </div>
          )}

          {repos.map((repo, i) => {
            const status = repo.name.trim() ? healthByName.get(repo.name.trim()) : undefined;
            return (
              <div className="repo-row" key={i}>
                <div className="repo-row__top">
                  <input
                    className="inp"
                    style={{ maxWidth: 200 }}
                    placeholder="名称（用于引用与克隆目录）"
                    value={repo.name}
                    onChange={(e) => touchRepo(i, { name: e.target.value })}
                  />
                  <select
                    className="inp"
                    style={{ maxWidth: 110 }}
                    value={repo.kind}
                    onChange={(e) => touchRepo(i, { kind: e.target.value })}
                  >
                    <option value="code">代码</option>
                    <option value="docs">文档</option>
                  </select>
                  <input
                    className="inp"
                    style={{ maxWidth: 120 }}
                    placeholder="分支（可选）"
                    value={repo.branch ?? ''}
                    onChange={(e) => touchRepo(i, { branch: e.target.value || null })}
                  />
                  <span className="meta-sm" style={{ marginLeft: 'auto' }}>
                    {repo.name.trim() === '' ? (
                      <span style={{ color: 'var(--warn)' }}>缺少名称</span>
                    ) : status === undefined ? (
                      <span style={{ color: 'var(--text-4)' }}>未索引</span>
                    ) : status === null ? (
                      <span style={{ color: 'var(--err)' }}>路径不可用</span>
                    ) : (
                      <span style={{ color: 'var(--ok)' }}>可用</span>
                    )}
                  </span>
                  <button
                    className="btn btn--sm"
                    onClick={() => removeRepo(i)}
                    title="删除"
                  >
                    <Icon name="x" size={12} />
                  </button>
                </div>
                <div className="repo-row__grid">
                  <input
                    className="inp"
                    placeholder="本地绝对路径，或 https://… / git@…（二选一）"
                    value={repo.path ?? repo.url ?? ''}
                    onChange={(e) => {
                      const v = e.target.value;
                      const isUrl = /^(https?:\/\/|git@|ssh:\/\/)/i.test(v.trim());
                      touchRepo(i, {
                        path: isUrl ? null : v || null,
                        url: isUrl ? v : null,
                      });
                    }}
                  />
                  <span className="meta-sm" style={{ color: 'var(--text-4)' }}>
                    {repo.url ? '远程 · 首次检索会 clone' : '本地路径'}
                  </span>
                  <span />
                </div>
              </div>
            );
          })}

          <div className="repo-test">
            <span className="meta-sm">测试检索</span>
            <input
              className="inp"
              placeholder="输入一个问题，例如：连接池耗尽的原因"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void runSearch();
              }}
            />
            <Button icon="search" disabled={searching || !query.trim()} onClick={() => void runSearch()}>
              {searching ? '检索中…' : '测试'}
            </Button>
          </div>

          {hits.length > 0 && (
            <div className="repo-hits">
              {hits.map((c) => (
                <div className="repo-hit" key={`${c.path}:${c.line}`}>
                  <span className="tag mono">
                    {c.path}:{c.line}
                  </span>
                  <span className="meta-sm">{c.snippet}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      </Card>

      <Card>
        <CardHeader
          title="聊天白名单"
          sub="为空 = 不限制；用户与频道同时配置时需要都命中"
        />
        <div className="card__b" style={{ display: 'grid', gap: 14 }}>
          <TagInput
            label="允许的用户"
            hint="作者 ID（U102）优先，也兼容显示名（李维）"
            values={wl.users}
            placeholder="输入用户 ID 或显示名，回车添加"
            onChange={(users) => setWhitelist({ ...wl, users })}
          />
          <TagInput
            label="允许的频道"
            hint="例如 #ops-db；留空表示所有频道"
            values={wl.channels}
            placeholder="输入频道，回车添加"
            onChange={(channels) => setWhitelist({ ...wl, channels })}
          />
          <div className="meta-sm" style={{ color: 'var(--text-4)' }}>
            {wl.users.length === 0 && wl.channels.length === 0
              ? '当前任何人都可以触发诊断。'
              : '只有同时满足用户与频道条件（未填写的一项视为不限）才会创建任务；显式列出的管理员始终放行。'}
          </div>
        </div>
      </Card>
    </div>
  );
}

function TagInput({
  label,
  hint,
  values,
  placeholder,
  onChange,
}: {
  label: string;
  hint: string;
  values: string[];
  placeholder: string;
  onChange: (next: string[]) => void;
}) {
  const [text, setText] = useState('');

  const add = () => {
    const raw = text.trim();
    if (!raw) return;
    const v = label.includes('频道') && !raw.startsWith('#') ? `#${raw}` : raw;
    if (!values.includes(v)) onChange([...values, v]);
    setText('');
  };

  return (
    <div className="field">
      <label>
        {label}
        <span className="hint">{hint}</span>
      </label>
      <div className="tag-input">
        {values.map((v) => (
          <span className="tag" key={v}>
            {v}
            <span
              className="tag-x"
              role="button"
              tabIndex={0}
              title="移除"
              onClick={() => onChange(values.filter((x) => x !== v))}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') onChange(values.filter((x) => x !== v));
              }}
            >
              ×
            </span>
          </span>
        ))}
        <input
          value={text}
          placeholder={values.length ? '' : placeholder}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ',') {
              e.preventDefault();
              add();
            }
          }}
          onBlur={add}
        />
      </div>
    </div>
  );
}
