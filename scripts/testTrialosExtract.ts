/**
 * P5 试跑脚本：用产品代码路径（runTrialosExtraction）对指定研究跑一次 EDC 提取。
 * 2026-12-21：EDC 账号只可见 AK120-302，故用其验证管线（AK112-312 需先开通 EDC 权限）。
 * 用法：npx tsx scripts/testTrialosExtract.ts <account> <password> <projectCode>
 */
import { openProjectDb, startRun, finishRun } from '../src/db/project';
import { runTrialosExtraction } from '../src/collectors/trialosDispense';
import { Job } from '../src/jobs/jobManager';

async function main() {
  const [account, password, projectCode] = process.argv.slice(2);
  if (!account || !password || !projectCode) {
    throw new Error('用法: npx tsx scripts/testTrialosExtract.ts <account> <password> <projectCode>');
  }
  const job: Job = {
    id: 'test-edc', kind: 'edc', projectCode, status: 'running',
    progress: { done: 0, total: 0 }, logs: [], createdAt: Date.now(),
  };
  const db = openProjectDb(projectCode);
  const runId = startRun(db, 'extraction', 'edc-trialos');
  try {
    const result = await runTrialosExtraction(db, projectCode, { account, password }, {
      job,
      onCaptcha: async () => { throw new Error('EDC 登录不应需要验证码'); },
    }, runId);
    console.log('SUMMARY:', result.summary);
    console.log('--- job logs ---');
    for (const l of job.logs) console.log(' ', l);
    finishRun(db, runId, 'success', { summary: result.summary });
  } catch (e: any) {
    console.error('FAILED:', e?.message ?? e);
    finishRun(db, runId, 'failed', { error: String(e?.message ?? e) });
    process.exit(1);
  } finally {
    db.close();
  }
}

main();
