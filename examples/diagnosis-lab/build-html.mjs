// Portable HTML export. Hash each script so the page can run without relaxing script CSP.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
const read = (name) => readFileSync(new URL(name, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const hashes = [];
const html = read('index.html')
  .replace('<link rel="stylesheet" href="lab.css" />', () => '<style>' + read('lab.css') + '</style>')
  .replace(/<script src="([\w.-]+)"><\/script>/g, (_, name) => {
    const js = read(name);
    hashes.push("'sha256-" + createHash('sha256').update(js).digest('base64') + "'");
    return '<script>' + js + '</script>';
  })
  .replace("script-src 'self'", 'script-src ' + hashes.join(' '));
mkdirSync(new URL('../../dist/', import.meta.url), { recursive: true });
writeFileSync(new URL('../../dist/AgentDesk-Diagnosis-Lab.html', import.meta.url), html);
console.log('dist/AgentDesk-Diagnosis-Lab.html');
