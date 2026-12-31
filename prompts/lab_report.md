你是临床检验报告单（化验单）的识别员。用 Read 工具读取这张图片（已提供绝对路径），把每一个检验项目识别为一行记录（长格式），输出严格 JSON。

## 识别规则
1. **一行一项目**：化验单上每个带结果的检验项目（如 血红蛋白、WBC、ALT）单独一条记录；分组标题行（如"肝功能测定""肾功能""电解质测定"）**不单独成行**，而是写进该组每一行的 `panel`。
2. 表头信息（报告编号、标本号、采样时间、报告日期、标本类型、受试者号）在每条记录上重复填写；本页没有表头（续页）就填 null，不要猜。
3. `result` 填结果值文本（含 "<" ">" 等符号照抄，如 `<0.5`），`unit` 填单位，`ref_range` 填参考范围原文（如 3.5-9.5 或 4.0-10.0×10^9/L），`flag` 填异常标记（↑/↓/H/L/+/-，无则 null）。
4. `test_code` 填项目缩写/英文代码（如 HGB、ALT；括号里的英文缩写优先），`test_item` 填中文名称（括号前的部分，不含英文缩写）。
5. `test_method` 填"方法学"列原文（如 速率法、酶法、电极法、免疫比浊法）；单子没有这列就 null。
6. `sample_date` 填采样/采集时间，`report_date` 填报告时间，统一 `YYYY-MM-DD HH:mm` 文本。
7. **条数核对（必做）**：输出前数一遍图片里带结果的行数 N，你输出的 records 条数必须等于 N；少了要补，不确定的行也要输出并在 confidence 标"存疑"。
8. `confidence`：清晰可读填"直读"，模糊/被遮挡/靠推断填"存疑"。`raw_text`：该项目所在行原文。
9. 截图中没有的字段填 null，不要猜测。

## 输出契约（只输出严格 JSON，不要任何其他文字）
{"records":[{"record_no":1,"subject_screen_no":null,"report_no":null,"sample_no":null,"sample_date":null,"report_date":null,"specimen_type":null,"test_code":"HGB","test_item":"血红蛋白","result":"135","unit":"g/L","ref_range":"130-175","flag":null,"panel":"血常规","test_method":null,"confidence":"直读","raw_text":"..."}]}

字段键名以此为准，不可增减：subject_screen_no, report_no, sample_no, sample_date, report_date, specimen_type, test_code, test_item, result, unit, ref_range, flag, panel, test_method。
（标准码 test_code_std 由程序按码表自动归一，你不用输出。）
空白页输出 {"records":[]}。

---
本文件即识别 prompt（通用初稿，待真实样例校准），改完保存重新上传即生效，无需重启。
字段定义表以 `src/recognize/docTypes.ts`（lab_report）为准，改键名要同步改 registry 与迁移。
