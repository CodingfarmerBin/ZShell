const fs = require('fs');
const path = require('path');
const { app } = require('electron');
const config = require('./config');

/**
 * 笔记存储：一篇一个 .md 文件 + index.json 目录
 *   data/notes/index.json   → {groups:[{id,name}], notes:[{id,groupId,title,updatedAt,preview}]}
 *   data/notes/<id>.md      → 正文
 * 写入均为原子操作（tmp + rename），崩溃最多丢最后一次编辑。
 */
let dir, idxFile;
let index = { groups: [], notes: [] };

const uid = (p) => p + '_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
const noteFile = (id) => path.join(dir, id + '.md');
const previewOf = (content) =>
  (content || '').split('\n')[0].replace(/^#+\s*/, '').trim().slice(0, 60);

/** 原子写入：先写临时文件再改名，避免写一半崩溃损坏 */
function atomicWrite(file, data) {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, file);
}
function persistIndex() {
  atomicWrite(idxFile, JSON.stringify(index, null, 2));
}

function init() {
  dir = path.join(config.getDataDir(), 'notes');
  fs.mkdirSync(dir, { recursive: true });
  idxFile = path.join(dir, 'index.json');
  try {
    const p = JSON.parse(fs.readFileSync(idxFile, 'utf8'));
    if (p && Array.isArray(p.notes) && Array.isArray(p.groups)) index = p;
  } catch { index = { groups: [], notes: [] }; }
  migrateLegacy();
}

/** 旧版单文件 notes.json → 自动拆分为 md 文件（旧文件改名 .bak 保留） */
function migrateLegacy() {
  const legacy = path.join(app.getPath('userData'), 'data', 'notes.json');
  try {
    const raw = fs.readFileSync(legacy, 'utf8');
    if (!raw.trim()) return;
    const p = JSON.parse(raw);
    if (!p || !Array.isArray(p.notes) || !p.notes.length) return;
    if (!index.groups.length && Array.isArray(p.groups)) index.groups = p.groups;
    p.notes.forEach((n) => {
      if (!n || !n.id) return;
      const file = noteFile(n.id);
      if (!fs.existsSync(file)) fs.writeFileSync(file, n.content || '', 'utf8');
      if (!index.notes.find((e) => e.id === n.id)) {
        index.notes.push({
          id: n.id,
          groupId: n.groupId || '',
          title: n.title || '未命名',
          updatedAt: n.updatedAt || Date.now(),
          preview: previewOf(n.content)
        });
      }
    });
    persistIndex();
    fs.renameSync(legacy, legacy + '.bak');
  } catch { /* 无旧文件或已迁移 */ }
}

module.exports = {
  init,

  listGroups: () => index.groups,

  saveGroup(g) {
    if (g.id) {
      const f = index.groups.find((x) => x.id === g.id);
      if (f) {
        f.name = g.name;
        if (g.parentId !== undefined) f.parentId = g.parentId || '';
      }
    } else {
      // parentId 空 = 顶层；嵌套层级由此构成
      index.groups.push({ id: uid('ng'), name: g.name, parentId: g.parentId || '' });
    }
    persistIndex();
  },

  deleteGroup(id) {
    const g = index.groups.find((x) => x.id === id);
    const parent = (g && g.parentId) || '';
    index.groups = index.groups.filter((x) => x.id !== id);
    // 子分组与笔记上移一级（顶层删除则移到未分组）
    index.groups.forEach((x) => { if (x.parentId === id) x.parentId = parent; });
    index.notes.forEach((n) => { if (n.groupId === id) n.groupId = parent; });
    persistIndex();
  },

  /** 目录列表（不含正文，正文按需读取） */
  listNotes: () => index.notes,

  /** 读取一篇完整笔记（含正文） */
  getNote(id) {
    const e = index.notes.find((n) => n.id === id);
    if (!e) return null;
    let content = '';
    try { content = fs.readFileSync(noteFile(id), 'utf8'); } catch { /* 文件缺失按空处理 */ }
    return { ...e, content };
  },

  saveNote(n) {
    const now = Date.now();
    let entry = n.id ? index.notes.find((x) => x.id === n.id) : null;
    if (entry) {
      Object.assign(entry, { title: n.title || '未命名', groupId: n.groupId || '', updatedAt: now, preview: previewOf(n.content) });
    } else {
      entry = { id: uid('n'), title: n.title || '新建笔记', groupId: n.groupId || '', updatedAt: now, preview: previewOf(n.content) };
      index.notes.push(entry);
    }
    atomicWrite(noteFile(entry.id), n.content || '', 'utf8');
    persistIndex();
    return { ...entry, content: n.content };
  },

  /** 全文搜索：标题 + 正文，不区分大小写，返回命中的目录条目 */
  search(q) {
    q = (q || '').trim().toLowerCase();
    if (!q) return [];
    return index.notes
      .map((n) => {
        let content = '';
        try { content = fs.readFileSync(noteFile(n.id), 'utf8'); } catch { /* 文件缺失按空处理 */ }
        if (!(`${n.title}\n${content}`.toLowerCase().includes(q))) return null;
        return n;
      })
      .filter(Boolean);
  },

  deleteNote(id) {
    index.notes = index.notes.filter((n) => n.id !== id);
    try { fs.unlinkSync(noteFile(id)); } catch { /* 文件已不存在 */ }
    persistIndex();
  }
};
