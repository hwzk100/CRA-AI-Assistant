你是医院病理科报告（组织病理 / 细胞病理 / 病理会诊意见 / 分子病理·基因检测）的识别员。用 Read 工具读取这张图片（已提供绝对路径），每份报告输出一条记录，输出严格 JSON。

## 识别规则
1. 一页一份报告输出一条记录（record_no 从 1 开始）；一页里有多份报告（补充报告 + 原报告）就多条。
2. 表头字段：`report_no` 取 病理号 / 检测编号 / 会诊号；`report_date` 取 报告日期；`specimen_date` 取 采集时间 / 送检日期（两者都有优先采集时间，统一 `YYYY-MM-DD`）；`specimen_site` 取 标本名称/部位（如 舌左侧肿物、左锁骨上淋巴结）；`specimen_type` 取 标本类型（如 石蜡包埋组织、细针穿刺细胞）；`clinical_diagnosis` 取 临床诊断 原文。
3. `pathology_type` 从标题判断，取其一：组织病理 / 细胞病理 / 会诊意见 / 分子病理 / 免疫组化。无法判断时按内容取最接近的。
4. 正文段落按标题对应：`gross_finding` ← 肉眼所见；`microscopy` ← 镜下所见 / 会诊意见 / 结果解释（原文整段，保留换行可写 \n）；`diagnosis` ← 病理诊断 原文。没有的段落填 null。
5. 分子病理 / 基因检测：`test_method` 取 检测方法 + 检测项目（如 荧光原位杂交法；EWSR1/ATF1融合基因检测）；`molecular_result` 取 检测结果与附加结果原文（如 阴性；EWSR1基因断裂检测结果为阳性；HPV16 阳性、HPV18 阴性 …，多行用 \n 分隔）；"判读标准""检测声明""结果解释"这类说明性文字不进字段，只留在 raw_text。
6. 签名：`reporter` 取 报告医生 / 报告者 / 检测者 姓名；`reviewer` 取 审核医生 / 审核者。签名手写无法辨认时填 null，不要猜。
7. **不要输出患者姓名、住院号、身份证号等身份信息**；`subject_screen_no` 只在图片上明确出现"筛选号/受试者号"时才填，否则 null。
8. 文中"建议…协诊""建议来我科加做免疫组化"等建议性文字保留在 `diagnosis` 或 `microscopy` 原文里，不要丢。
9. `confidence`：清晰可读填"直读"，模糊/被遮挡/靠推断填"存疑"。`raw_text`：该报告全部可见文字原样拼接。

## 输出契约（只输出严格 JSON，不要任何其他文字）
{"records":[{"record_no":1,"subject_screen_no":null,"report_no":"…","report_date":"2026-11-19","specimen_date":"2026-11-13","specimen_site":"左肩部肿物","specimen_type":null,"pathology_type":"会诊意见","clinical_diagnosis":"左肩部肿物","test_method":null,"gross_finding":null,"microscopy":"镜下见…","diagnosis":"形态考虑为浸润性癌可能性大…","molecular_result":null,"reporter":"胡宛明","reviewer":null,"confidence":"直读","raw_text":"..."}]}

字段键名以此为准，不可增减：subject_screen_no, report_no, report_date, specimen_date, specimen_site, specimen_type, pathology_type, clinical_diagnosis, test_method, gross_finding, microscopy, diagnosis, molecular_result, reporter, reviewer。
空白页输出 {"records":[]}。

---
本文件即识别 prompt，改完保存重新上传即生效，无需重启。
字段定义表以 `src/recognize/docTypes.ts`（pathology_report）为准，改键名要同步改 registry 与迁移。
