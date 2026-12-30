// 全プロジェクトと自分の部品ライブラリを 1 つの ZIP に保存する・戻す
import { makeZip, deflateFiles } from '../output/zip.js';
import { serializeProject, parseProject, safeFileName } from './project.js';

const FORMAT = 'pocketeda-backup';

/** @param projects プロジェクト全体の配列 @returns Promise<Uint8Array> */
export async function makeBackup(projects, parts, { app = '', now = new Date() } = {}) {
  const files = projects.map((p, i) => ({ name: `projects/${String(i + 1).padStart(3, '0')}-${safeFileName(p.name)}.pocketeda.json`, content: serializeProject(p) }));
  files.unshift({ name: 'backup.json', content: JSON.stringify({ format: FORMAT, version: 1, app, createdAt: now.toISOString(), projects: files.map((f) => f.name) }) },
    { name: 'library.json', content: JSON.stringify(parts) });
  return makeZip(await deflateFiles(files), now);
}

/** 展開した ZIP（[{ name, data }]）が全体のバックアップなら { projects, parts, errors, createdAt }、違えば null */
export function readBackup(entries) {
  const dec = new TextDecoder(), text = (n) => { const f = entries.find((e) => e.name === n); return f ? dec.decode(f.data) : null; };
  let head;
  try { head = JSON.parse(text('backup.json')); } catch { return null; }
  if (head?.format !== FORMAT || !Array.isArray(head.projects)) return null;
  const projects = [], errors = [];
  for (const n of head.projects) { try { projects.push(parseProject(text(n) ?? '')); } catch (e) { errors.push(`${n}: ${e.message}`); } }
  let parts = [];
  try { const l = JSON.parse(text('library.json') || '[]'); if (Array.isArray(l)) parts = l.filter((p) => p && typeof p.id === 'string'); } catch (e) { errors.push(`library.json: ${e.message}`); }
  return { projects, parts, errors, createdAt: head.createdAt };
}
