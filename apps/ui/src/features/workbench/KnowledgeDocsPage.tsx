import { useEffect, useRef, useState, type DragEvent } from 'react';
import { Link } from 'react-router-dom';
import 'vditor/dist/index.css';
import { Button } from '@/components/ui/Button';
import { Icon } from '@/components/ui/Icon';
import { formatBytes, formatHM } from '@/lib/format';
import { useTheme } from '@/store/theme';
import { useToast } from '@/store/toast';
import { useWorkbench, type KnowledgeDoc } from '@/store/workbench';

const MAX_FILE_BYTES = 512 * 1024;
const MAX_IMPORT_FILES = 10;
// The engine persists one bounded workspace document (1.5 MB). Keep Markdown
// content well below that, leaving room for conversations/cases/serialization.
const CONTENT_BUDGET_BYTES = 1_250_000;

type ViewMode = 'preview' | 'source';

function docStats(content: string): { lines: number; chars: number } {
  return {
    lines: content ? content.split(/\r?\n/).length : 0,
    chars: content.replace(/\s/g, '').length,
  };
}

/** Defense-in-depth for rendered Markdown: never allow active embeds, inline
 * event handlers, javascript:/data-html links or auto-loading remote images. */
function sanitizePreview(root: HTMLElement) {
  root.querySelectorAll('script,iframe,object,embed,form,link,meta,base').forEach((n) => n.remove());
  root.querySelectorAll('*').forEach((node) => {
    for (const attr of Array.from(node.attributes)) {
      const name = attr.name.toLowerCase();
      const value = attr.value.trim();
      if (name.startsWith('on') || name === 'srcdoc') {
        node.removeAttribute(attr.name);
      } else if (
        (name === 'href' || name === 'src' || name === 'xlink:href') &&
        /^(javascript:|vbscript:|data:text\/html)/i.test(value)
      ) {
        node.removeAttribute(attr.name);
      } else if ((name === 'src' || name === 'srcset') && /^https?:/i.test(value)) {
        node.removeAttribute(attr.name);
      } else if (name === 'style' && /url\s*\(|expression\s*\(/i.test(value)) {
        node.removeAttribute(attr.name);
      }
    }
  });
}

/** Same policy applied to Vditor's generated HTML string before it is inserted
 * into the visible document, so remote media is never requested by the browser.
 * DOMParser documents are inert; nodes with remote src are removed before we
 * return the serialized HTML to Vditor. */
function sanitizePreviewHtml(html: string): string {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  sanitizePreview(doc.body);
  return doc.body.innerHTML;
}

export function KnowledgeDocsPage() {
  const wb = useWorkbench();
  const toast = useToast();
  const { theme } = useTheme();
  const docs = wb.knowledgeDocs;
  const [selectedId, setSelectedId] = useState<string | null>(docs[0]?.id ?? null);
  const [mode, setMode] = useState<ViewMode>('preview');
  const [query, setQuery] = useState('');
  const [importing, setImporting] = useState(false);
  const [rendering, setRendering] = useState(false);
  const [renderError, setRenderError] = useState('');
  const fileRef = useRef<HTMLInputElement>(null);
  const previewRef = useRef<HTMLDivElement>(null);

  const selectedDoc = docs.find((d) => d.id === selectedId) ?? docs[0] ?? null;
  const filteredDocs = docs.filter((d) =>
    `${d.fileName} ${d.title}`.toLowerCase().includes(query.trim().toLowerCase()),
  );

  useEffect(() => {
    if (selectedId && docs.some((d) => d.id === selectedId)) return;
    setSelectedId(docs[0]?.id ?? null);
  }, [docs, selectedId]);

  useEffect(() => {
    if (!selectedDoc || mode !== 'preview') return;
    const el = previewRef.current;
    if (!el) return;
    let cancelled = false;
    setRendering(true);
    setRenderError('');
    el.innerHTML = '<div class="wb-md-loading">正在用 Vditor 渲染…</div>';
    // Render into a detached node and commit only if this is still the latest
    // request. Vditor.preview is async and cannot be aborted; writing directly
    // to the visible node lets a slow previous document overwrite a newer pick.
    const target = document.createElement('div');
    target.className = 'vditor-reset';
    void (async () => {
      try {
        const mod = await import('vditor');
        if (cancelled) return;
        const Vditor = mod.default;
        await Vditor.preview(target, selectedDoc.content, {
          mode: theme === 'dark' ? 'dark' : 'light',
          cdn: '/vditor',
          lang: 'zh_CN',
          icon: 'ant',
          anchor: 0,
          hljs: { enable: false },
          markdown: { sanitize: true, footnotes: true },
          transform: (html) => sanitizePreviewHtml(html),
        });
        if (cancelled) return;
        sanitizePreview(target);
        el.replaceChildren(...Array.from(target.childNodes));
        setRendering(false);
      } catch (err) {
        if (cancelled) return;
        setRendering(false);
        setRenderError('Vditor 预览加载失败。请确认本地 Vditor 静态资源已随应用打包。');
        console.error('[workbench] vditor preview failed', err);
      }
    })();
    return () => {
      cancelled = true;
      el.innerHTML = '';
    };
  }, [selectedDoc, mode, theme]);

  const importFiles = async (fileList: FileList | File[] | null) => {
    const files = Array.from(fileList ?? []);
    if (!files.length) return;
    const mdFiles = files.filter((f) => /\.(md|markdown)$/i.test(f.name));
    const skippedNonMd = files.length - mdFiles.length;
    if (!mdFiles.length) {
      toast.push('warn', '请选择 .md 或 .markdown 文件');
      return;
    }
    const accepted: { fileName: string; content: string }[] = [];
    let skippedOther = skippedNonMd;
    let acceptedBytes = 0;
    const usedBytes = docs.reduce((sum, d) => sum + d.sizeBytes, 0);
    setImporting(true);
    for (const file of mdFiles.slice(0, MAX_IMPORT_FILES)) {
      if (file.size > MAX_FILE_BYTES) {
        skippedOther += 1;
        continue;
      }
      try {
        const content = await file.text();
        if (content.includes('\u0000') || content.includes('\uFFFD')) {
          skippedOther += 1;
          continue;
        }
        const bytes = new Blob([content]).size;
        if (usedBytes + acceptedBytes + bytes > CONTENT_BUDGET_BYTES) {
          skippedOther += 1;
          continue;
        }
        acceptedBytes += bytes;
        accepted.push({ fileName: file.name, content });
      } catch {
        skippedOther += 1;
      }
    }
    if (mdFiles.length > MAX_IMPORT_FILES) skippedOther += mdFiles.length - MAX_IMPORT_FILES;
    setImporting(false);
    if (accepted.length === 0) {
      toast.push('warn', '没有可导入的有效 Markdown（仅支持 UTF-8；单文件 ≤ 512 KB；工作区文档总量约 ≤ 1.25 MB）');
      return;
    }
    const added = await wb.addKnowledgeDocs(accepted);
    if (added.length === 0) {
      toast.push('err', '导入失败：本地引擎未连接，或工作区知识副本超过上限');
      return;
    }
    setSelectedId(added[0].id);
    setMode('preview');
    setQuery('');
    toast.push(
      'ok',
      `已导入 ${added.length} 个 Markdown 文档${skippedOther ? `，跳过 ${skippedOther} 个文件` : ''}`,
    );
  };

  const handleDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    void importFiles(e.dataTransfer.files);
  };

  const removeDoc = async (doc: KnowledgeDoc) => {
    const index = docs.findIndex((d) => d.id === doc.id);
    try {
      await wb.removeKnowledgeDoc(doc.id);
    } catch {
      toast.push('err', '移除失败：无法连接本地引擎');
      return;
    }
    if (selectedId === doc.id) {
      const next = docs[index + 1] ?? docs[index - 1] ?? null;
      setSelectedId(next?.id ?? null);
    }
    toast.push('info', '已从工作区知识副本移除（不删除原始文件）');
  };

  const stats = selectedDoc ? docStats(selectedDoc.content) : null;

  return (
    <div className="wb-page wb-kmdocs">
      <div className="wb-head wb-head--compact">
        <div>
          <h1>知识管理</h1>
          <p>导入 Markdown 文档并用 Vditor 只读查看；审核、编辑、版本与发布后续再做</p>
        </div>
        <div className="wb-head__actions">
          <span className="wb-chip wb-chip--static">
            <Icon name="file" size={13} />
            Vditor 4.0.1 · 只读预览 / 源码
          </span>
          <span className="wb-chip wb-chip--static">
            <Icon name="layers" size={13} />
            {wb.persistence === 'offline' ? '引擎未连接 · 文档仅本会话' : '文档已保存到工作区文件'}
          </span>
          <Link to="/workbench" className="wb-chip">
            <Icon name="chevronLeft" size={13} />
            命令中心
          </Link>
          <Button variant="primary" size="sm" icon="plus" disabled={importing} onClick={() => fileRef.current?.click()}>
            {importing ? '导入中…' : '导入 MD'}
          </Button>
          <input
            ref={fileRef}
            type="file"
            hidden
            multiple
            accept=".md,.markdown,text/markdown"
            onChange={(e) => {
              void importFiles(e.target.files);
              e.target.value = '';
            }}
          />
        </div>
      </div>

      <div className="wb-km-grid">
        <aside className="wb-col wb-km-list">
          <div className="wb-col__h">
            <b>知识文档</b>
            <span className="wb-col__h-note">{docs.length} 篇</span>
          </div>
          <div className="wb-km-search">
            <Icon name="search" size={13} />
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="搜索文件名 / 标题…"
              aria-label="搜索知识文档"
            />
          </div>
          <div className="wb-km-docs">
            {filteredDocs.length === 0 ? (
              <div className="wb-empty wb-empty--pad">{docs.length === 0 ? '还没有文档。可导入 .md 文件。' : '没有匹配的文档。'}</div>
            ) : (
              filteredDocs.map((d) => (
                <button
                  key={d.id}
                  type="button"
                  className={`wb-kmdoc ${selectedDoc?.id === d.id ? 'is-active' : ''}`}
                  onClick={() => {
                    setSelectedId(d.id);
                    setMode('preview');
                  }}
                >
                  <b>{d.title}</b>
                  <span className="wb-mono">{d.fileName}</span>
                  <em>
                    {d.source} · {formatHM(d.importedAt)}
                  </em>
                </button>
              ))
            )}
          </div>
          <div className="wb-km-drop" onDragOver={(e) => e.preventDefault()} onDrop={handleDrop}>
            <Icon name="file" size={14} />
            <span>把 .md 文件拖到这里也可导入</span>
            <em>支持 UTF-8 的 .md / .markdown，单文件 ≤ 512 KB</em>
          </div>
        </aside>

        <section className="wb-col wb-km-viewer">
          {!selectedDoc ? (
            <div className="wb-empty wb-empty--pad">从左侧选择一篇 Markdown 文档，或点击右上角「导入 MD」。</div>
          ) : (
            <>
              <div className="wb-km-toolbar">
                <div className="wb-seg2" role="tablist" aria-label="查看模式">
                  <button type="button" role="tab" aria-selected={mode === 'preview'} className={mode === 'preview' ? 'is-on' : ''} onClick={() => setMode('preview')}>
                    预览
                  </button>
                  <button type="button" role="tab" aria-selected={mode === 'source'} className={mode === 'source' ? 'is-on' : ''} onClick={() => setMode('source')}>
                    源码
                  </button>
                </div>
                <span className="wb-muted">只读查看 · 不修改原文件</span>
                <span className="wb-col__h-note wb-km-toolbar__right">
                  {stats?.lines ?? 0} 行 · {stats?.chars ?? 0} 字
                </span>
              </div>
              <div className="wb-km-fileline">
                <span className="wb-mono">{selectedDoc.fileName}</span>
                <span className={`tag ${selectedDoc.source === '导入文件' ? 'tag--mention' : ''}`}>{selectedDoc.source}</span>
                <span className="wb-muted">{formatHM(selectedDoc.importedAt)}</span>
              </div>
              {mode === 'preview' ? (
                <div className="wb-km-previewwrap">
                  {renderError ? (
                    <div className="wb-formerror">{renderError}</div>
                  ) : (
                    <div ref={previewRef} className="wb-md-preview vditor-reset" />
                  )}
                  {rendering && <div className="wb-km-rendering">正在用 Vditor 渲染…</div>}
                </div>
              ) : (
                <pre className="wb-km-source" tabIndex={0} aria-label="Markdown 源码只读查看">
                  {selectedDoc.content}
                </pre>
              )}
            </>
          )}
        </section>

        <aside className="wb-col wb-km-info">
          <div className="wb-col__h">
            <b>文档信息</b>
            <span className="tag">只读</span>
          </div>
          <div className="wb-ctxbody">
            {!selectedDoc ? (
              <div className="wb-empty wb-empty--pad">选择文档后显示信息。</div>
            ) : (
              <>
                <div className="wb-kv">
                  <span>文件名</span>
                  <b className="wb-mono">{selectedDoc.fileName}</b>
                  <span>标题</span>
                  <b>{selectedDoc.title}</b>
                  <span>来源</span>
                  <b>{selectedDoc.source}</b>
                  <span>导入时间</span>
                  <b>{formatHM(selectedDoc.importedAt)}</b>
                  <span>大小</span>
                  <b>{formatBytes(selectedDoc.sizeBytes)}</b>
                  <span>行数 / 字数</span>
                  <b>{stats?.lines ?? 0} 行 · {stats?.chars ?? 0} 字</b>
                </div>
                <div className="wb-ctxsec">
                  <h4>存储</h4>
                  <p className="wb-muted wb-muted--small">
                    导入副本保存到当前工作区 `workbench/knowledge/` 下的受控文件（每篇一个 JSON，单篇 ≤ 512 KB、总量约 ≤ 1.25 MB），刷新/重启后恢复；不会修改或删除导入时的原始文件。文档仍暂不进入查询与问询检索。
                  </p>
                </div>
                <div className="wb-ctxsec">
                  <h4>现在只做</h4>
                  <ul className="wb-checkmarks">
                    <li>导入 .md / .markdown（UTF-8）</li>
                    <li>Vditor 只读预览</li>
                    <li>源码只读查看</li>
                  </ul>
                </div>
                <div className="wb-ctxsec">
                  <h4>以后再做</h4>
                  <p className="wb-muted wb-muted--small">
                    编辑、审核、提交/发布、版本回滚、复审周期、从问题生成草稿——本阶段不做。导入的文档暂不进入查询与问询检索。
                  </p>
                </div>
                <Button size="sm" icon="close" onClick={() => removeDoc(selectedDoc)}>
                  从列表移除
                </Button>
              </>
            )}
          </div>
        </aside>
      </div>
    </div>
  );
}
