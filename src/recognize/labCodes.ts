import * as fs from 'fs';
import * as path from 'path';

/**
 * 化验项目码表归一（2026-12-29）：各家医院写法不同（谷草转氨酶 / 天冬氨酸转氨酶 / AST）→ 标准码 test_code_std，
 * 多源比对按标准码分组。码表 = config/lab_test_codes.json（用户可改，运行时 readFileSync）。
 * 匹配顺序（从稳到松）：test_code 精确 → test_item 精确别名 → test_item 含标准码（带边界）→ 含别名（最长优先，≥2 字）。
 * 都不中返回 null（该行留空、预览区"未映射项目"可见），绝不猜。
 */

export interface LabCodeDef {
  code: string;
  name: string;
  group?: string;
  unit?: string;
  aliases: string[];
}

export interface LabCodeMatch {
  code: string;
  name: string;
  by: 'test_code' | 'alias' | 'code_in_item' | 'alias_in_item';
}

const CODES_PATH = path.join(__dirname, '..', '..', 'config', 'lab_test_codes.json');

let cache: { items: LabCodeDef[]; exact: Map<string, LabCodeDef>; aliasSorted: { alias: string; def: LabCodeDef }[] } | null = null;

/** 归一文本：全角括号→半角、去空格、英文小写 */
function norm(s: string | null | undefined): string {
  return String(s ?? '').replace(/[（）]/g, (c) => (c === '（' ? '(' : ')')).replace(/\s+/g, '').toLowerCase();
}

function load() {
  if (cache) return cache;
  const json = JSON.parse(fs.readFileSync(CODES_PATH, 'utf8')) as { items: LabCodeDef[] };
  const items = json.items ?? [];
  const exact = new Map<string, LabCodeDef>();
  for (const it of items) {
    exact.set(norm(it.code), it);
    exact.set(norm(it.name), it);
    for (const a of it.aliases ?? []) exact.set(norm(a), it);
  }
  // 包含匹配用：别名（去掉过短的）按长度降序，标准码单独按边界正则
  const aliasSorted = items
    .flatMap((def) => (def.aliases ?? []).map((alias) => ({ alias, def })))
    .filter((x) => norm(x.alias).length >= 2 && !/^[a-z0-9+\-]+$/.test(norm(x.alias))) // 纯英文缩写走边界匹配，不在这里
    .sort((a, b) => norm(b.alias).length - norm(a.alias).length);
  cache = { items, exact, aliasSorted };
  return cache;
}

/** 重新读码表（改了 JSON 后调用；测试用） */
export function reloadLabCodes(): void {
  cache = null;
}

/** 单项目归一：返回标准码定义与命中方式；null = 未映射 */
export function normalizeLabItem(testCode: string | null | undefined, testItem: string | null | undefined): LabCodeMatch | null {
  const { items, exact, aliasSorted } = load();
  const code = norm(testCode);
  const item = norm(testItem);

  // 1) 单子上的英文缩写精确命中（最稳）
  if (code) {
    const d = exact.get(code);
    if (d) return { code: d.code, name: d.name, by: 'test_code' };
  }
  // 2) 中文名精确命中
  if (item) {
    const d = exact.get(item);
    if (d) return { code: d.code, name: d.name, by: 'alias' };
  }
  // 3) 项目名里含标准码（带边界，如 "天冬氨酸氨基转移酶(AST)"）：取最长码避免 K 误命中
  if (item) {
    const hits = items.filter((d) => new RegExp(`(^|[^a-z0-9])${escapeRe(norm(d.code))}([^a-z0-9]|$)`).test(item));
    if (hits.length) {
      hits.sort((a, b) => norm(b.code).length - norm(a.code).length);
      return { code: hits[0].code, name: hits[0].name, by: 'code_in_item' };
    }
  }
  // 4) 项目名里含中文别名（最长优先）
  if (item) {
    for (const { alias, def } of aliasSorted) {
      if (item.includes(norm(alias))) return { code: def.code, name: def.name, by: 'alias_in_item' };
    }
  }
  return null;
}

/** 码表全量（预览/导出用） */
export function allLabCodes(): LabCodeDef[] {
  return load().items;
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
