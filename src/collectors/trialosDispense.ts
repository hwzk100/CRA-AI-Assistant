import Database from 'better-sqlite3';
import * as fs from 'fs';
import * as path from 'path';
import { ExtractionContext, ExtractionResult } from './irtoneInventory';
import { TrialOsAuthDriver, TrialosSession } from '../drivers/trialos';
import { Job, log, setProgress } from '../jobs/jobManager';
import { projectDir } from '../util/paths';
import { nowStamp } from '../util/misc';
import { AppError } from '../util/appError';
import { SYSTEM_SOURCE_RANK } from '../recognize/docTypes';
import {
  parseFormMeta, parseFormValues, extractDrugRows, parseMatrixForms, MatrixFormKey,
} from './trialosParse';

/**
 * 太美 TrialOS EDC 发放记录采集器 —— 移植自 _probe_edc_drug.py / _probe_ecform.py / _probe_ecform3.py /
 * _probe_ecdump.py / _probe_dispense.py。
 * 流程：登录(MD5) → 项目发现 → environmentToken → 受试者列表 → 逐个 subjectMatrix
 *      → EC 表单（试验药物注射记录）→ 两层值模型解析+码表翻译 → drug_dispense_records upsert。
 * 健康自检：登录通 + 项目匹配 + 受试者>0；任一失败中止不写库。
 */

interface SubjectLite {
  subjectId: string;
  subjectNo: string; // 筛选号（1002xxxx 格式）
}

export async function runTrialosExtraction(
  db: Database.Database,
  projectCode: string,
  cred: { account: string; password: string },
  ctx: ExtractionContext,
  runId: number
): Promise<ExtractionResult> {
  const driver = new TrialOsAuthDriver();

  // ---- 1. 登录 + 项目发现 + 环境选择 ----
  log(ctx.job, 'EDC 登录…');
  const session: TrialosSession = await driver.login(cred.account, cred.password);
  const proj = await driver.findProject(session, projectCode);
  await driver.selectEnvironment(session, proj);
  log(ctx.job, `EDC 会话已建立（studyId=${proj.studyId.slice(0, 12)}…，role=${proj.names[0]}）`);

  // ---- 2. 受试者列表（fuzzy search 分页） ----
  const subjects = await fetchSubjects(driver, session, ctx.job);
  if (subjects.length === 0) {
    throw new AppError('PLATFORM_CHANGED', '健康自检失败：受试者列表 0 行（项目作用域错误或接口变化），已中止不写库');
  }
  log(ctx.job, `EDC 受试者 ${subjects.length} 名，逐个拉取用药表单…`);

  // 快照目录
  const snapDir = path.join(projectDir(projectCode), 'snapshots', String(runId));
  fs.mkdirSync(snapDir, { recursive: true });

  // ---- 3. 逐受试者：subjectMatrix → EC 表单值 → 药物行 ----
  const records: Array<{
    subject_screen_no: string; visit: string | null; drug_name: string | null;
    batch_no: string | null; injection_start_datetime: string | null;
    injection_end_datetime: string | null; injection_site: string | null; kit_number: string | null;
  }> = [];
  let failCount = 0;
  for (let i = 0; i < subjects.length; i++) {
    const s = subjects[i];
    setProgress(ctx.job, i + 1, subjects.length, `EDC 用药记录 ${s.subjectNo}`);
    try {
      const matrix = await driver.callJson<any>(session, 'POST', '/subject/subjectMatrix', {
        body: { roleId: session.roleId, subjectId: s.subjectId },
      });
      fs.writeFileSync(path.join(snapDir, `mtx_${s.subjectNo}.json`), JSON.stringify(matrix), 'utf-8');
      const formKeys = parseMatrixForms(matrix);
      // EC 表单（试验药物注射记录）；按表单 key 或名称匹配，双语/改名兼容
      const ecKeys = formKeys.filter((f) => f.formKey === 'EC' || f.formKey.includes('EC'));
      for (const fk of ecKeys) {
        const rows = await fetchEcFormRows(driver, session, s, fk);
        for (const r of rows) {
          records.push({
            subject_screen_no: s.subjectNo,
            visit: fk.visit,
            drug_name: null, // EDC 表单无药物名（IRT 反查）；批号同
            batch_no: null,
            injection_start_datetime: r.date && r.time ? `${r.date} ${r.time}` : (r.date ?? null),
            injection_end_datetime: null, // 表单只有开始时间
            injection_site: r.site,
            kit_number: r.kit_number,
          });
        }
      }
    } catch (e: any) {
      failCount++;
      log(ctx.job, `受试者 ${s.subjectNo} 拉取失败：${e?.message ?? e}`);
    }
    await sleep(300);
  }
  log(ctx.job, `EDC 用药记录行：${records.length}（失败受试者 ${failCount} 名）`);

  // ---- 4. 落库（幂等 upsert：EDC 空值不覆盖非空） ----
  const n = upsertDispenseRecords(db, runId, records);
  fs.writeFileSync(path.join(snapDir, 'dispense_records.json'), JSON.stringify(records, null, 1), 'utf-8');

  return {
    summary: `EDC 提取完成：受试者 ${subjects.length} 名、用药记录 ${records.length} 行已入库${failCount ? `（${failCount} 名受试者拉取失败，建议重试）` : ''}。快照已存 snapshots/${runId}/`,
  };
}

/** 受试者列表：GET /subject/fuzzy/search/pageNew 分页拉全量。
 *  2026-12-21 实测：参数为 pageNo/pageSize（非 current/size），必须带 studyId/environmentalId/roleId/isActived，
 *  响应 data={count, pageNo, pageSize, rows:[{id, subjectNo, subjectKey…}]}；无 siteId 时返回全研究受试者。
 */
async function fetchSubjects(driver: TrialOsAuthDriver, session: TrialosSession, job: Job): Promise<SubjectLite[]> {
  const out: SubjectLite[] = [];
  let pageNo = 1;
  const total = Number(
    (await driver.callJson<any>(session, 'GET', '/subject/fuzzy/search/pageNew', {
      params: {
        studyId: session.studyId, environmentalId: session.envId, roleId: session.roleId,
        pageNo, pageSize: 100, isActived: 1, parameter: '',
      },
    }))?.count ?? 0
  );
  for (let guard = 0; guard < 100; guard++) {
    const d = await driver.callJson<any>(session, 'GET', '/subject/fuzzy/search/pageNew', {
      params: {
        studyId: session.studyId, environmentalId: session.envId, roleId: session.roleId,
        pageNo, pageSize: 100, isActived: 1, parameter: '',
      },
    });
    const list: any[] = d?.rows ?? [];
    if (!Array.isArray(list) || list.length === 0) break;
    for (const r of list) {
      const sid = String(r?.id ?? '');
      const no = String(r?.subjectNo ?? r?.screenNo ?? '');
      if (sid && no) out.push({ subjectId: sid, subjectNo: no });
    }
    if (total && out.length >= total) break;
    if (list.length < 100) break;
    pageNo++;
  }
  log(job, `受试者列表分页完成：${out.length} 名（count=${total}）`);
  return out;
}

/** 拉 EC 表单（试验药物注射记录）并解析药物行。
 *  2026-12-21 实测（AK120-302 受试者 10180001）：命中端点为 /subject/getSubjectFormInfo，
 *  参数 subjectFormValueId + subjectEventValueId（二者缺一不可，缺 subjectEventValueId 返回受试者信息表）。
 *  /subjectForm/getSubjectFormInfo 会无视表单选择参数恒返回"受试者信息"，仅留作兼容兜底。
 *  表单无 MULTIPLE 组（受试者未注射）→ 空行属正常状态，不算失败。
 */
async function fetchEcFormRows(
  driver: TrialOsAuthDriver,
  session: TrialosSession,
  s: SubjectLite,
  fk: MatrixFormKey
): Promise<ReturnType<typeof extractDrugRows>> {
  const attempts: Array<{ endpoint: string; params: Record<string, string | number> }> = [
    {
      endpoint: '/subject/getSubjectFormInfo',
      params: {
        roleId: session.roleId, subjectId: s.subjectId, subjectFormValueId: fk.formValueId,
        subjectEventValueId: fk.subjectEventValueId ?? '',
      },
    },
    {
      endpoint: '/subject/getSubjectFormInfo',
      params: {
        roleId: session.roleId, subjectId: s.subjectId, subjectFormValueId: fk.formValueId,
        ecrfFormId: fk.ecrfFormId ?? '',
      },
    },
  ];
  for (const a of attempts) {
    let form: any;
    try {
      form = await driver.callJson<any>(session, 'GET', a.endpoint, { params: a.params });
    } catch {
      continue; // 端点报错试下一组，不让单个端点失败拖垮整个受试者
    }
    if (!form) continue;
    const meta = parseFormMeta(form);
    if (meta.size === 0) continue;
    const rowsByGroup = parseFormValues(form, meta);
    const rows = extractDrugRows(rowsByGroup);
    if (rows.length > 0 || [...rowsByGroup.keys()].some((k) => k.includes('MULTIPLE'))) return rows;
  }
  return [];
}

/** 发放记录 upsert（宽进严出：EDC 空值不覆盖非空） */
export function upsertDispenseRecords(
  db: Database.Database,
  runId: number,
  records: Array<{
    subject_screen_no: string; visit: string | null; drug_name: string | null;
    batch_no: string | null; injection_start_datetime: string | null;
    injection_end_datetime: string | null; injection_site: string | null; kit_number: string | null;
  }>
): number {
  const now = nowStamp();
  const edcRank = SYSTEM_SOURCE_RANK.edc_dispense; // 源数据等级：EDC 是转录
  const stmt = db.prepare(
    `INSERT INTO drug_dispense_records
       (subject_screen_no, drug_name, batch_no, injection_start_datetime, injection_end_datetime,
        injection_site, has_empty_box, visit, kit_number, source_run_id, source_rank, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(subject_screen_no, visit, drug_name, batch_no) DO UPDATE SET
       injection_start_datetime = COALESCE(excluded.injection_start_datetime, injection_start_datetime),
       injection_end_datetime = COALESCE(excluded.injection_end_datetime, injection_end_datetime),
       injection_site = COALESCE(excluded.injection_site, injection_site),
       kit_number = COALESCE(excluded.kit_number, kit_number),
       source_run_id = excluded.source_run_id, source_rank = excluded.source_rank, updated_at = excluded.updated_at`
  );
  const tx = db.transaction(() => {
    for (const r of records) {
      stmt.run(
        r.subject_screen_no, r.drug_name, r.batch_no, r.injection_start_datetime,
        r.injection_end_datetime, r.injection_site, r.visit, r.kit_number, runId, edcRank, now, now
      );
    }
  });
  tx();
  return records.length;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
