import { AppError, classifyError } from '../src/util/appError';
import { PasswordError } from '../src/drivers/base';
import { submitJob, getJob, log } from '../src/jobs/jobManager';

async function main() {
  // 1. AppError 直抛 → 码原样保留
  const c1 = classifyError(new AppError('PROJECT_NOT_FOUND_EDC', 'AK112-312'));
  console.log('1 AppError:', c1.code, '|', c1.message.slice(0, 60));

  // 2. PasswordError（继承 AppError）→ AUTH_BAD_CREDENTIALS
  const c2 = classifyError(new PasswordError());
  console.log('2 PasswordError:', c2.code, '|', c2.hint.slice(0, 30));

  // 3. fetch 网络错误 → NET_UNREACHABLE
  try {
    await fetch('https://no-such-host-xyz.invalid/');
  } catch (e) {
    const c3 = classifyError(e);
    console.log('3 fetch failed:', c3.code);
  }

  // 4. 未知错误 → UNKNOWN_ERROR
  const c4 = classifyError(new Error('随便什么奇怪错误'));
  console.log('4 unknown:', c4.code);

  // 5. submitJob 内部 catch 自动分类
  const job = submitJob('test', 'TEST', async (job) => {
    log(job, '准备抛错');
    throw new AppError('NET_UNREACHABLE', 'connect ECONNREFUSED 1.2.3.4:443');
  });
  await new Promise((r) => setTimeout(r, 200));
  const j = getJob(job.id)!;
  console.log('5 job:', j.status, '|', j.errorCode, '|', (j.error ?? '').slice(0, 50), '|', j.errorHint?.slice(0, 30));

  console.log('验证完成');
}

main().catch((e) => {
  console.error('TEST FAILED:', e);
  process.exit(1);
});
