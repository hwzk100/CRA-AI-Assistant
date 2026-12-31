/**
 * 文档类型 registry（doc_type 驱动的识别链路，02-技术设计文档 §7）。
 * 纯数据，无副作用：
 *  - code     = scan_documents.doc_type = prompts/<code>.md 文件名 = 前端下拉值
 *  - kind     = 'box'（药盒，走 scan_boxes 旧契约）| 'record'（固定列记录表）
 *  - columns  = 记录表业务列，键名即 prompt 输出 JSON 键（须与 schema v5 表结构一致）
 * docType 进文件路径前必须先经 getDocType() 校验（防 ../ 穿越）。
 * 新增一类 = schema 新迁移 + 本表一项 + prompts/<code>.md。
 */

import { normalizeLabItem } from './labCodes';

export interface DocColumn {
  name: string;
  label: string;
}

export interface DocType {
  code: string;
  label: string;
  /** 记录落表（empty_box 为 scan_boxes） */
  table: string;
  kind: 'box' | 'record';
  columns: DocColumn[];
  /**
   * 源数据等级（项目设计/04-源数据等级表.md）：越小越接近真实事件，比对时 MIN(rank) 为基准。
   * 实物证据（空药盒）为 null，不参与值比对。未配 rank 的类型落库按 DEFAULT_SOURCE_RANK(90) + 警告。
   */
  sourceRank: number | null;
  /** 入库时由程序补算的列（不是 AI 输出）：键=列名。用于码表归一等确定性加工 */
  derive?: (rec: any) => Record<string, string | null>;
}

/** 系统采集源的等级（IRT/EDC 不是文档类型，单独一张表）。改这里要与 04-源数据等级表 同步 */
export const SYSTEM_SOURCE_RANK: Record<string, number> = {
  irt_inventory: 20, // 发放 / 随机 / 回收 / 退回：系统内执行的原始记录
  edc_dispense: 50, // EDC 永远是转录
};

/** 没配等级的新类型：兜底值（比 EDC 还低），落库时警告 */
export const DEFAULT_SOURCE_RANK = 90;

export const DOC_TYPES: Record<string, DocType> = {
  empty_box: {
    code: 'empty_box',
    label: '空药盒',
    table: 'scan_boxes',
    kind: 'box',
    columns: [],
    sourceRank: null, // 实物证据，不参与值比对（走 R3/R4）
  },
  order: {
    code: 'order',
    label: '医嘱',
    table: 'med_orders',
    kind: 'record',
    sourceRank: 20, // HIS 医嘱：医生在系统内开的原始记录
    columns: [
      { name: 'subject_screen_no', label: '受试者筛选号' },
      { name: 'order_date', label: '医嘱日期' },
      { name: 'order_type', label: '医嘱类型' },
      { name: 'drug_name', label: '药品名称' },
      { name: 'dose', label: '剂量' },
      { name: 'dose_unit', label: '剂量单位' },
      { name: 'frequency', label: '频次' },
      { name: 'amount', label: '总量' },
      { name: 'route', label: '用法' },
      { name: 'remark', label: '备注' },
      { name: 'pharmacy', label: '药房' },
      { name: 'department', label: '科室' },
    ],
  },
  medical_record: {
    code: 'medical_record',
    label: '病历',
    table: 'medical_records',
    kind: 'record',
    sourceRank: 40, // 病历：事后概括
    columns: [
      { name: 'subject_screen_no', label: '受试者筛选号' },
      { name: 'record_date', label: '记录日期' },
      { name: 'record_type', label: '病历类型' },
      { name: 'diagnosis', label: '诊断' },
      { name: 'drug_name', label: '药品名称' },
      { name: 'dose', label: '剂量' },
      { name: 'dose_unit', label: '剂量单位' },
      { name: 'route', label: '用法' },
      { name: 'frequency', label: '频次' },
      { name: 'medication_source', label: '药物来源' },
      { name: 'start_date', label: '开始日期' },
      { name: 'end_date', label: '结束日期' },
    ],
  },
  prescription: {
    code: 'prescription',
    label: '处方',
    table: 'prescriptions',
    kind: 'record',
    sourceRank: 20, // 处方：开方原件
    columns: [
      { name: 'subject_screen_no', label: '受试者筛选号' },
      { name: 'prescription_no', label: '处方编号' },
      { name: 'prescription_date', label: '处方日期' },
      { name: 'drug_name', label: '药品名称' },
      { name: 'spec', label: '规格' },
      { name: 'dose', label: '剂量' },
      { name: 'dose_unit', label: '剂量单位' },
      { name: 'route', label: '用法' },
      { name: 'frequency', label: '频次' },
      { name: 'qty', label: '数量' },
      { name: 'days', label: '天数' },
      { name: 'prescriber', label: '开方医师' },
    ],
  },
  lab_report: {
    code: 'lab_report',
    label: '化验单',
    table: 'lab_results',
    kind: 'record',
    sourceRank: 20, // 化验单：实验室系统产出
    columns: [
      { name: 'subject_screen_no', label: '受试者筛选号' },
      { name: 'report_no', label: '报告编号' },
      { name: 'sample_no', label: '标本号' },
      { name: 'sample_date', label: '采样时间' },
      { name: 'report_date', label: '报告日期' },
      { name: 'specimen_type', label: '标本类型' },
      { name: 'test_code', label: '检验代码' },
      { name: 'test_item', label: '检验项目' },
      { name: 'result', label: '结果' },
      { name: 'unit', label: '单位' },
      { name: 'ref_range', label: '参考范围' },
      { name: 'flag', label: '异常标记' },
      { name: 'panel', label: '组名' },
      { name: 'test_method', label: '方法学' },
      { name: 'test_code_std', label: '标准码(码表归一)' },
    ],
    // 标准码由码表归一（config/lab_test_codes.json），AI 只负责读原文
    derive: (rec) => {
      const m = normalizeLabItem(rec.test_code, rec.test_item);
      return { test_code_std: m?.code ?? null };
    },
  },
  imaging_report: {
    code: 'imaging_report',
    label: '影像报告',
    table: 'imaging_reports',
    kind: 'record',
    sourceRank: 20, // 影像报告：科室系统产出，医师签名
    columns: [
      { name: 'subject_screen_no', label: '受试者筛选号' },
      { name: 'report_no', label: '检查号' },
      { name: 'exam_date', label: '检查日期' },
      { name: 'modality', label: '检查类型' },
      { name: 'body_part', label: '部位' },
      { name: 'finding', label: '所见' },
      { name: 'impression', label: '诊断' },
      { name: 'comparison', label: '既往对比' },
      { name: 'radiologist', label: '报告医师' },
      { name: 'reviewer', label: '审核医师' },
    ],
  },
  ecg_report: {
    code: 'ecg_report',
    label: '心电图',
    table: 'ecg_reports',
    kind: 'record',
    sourceRank: 20, // 功能检查：心电图机产出 + 医师签名（04 表"功能检查"档）
    columns: [
      { name: 'subject_screen_no', label: '受试者筛选号' },
      { name: 'report_no', label: '检查号' },
      { name: 'exam_date', label: '检查日期' },
      { name: 'heart_rate', label: '心率 bpm' },
      { name: 'pr_interval', label: 'PR 间期 ms' },
      { name: 'qrs_duration', label: 'QRS 时限 ms' },
      { name: 'qt_qtc', label: 'QT/QTc ms' },
      { name: 'qrs_axis', label: 'QRS 电轴' },
      { name: 'rv5_sv1', label: 'RV5/SV1 振幅 mV' },
      { name: 'rhythm', label: '心律' },
      { name: 'conclusion', label: '心电图诊断' },
      { name: 'technician', label: '采图技师' },
      { name: 'physician', label: '报告医生' },
    ],
  },
  sample_handling: {
    code: 'sample_handling',
    label: '生物样本处理记录',
    table: 'sample_handling',
    kind: 'record',
    sourceRank: 30, // 表格类：誊抄汇总
    columns: [
      { name: 'subject_screen_no', label: '受试者筛选号' },
      { name: 'sample_no', label: '样本编号' },
      { name: 'sample_type', label: '样本类型' },
      { name: 'collect_time', label: '采集时间' },
      { name: 'receive_time', label: '接收时间' },
      { name: 'process_time', label: '处理时间' },
      { name: 'centrifuge_params', label: '离心条件' },
      { name: 'aliquot_count', label: '分装份数' },
      { name: 'storage_cond', label: '保存条件' },
      { name: 'freeze_thaw', label: '冻融次数' },
      { name: 'ship_date', label: '寄送日期' },
      { name: 'courier_no', label: '快递单号' },
    ],
  },
  pathology_report: {
    code: 'pathology_report',
    label: '病理报告',
    table: 'pathology_reports',
    kind: 'record',
    sourceRank: 20, // 病理报告：病理科产出，医师签名
    columns: [
      { name: 'subject_screen_no', label: '受试者筛选号' },
      { name: 'report_no', label: '病理号/检测编号' },
      { name: 'report_date', label: '报告日期' },
      { name: 'specimen_date', label: '采集/送检日期' },
      { name: 'specimen_site', label: '标本部位' },
      { name: 'specimen_type', label: '标本类型' },
      { name: 'pathology_type', label: '病理类型' },
      { name: 'clinical_diagnosis', label: '临床诊断' },
      { name: 'test_method', label: '检测方法/项目' },
      { name: 'gross_finding', label: '肉眼所见' },
      { name: 'microscopy', label: '镜下所见/会诊意见' },
      { name: 'diagnosis', label: '病理诊断' },
      { name: 'molecular_result', label: '分子检测结果' },
      { name: 'reporter', label: '报告/检测者' },
      { name: 'reviewer', label: '审核医师' },
    ],
  },
};

/** 供前端下拉；查不到返回 undefined（调用方决定 400 / unreadable） */
export function getDocType(code: unknown): DocType | undefined {
  return DOC_TYPES[String(code ?? '')];
}
