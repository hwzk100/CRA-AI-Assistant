/**
 * TrialOS（太美 EDC）解析层 —— 移植自 _probe_edc_drug.py / _probe_ecdump.py（解析规则逐条对齐）。
 * 两层值模型：subjectItemVOList（结构：itemOid+name+码表） + subjectItemValueVOList（值：rawValue/standardValue）。
 * 码表翻译：rawValue 是码表 id，standardValue 是标准值；显示值 = opts[raw] ?? raw（_probe_ecdump.py 同款）。
 */

/** 结构项（meta）：itemId → {oid, name, 码表} */
export interface EcMeta {
  oid: string | null;
  name: string | null;
  opts: Record<string, string>; // 码表 id → 显示值
}

/** 药物发放记录（从 EC_MULTIPLE 行解析） */
export interface EcDrugRow {
  kit_number: string | null; // ECKITID 药物编号
  date: string | null; // ECSTDAT 注射日期
  time: string | null; // ECSTTIM 注射开始时间
  site: string | null; // ECLOC 注射部位（码表翻译后）
  all: Record<string, string | null>; // 全部字段（oid → 显示值），宽进严出
}

/** 表单数据 JSON（/subjectForm/getSubjectFormInfo 响应 data）解析成 meta */
export function parseFormMeta(formJson: any): Map<string, EcMeta> {
  const meta = new Map<string, EcMeta>();
  for (const g of formJson?.subjectItemGroupVOList ?? []) {
    for (const it of g?.subjectItemVOList ?? []) {
      const opts: Record<string, string> = {};
      for (const c of it?.codeListItems ?? it?.codeListItemsDtos ?? []) {
        if (c?.id != null) opts[String(c.id)] = String(c.value ?? c.name ?? '');
      }
      meta.set(String(it?.id), {
        oid: it?.subjectItemOid ?? it?.oid ?? null,
        name: it?.name ?? null,
        opts,
      });
    }
  }
  return meta;
}

/** 值层解析：组值 → 行数组（每组一行，oid → 显示值；码表翻译 raw→disp，std 优先） */
export function parseFormValues(formJson: any, meta: Map<string, EcMeta>): Map<string, Map<string, Record<string, string | null>>> {
  // 返回 groupOid → { repeatNo → row }；调用方按需取 EC_MULTIPLE
  const rowsByGroup = new Map<string, Map<string, Record<string, string | null>>>();
  for (const g of formJson?.subjectItemGroupValueVOList ?? []) {
    const goid = String(g?.subjectItemGroupOid ?? '');
    const rn = String(g?.repeatNo ?? 0);
    const row: Record<string, string | null> = {};
    for (const iv of g?.subjectItemValueVOList ?? []) {
      const m = meta.get(String(iv?.subjectItemId));
      const raw = iv?.rawValue;
      const std = iv?.standardValue;
      const disp = m?.opts?.[String(raw)] ?? (raw != null ? String(raw) : null);
      const val = std != null && std !== '' ? String(std) : disp;
      const key = m?.oid ?? String(iv?.subjectItemId);
      row[key] = val;
      if (m?.name) row[`__name__${m.name}`] = val;
    }
    if (!rowsByGroup.has(goid)) rowsByGroup.set(goid, new Map());
    rowsByGroup.get(goid)!.set(rn, row);
  }
  return rowsByGroup;
}

/** 从 EC 表单值提取药物行（EC_MULTIPLE 每行 = 一次注射记录） */
export function extractDrugRows(rowsByGroup: Map<string, Map<string, Record<string, string | null>>>): EcDrugRow[] {
  const out: EcDrugRow[] = [];
  // 组 oid 形如 "试验药物注射记录_MULTIPLE" 或 "EC_MULTIPLE"（双语兼容）；找不到时退而求其次找含 _MULTIPLE 的组
  const goid =
    [...rowsByGroup.keys()].find((k) => k === 'EC_MULTIPLE') ??
    [...rowsByGroup.keys()].find((k) => k.includes('MULTIPLE'));
  if (!goid) return out;
  for (const row of rowsByGroup.get(goid)!.values()) {
    const kit = row.ECKITID ?? null;
    const date = row.ECSTDAT ?? null;
    const time = row.ECSTTIM ?? null;
    const site = row.ECLOC ?? null;
    // 全空行跳过
    if (!kit && !date && !time && !site) continue;
    out.push({ kit_number: kit, date, time, site, all: row });
  }
  return out;
}

/** subjectMatrix 响应解析：fvm 键 "访视|?|表单Key|?" → 表单值 id 索引 */
export interface MatrixFormKey {
  visit: string; // 如 V2D1
  formKey: string; // 如 EC
  formValueId: string;
  subjectFormId: string | null;
  subjectEventValueId: string | null;
  ecrfFormId: string | null;
}

export function parseMatrixForms(matrixJson: any): MatrixFormKey[] {
  const fvm = matrixJson?.subjectFormValuesMap ?? matrixJson?.data?.subjectFormValuesMap ?? {};
  const out: MatrixFormKey[] = [];
  for (const [key, v] of Object.entries<any>(fvm)) {
    const parts = key.split('|');
    if (parts.length < 3) continue;
    const fvid = String(v?.subjectFormValueId ?? v?.id ?? '');
    if (!fvid) continue;
    out.push({
      visit: parts[0],
      formKey: parts[2],
      formValueId: fvid,
      subjectFormId: v?.subjectFormId ? String(v.subjectFormId) : null,
      subjectEventValueId: v?.subjectEventValueId ? String(v.subjectEventValueId) : null,
      ecrfFormId: v?.ecrfFormId ? String(v.ecrfFormId) : null,
    });
  }
  return out;
}
