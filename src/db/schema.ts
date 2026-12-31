/**
 * 项目库 schema —— PRAGMA user_version 版本化迁移，**一项目两库**（2026-12-28 拆库）：
 *   {code}_src.db  提取库（真源）：采集/识别得到的规范数据，只追加 → PROJECT_MIGRATIONS
 *   {code}_calc.db 派生库（计算结果）：库存投影 / 批号账本 / 差异项，可删掉重算 → CALC_MIGRATIONS
 * 历史迁移不改：v1~v7 仍在 src 建过派生表，v8 把它们从 src 删掉；拆库前老库的派生数据由 project.ts 搬到 calc。
 * 业务列表结构见 02-技术设计文档 §4.2；加字段只加迁移，不改历史迁移。
 */

export interface Migration {
  version: number;
  name: string;
  sql: string;
}

/** 派生表 DDL（src v1 历史建表与 calc v1 共用，防两边漂移） */
const DERIVED_DDL = {
  drug_inventory: `
    CREATE TABLE drug_inventory (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      kit_number TEXT,
      drug_name TEXT NOT NULL,
      batch_no TEXT,
      receipt_datetime TEXT,
      expiry_datetime TEXT,
      randomization_datetime TEXT,
      dispense_datetime TEXT,
      return_sponsor_datetime TEXT,
      source_run_id INTEGER,
      created_at TEXT,
      updated_at TEXT,
      notes TEXT
    );
    CREATE UNIQUE INDEX ux_inv_kit ON drug_inventory(kit_number) WHERE kit_number IS NOT NULL;
    CREATE INDEX ix_inv_batch ON drug_inventory(batch_no);`,
  diffs: `
    CREATE TABLE diffs (
      id INTEGER PRIMARY KEY,
      run_id INTEGER,
      rule_id TEXT,
      severity TEXT,
      object_type TEXT,
      kit_number TEXT,
      batch_no TEXT,
      drug_name TEXT,
      subject_screen_no TEXT,
      visit TEXT,
      title TEXT,
      detail_json TEXT,
      created_at TEXT
    );
    CREATE INDEX ix_diffs_rule ON diffs(rule_id);
    CREATE INDEX ix_diffs_kit ON diffs(kit_number);
    CREATE INDEX ix_diffs_batch ON diffs(batch_no);`,
  batch_ledger: `
    CREATE TABLE batch_ledger (
      id INTEGER PRIMARY KEY,
      run_id INTEGER,
      cutoff_date TEXT,
      drug_name TEXT,
      batch_no TEXT,
      recv_qty INTEGER,
      dispense_qty INTEGER,
      return_qty INTEGER,
      stock_calc INTEGER,
      report_stock INTEGER,
      report_allocated INTEGER,
      report_returned INTEGER,
      diff_calc INTEGER,
      diff_report INTEGER,
      created_at TEXT
    );`,
};

/** 被拆到派生库的三张表 */
export const CALC_TABLES = ['drug_inventory', 'batch_ledger', 'diffs'] as const;

/** uid 三件套（列 + 唯一索引 + 触发器；gen_uid 由 openProjectDb 注册，必须在 migrate 之前） */
const uidTriple = (t: string): string =>
  `ALTER TABLE ${t} ADD COLUMN uid TEXT;
    CREATE UNIQUE INDEX ux_${t}_uid ON ${t}(uid);
    CREATE TRIGGER ${t}_uid AFTER INSERT ON ${t} WHEN NEW.uid IS NULL
       BEGIN UPDATE ${t} SET uid = gen_uid() WHERE rowid = NEW.rowid; END;`;

/** v9：提取库各表的源数据等级（与 docTypes.ts sourceRank / SYSTEM_SOURCE_RANK 同步；派生库与空药盒不带） */
const SOURCE_RANK_BY_TABLE: Record<string, number> = {
  drug_events: 20, // IRT
  drug_dispense_records: 50, // EDC
  med_orders: 20,
  medical_records: 40,
  prescriptions: 20,
  lab_results: 20,
  imaging_reports: 20,
  sample_handling: 30,
  pathology_reports: 20,
};

export const PROJECT_MIGRATIONS: Migration[] = [
  {
    version: 1,
    name: 'init_core_tables',
    sql: `
    -- ============ 核心表1：药物库存表（仅 IRT 数据，以药物编号为轴） ============
    ${DERIVED_DDL.drug_inventory}

    -- ============ 核心表2：药物发放记录表（以 受试者-访视周期-药物 为轴） ============
    CREATE TABLE drug_dispense_records (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      subject_screen_no TEXT NOT NULL,
      drug_name TEXT,
      batch_no TEXT,
      injection_start_datetime TEXT,
      injection_end_datetime TEXT,
      injection_site TEXT,
      has_empty_box INTEGER NOT NULL DEFAULT 0,
      visit TEXT,
      kit_number TEXT,
      source_run_id INTEGER,
      created_at TEXT,
      updated_at TEXT,
      notes TEXT,
      UNIQUE(subject_screen_no, visit, drug_name, batch_no)
    );
    CREATE INDEX ix_disp_subject ON drug_dispense_records(subject_screen_no);

    -- ============ 事件流（按截止日期回算账本的原料，全量只追加） ============
    CREATE TABLE drug_events (
      id INTEGER PRIMARY KEY,
      kit_number TEXT,
      event_type TEXT,
      event_datetime TEXT,
      optime TEXT,
      drug_name TEXT,
      batch_no TEXT,
      qty INTEGER,
      subject_screen_no TEXT,
      visit TEXT,
      source_run_id INTEGER,
      UNIQUE(kit_number, event_type, optime)
    );
    CREATE INDEX ix_events_kit ON drug_events(kit_number);
    CREATE INDEX ix_events_type_date ON drug_events(event_type, event_datetime);

    -- ============ 支撑表：PDF 识别管线 ============
    CREATE TABLE scan_documents (
      id INTEGER PRIMARY KEY,
      filename TEXT,
      pdf_path TEXT,
      checksum TEXT,
      page_count INTEGER,
      photo_date TEXT,
      created_at TEXT,
      notes TEXT
    );
    CREATE TABLE scan_pages (
      id INTEGER PRIMARY KEY,
      document_id INTEGER REFERENCES scan_documents(id),
      page_no INTEGER,
      master_path TEXT,
      thumb_path TEXT,
      dpi INTEGER,
      width INTEGER,
      height INTEGER,
      recog_status TEXT,
      UNIQUE(document_id, page_no)
    );
    CREATE TABLE scan_boxes (
      id INTEGER PRIMARY KEY,
      page_id INTEGER REFERENCES scan_pages(id),
      box_no INTEGER,
      kit_number TEXT,
      batch TEXT,
      x1 REAL, y1 REAL, x2 REAL, y2 REAL,
      rotation INTEGER,
      status TEXT,
      confidence TEXT,
      notes TEXT
    );
    CREATE INDEX ix_boxes_kit ON scan_boxes(kit_number);

    -- ============ 数据覆盖（离线核对的门卫） ============
    CREATE TABLE data_coverage (
      source TEXT PRIMARY KEY,
      coverage_date TEXT,
      run_id INTEGER,
      updated_at TEXT
    );

    -- ============ 差异项（前端展示与 Excel 导出同源） ============
    ${DERIVED_DDL.diffs}

    -- ============ 批号账本（计算层物化，核对与导出消费） ============
    ${DERIVED_DDL.batch_ledger}

    -- ============ 运行留痕（GCP 溯源） ============
    CREATE TABLE extraction_runs (
      id INTEGER PRIMARY KEY,
      kind TEXT,
      system TEXT,
      status TEXT,
      verdict TEXT,
      snapshot_dir TEXT,
      summary TEXT,
      error TEXT,
      started_at TEXT,
      finished_at TEXT
    );
    `,
  },
  {
    version: 2,
    name: 'events_expiry',
    sql: `
    -- 有效期（来自收货单，仅 receipt 事件有值）；R9 发放晚于效期 的数据源
    ALTER TABLE drug_events ADD COLUMN expiry_date TEXT;
    `,
  },
  {
    version: 3,
    name: 'uid_for_aggregation',
    // 给需要跨库汇总的 8 张表加全局唯一、时间有序的 uid（UUIDv7，由 openProjectDb 注册的 gen_uid() 生成）。
    // 排除投影表 drug_inventory / batch_ledger（每次重建，uid 无意义）。
    // 触发器负责新行自动填 uid，现有 INSERT 代码无需改动；末尾 UPDATE 回填历史行。
    sql: [
      'drug_events', 'drug_dispense_records', 'diffs', 'extraction_runs',
      'data_coverage', 'scan_documents', 'scan_pages', 'scan_boxes',
    ].flatMap((t) => [uidTriple(t), `UPDATE ${t} SET uid = gen_uid() WHERE uid IS NULL;`]).join('\n'),
  },
  {
    version: 4,
    name: 'scan_pages_ai_raw',
    // 空盒识别 AI 原始输出留痕（GCP 可追溯：人工复核依据 / 解析失败时能看到模型到底说了什么）
    sql: `
    ALTER TABLE scan_pages ADD COLUMN ai_raw TEXT;
    `,
  },
  {
    version: 5,
    name: 'doc_type_records',
    // 文档识别链路泛化：scan_documents 加 doc_type（默认 empty_box 兼容旧行），
    // 每种非药盒文档一张固定列表。表结构在此静态写死（不从 recognize/docTypes.ts 生成）：
    // 迁移只对 version < 当前值的库跑一次，若按 registry 生成，日后新增类型时老库会缺表。
    // 以后每加一类 = 一个新迁移 + registry 一项 + prompts/<type>.md。
    // 业务列全 TEXT（键名 = prompt 输出 JSON 键）；uid 三件套沿用 v3 写法（gen_uid 由 openProjectDb 注册）。
    sql: [
      `ALTER TABLE scan_documents ADD COLUMN doc_type TEXT NOT NULL DEFAULT 'empty_box';`,
      ...recordTable('med_orders', [
        'subject_screen_no', 'order_date', 'order_type', 'drug_name', 'dose', 'dose_unit',
        'frequency', 'amount', 'route', 'remark', 'pharmacy', 'department',
      ]),
      ...recordTable('medical_records', [
        'subject_screen_no', 'record_date', 'record_type', 'diagnosis', 'drug_name', 'dose',
        'dose_unit', 'route', 'frequency', 'medication_source', 'start_date', 'end_date',
      ]),
      ...recordTable('prescriptions', [
        'subject_screen_no', 'prescription_no', 'prescription_date', 'drug_name', 'spec', 'dose',
        'dose_unit', 'route', 'frequency', 'qty', 'days', 'prescriber',
      ]),
      ...recordTable('lab_results', [
        'subject_screen_no', 'report_no', 'sample_no', 'sample_date', 'report_date', 'specimen_type',
        'test_code', 'test_item', 'result', 'unit', 'ref_range', 'flag',
      ]),
      ...recordTable('imaging_reports', [
        'subject_screen_no', 'report_no', 'exam_date', 'modality', 'body_part', 'finding',
        'impression', 'comparison', 'radiologist', 'reviewer',
      ]),
      ...recordTable('sample_handling', [
        'subject_screen_no', 'sample_no', 'sample_type', 'collect_time', 'receive_time', 'process_time',
        'centrifuge_params', 'aliquot_count', 'storage_cond', 'freeze_thaw', 'ship_date', 'courier_no',
      ]),
    ].join('\n'),
  },
  {
    version: 6,
    name: 'page_level_doc_type',
    // 全自动识别：文档类型由 AI 逐页判定，下沉到页级。NULL 时回落 scan_documents.doc_type
    // （老数据整份 = empty_box 不受影响；新上传文档级写 'auto' 占位）。
    sql: `
    ALTER TABLE scan_pages ADD COLUMN doc_type TEXT;
    CREATE INDEX ix_pages_doc_type ON scan_pages(doc_type);
    `,
  },
  {
    version: 7,
    name: 'pathology_reports',
    // 病理报告（组织病理 / 细胞病理 / 会诊意见 / 分子病理·基因检测）：病理科产出、医师签名的原始记录（源等级 20）。
    // 子类用 pathology_type 列区分，不拆类型。
    sql: recordTable('pathology_reports', [
      'subject_screen_no', 'report_no', 'report_date', 'specimen_date', 'specimen_site', 'specimen_type',
      'pathology_type', 'clinical_diagnosis', 'test_method', 'gross_finding', 'microscopy', 'diagnosis',
      'molecular_result', 'reporter', 'reviewer',
    ]).join('\n'),
  },
  {
    version: 8,
    name: 'split_calc_db',
    // 拆库（2026-12-28）：三张派生表搬到 {code}_calc.db（ATTACH 为 calc）。
    // 老库的派生数据由 openProjectDb 在本迁移之前搬走（见 project.ts），这里只负责从提取库删表。
    // 新项目：v1 建了又删，白做一次但无害；不改历史迁移。
    sql: CALC_TABLES.map((t) => `DROP TABLE IF EXISTS ${t};`).join('\n'),
  },
  {
    version: 9,
    name: 'source_rank',
    // 源数据等级（项目设计/04-源数据等级表.md）：提取库每行数据落库时带 source_rank，越小越接近真实事件。
    // 比对规则（待做）以 MIN(source_rank) 为基准质疑其他源；派生库不带 rank。
    // 值在此静态写死（迁移只跑一次），必须与 src/recognize/docTypes.ts 的 sourceRank / SYSTEM_SOURCE_RANK 一致：
    //   IRT 20 · EDC 50 · 医嘱 20 · 病历 40 · 处方 20 · 化验单 20 · 影像 20 · 样本处理 30 · 病理 20
    // 空药盒（scan_boxes）是实物证据，不加列。
    sql: [
      ...Object.entries(SOURCE_RANK_BY_TABLE).flatMap(([t, rank]) => [
        `ALTER TABLE ${t} ADD COLUMN source_rank INTEGER;`,
        `UPDATE ${t} SET source_rank = ${rank};`,
        `CREATE INDEX ix_${t}_rank ON ${t}(source_rank);`,
      ]),
    ].join('\n'),
  },
  {
    version: 10,
    name: 'lab_results_panel_method_code',
    // 化验单三列（2026-12-29）：panel 组名（肝功能/肾功能…）、test_method 方法学（速率法…）、
    // test_code_std 标准码（入库时按 config/lab_test_codes.json 码表归一，老数据跑 scripts/normalizeLabCodes.ts 回填）
    sql: `
    ALTER TABLE lab_results ADD COLUMN panel TEXT;
    ALTER TABLE lab_results ADD COLUMN test_method TEXT;
    ALTER TABLE lab_results ADD COLUMN test_code_std TEXT;
    CREATE INDEX ix_lab_std ON lab_results(test_code_std);
    `,
  },
  {
    version: 11,
    name: 'document_subject',
    // 受试者归属（2026-12-29）：医院单子几乎不印筛选号，归属主要靠文件名约定（如 10101_化验单.pdf）。
    // 文档级 subject_screen_no 入库时从文件名解析（subject_source='filename'，经 EDC 受试者列表校验）；
    // 记录级为空时回落文档级；两级都没有 = "待归属"（不阻塞识别，预览区有视图，可用 scripts/assignSubject.ts 指定）。
    sql: `
    ALTER TABLE scan_documents ADD COLUMN subject_screen_no TEXT;
    ALTER TABLE scan_documents ADD COLUMN subject_source TEXT;
    CREATE INDEX ix_docs_subject ON scan_documents(subject_screen_no);
    `,
  },
  {
    version: 12,
    name: 'ecg_reports',
    // 心电图报告（2026-12-31，按真实样本校准）：12 导联波形网格图 + 底部测值表（心率/PR/QRS/QT/QTc/电轴/RV5·SV1）+ 心电图诊断。
    // 功能检查类，科室机器产出 + 医师签名 → 源等级 20。SDTM 对应 EG 域（EGTESTCD=HR/PR/QRS/QTTC 等），此处按报告一行存原文测值。
    sql: recordTable('ecg_reports', [
      'subject_screen_no', 'report_no', 'exam_date', 'heart_rate', 'pr_interval', 'qrs_duration',
      'qt_qtc', 'qrs_axis', 'rv5_sv1', 'rhythm', 'conclusion', 'technician', 'physician',
    ], true).join('\n'),
  },
];

/** 派生库 {code}_calc.db 的迁移（ATTACH 名 calc） */
export const CALC_MIGRATIONS: Migration[] = [
  {
    version: 1,
    name: 'init_calc_tables',
    // 三张派生表，DDL 与 src v1 相同；diffs 带 uid（与 src v3 一致，用于跨库汇总）；投影/账本每次重建不要 uid
    sql: [DERIVED_DDL.drug_inventory, DERIVED_DDL.batch_ledger, DERIVED_DDL.diffs, uidTriple('diffs')].join('\n'),
  },
];

/** 文档类型 registry 之外的占位值：scan_documents.doc_type='auto' 表示"由 AI 逐页判定" */
export const DOC_TYPE_AUTO = 'auto';

/**
 * 文档识别记录表（v5）：系统列统一，业务列全 TEXT。
 * withSourceRank=true 时带 source_rank 列（v9 之后新建的记录表必须开；v5/v7 的历史迁移不开，由 v9 ALTER 补列）。
 */
function recordTable(table: string, cols: string[], withSourceRank = false): string[] {
  const colDefs = cols.map((c) => `      ${c} TEXT,`).join('\n');
  return [
    `CREATE TABLE ${table} (
      id INTEGER PRIMARY KEY,
      document_id INTEGER,
      page_id INTEGER,
      record_no INTEGER,
${colDefs}
      confidence TEXT,${withSourceRank ? `
      source_rank INTEGER,` : ''}
      status TEXT NOT NULL DEFAULT 'P',
      raw_text TEXT,
      notes TEXT,
      created_at TEXT,
      uid TEXT
    );`,
    `CREATE INDEX ix_${table}_page ON ${table}(page_id);`,
    `CREATE INDEX ix_${table}_doc ON ${table}(document_id);`,
    `CREATE UNIQUE INDEX ux_${table}_uid ON ${table}(uid);`,
    `CREATE TRIGGER ${table}_uid AFTER INSERT ON ${table} WHEN NEW.uid IS NULL
       BEGIN UPDATE ${table} SET uid = gen_uid() WHERE rowid = NEW.rowid; END;`,
  ];
}

export const GLOBAL_SCHEMA = `
PRAGMA journal_mode=WAL;

CREATE TABLE IF NOT EXISTS projects (
  code TEXT PRIMARY KEY,
  display_name TEXT,
  created_at TEXT,
  last_extract_at TEXT,
  last_reconcile_at TEXT
);

CREATE TABLE IF NOT EXISTS ai_config (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  base_url TEXT,
  api_key_encrypted TEXT,
  model TEXT,
  tested_at TEXT,
  tested_ok INTEGER
);

CREATE TABLE IF NOT EXISTS saved_accounts (
  project_code TEXT,
  system TEXT,
  account TEXT,
  password_encrypted TEXT,
  PRIMARY KEY (project_code, system)
);
`;
