# prompts/ —— 文档识别 prompt（外置，改完即生效）

**用户不选类型**：上传后每页先用 `_classify.md` 判定类别（喂 500px 缩略图，判不出再用原图判一次），命中下表某类才进提取；判不出标"无法识别图片类型"，不提取。

| 文件 | 类型 | 落表 |
|---|---|---|
| `_classify.md` | **分类器**（不是类型，下划线开头） | 结果写 `scan_pages.doc_type` |
| `empty_box.md` | 空药盒 | `scan_boxes`（契约 `{"boxes":[...]}` 不变） |

| 文件 | 类型 | 落表 |
|---|---|---|
| `empty_box.md` | 空药盒 | `scan_boxes`（契约 `{"boxes":[...]}` 不变） |
| `order.md` | 医嘱 | `med_orders` |
| `medical_record.md` | 病历 | `medical_records` |
| `prescription.md` | 处方 | `prescriptions` |
| `lab_report.md` | 化验单 | `lab_results` |
| `imaging_report.md` | 影像报告 | `imaging_reports` |
| `pathology_report.md` | 病理报告（含分子病理/基因检测） | `pathology_reports` |
| `sample_handling.md` | 生物样本处理记录 | `sample_handling` |

- 运行时 `readFileSync`，每页识别前读一次，**改完不用重启**。
- 提取契约固定为 `{"records":[{"record_no":1,"<列键>":...,"confidence":"直读|存疑","raw_text":"该行原文"}]}`，键名以 `src/recognize/docTypes.ts` 为准；多出的键会被忽略，缺的键落 NULL。
- 改键名 / 加新类型 = 改 registry + 新增数据库迁移（`src/db/schema.ts`）+ 在 `_classify.md` 可选类别表加一行，不是只改本目录。
- 本 README 不是类型。
