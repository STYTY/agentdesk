import type { ReactNode } from 'react';

/**
 * Minimal inline formatter: backtick → <code>, **bold** → <b>.
 * Deliberately NOT markdown: no HTML injection surface, and the agent output we
 * render is untrusted text (a chat user can paste anything into the prompt).
 */
export function RichText({ text }: { text: string }) {
  const nodes: ReactNode[] = [];
  const re = /(`[^`]+`|\*\*[^*]+\*\*)/g;
  let last = 0;
  let key = 0;
  let m: RegExpExecArray | null;

  while ((m = re.exec(text)) !== null) {
    if (m.index > last) nodes.push(text.slice(last, m.index));
    const token = m[0];
    if (token.startsWith('`')) {
      nodes.push(<code key={key++}>{token.slice(1, -1)}</code>);
    } else {
      nodes.push(<b key={key++}>{token.slice(2, -2)}</b>);
    }
    last = m.index + token.length;
  }
  if (last < text.length) nodes.push(text.slice(last));
  return <>{nodes}</>;
}
