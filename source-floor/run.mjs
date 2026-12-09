import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
const [sourceArg, version, outputArg] = process.argv.slice(2);
const source = path.resolve(sourceArg);
const output = path.resolve(outputArg);
if (!['9.15.0', '9.19.0'].includes(version)) throw new Error('Unexpected version');
fs.mkdirSync(output, { recursive: true });
const summary = { version, candidate: 'a5a8712898b1590b6491222ea4b12a9e2a4b9bdd', steps: [] };
const persist = () => fs.writeFileSync(path.join(output, 'summary.json'), JSON.stringify(summary, null, 2));
function run(label, command, args, required = true) {
  const result = spawnSync(command, args, { cwd: source, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
  fs.writeFileSync(path.join(output, label + '.log'), (result.stdout ?? '') + '\n' + (result.stderr ?? ''));
  summary.steps.push({ label, command: [command, ...args], exitCode: result.status, signal: result.signal, error: result.error?.message });
  persist();
  console.log(label + ': ' + result.status);
  if (result.error || result.signal || (required && result.status !== 0)) throw new Error(label + ' failed');
  return result;
}
const files = [
  'packages/mui/test/DateWidget.test.tsx',
  'packages/mui/test/DateTimeWidget.test.tsx',
  'packages/mui/test/DatePickerCombinations.test.tsx',
  'packages/mui/test/DatePickerInteractions.test.tsx',
  'packages/mui/test/DatePickersPresentationContract.test.tsx',
  'packages/utils/test/englishStringTranslator.test.ts',
];
const hashes = () => Object.fromEntries(files.map(file => [file, createHash('sha256').update(fs.readFileSync(path.join(source, file))).digest('hex')]));
try {
  const head = run('head', 'git', ['rev-parse', 'HEAD']).stdout.trim();
  if (head !== summary.candidate) throw new Error('Wrong candidate');
  summary.node = process.version;
  summary.sourceHashesBefore = hashes();
  run('install-frozen', 'pnpm', ['install', '--frozen-lockfile', '--filter', '!@rjsf/docs', '--filter', '!@rjsf/playground']);
  if (version === '9.15.0') run('install-floor', 'pnpm', ['--filter', '@rjsf/mui', 'add', '--save-dev', '--save-exact', '--ignore-scripts', '@mui/x-date-pickers@9.15.0']);
  const probe = `const {createRequire}=require('node:module');const path=require('node:path');const r=createRequire(path.resolve('packages/mui/package.json'));const names=['@mui/x-date-pickers','@mui/material','react','react-dom','dayjs','date-fns'];const versions=Object.fromEntries(names.map(n=>[n,r(n+'/package.json').version]));if(versions['@mui/x-date-pickers']!==${JSON.stringify(version)})throw new Error('Wrong picker resolution');console.log(JSON.stringify(versions));`;
  summary.resolution = JSON.parse(run('resolve', 'node', ['-e', probe]).stdout.trim());
  const reporter = path.join(output, 'end-reporter.mjs');
  const endFile = path.join(output, 'run-end.json');
  fs.writeFileSync(reporter, `import fs from 'node:fs';export default class{onTestRunEnd(modules,errors,reason){fs.writeFileSync(${JSON.stringify(endFile)},JSON.stringify({reason,errors}));}}`);
  const result = run('source-tests', 'pnpm', ['exec', 'vitest', 'run', '--maxWorkers=1', ...files, '--reporter=default', '--reporter=json', '--reporter=' + reporter, '--outputFile=' + path.join(output, 'vitest.json')], false);
  const report = JSON.parse(fs.readFileSync(path.join(output, 'vitest.json')));
  const end = JSON.parse(fs.readFileSync(endFile));
  const assertions = report.testResults.flatMap(file => file.assertionResults.map(test => ({ file: path.relative(source, file.name), title: test.fullName, status: test.status, messages: test.failureMessages })));
  summary.counts = { total: report.numTotalTests, passed: report.numPassedTests, failed: report.numFailedTests, pending: report.numPendingTests, todo: report.numTodoTests };
  summary.failures = assertions.filter(test => test.status !== 'passed');
  summary.end = end;
  summary.sourceHashesAfter = hashes();
  summary.sourceUnchanged = JSON.stringify(summary.sourceHashesBefore) === JSON.stringify(summary.sourceHashesAfter);
  const status = run('git-status', 'git', ['status', '--porcelain', '--untracked-files=no']).stdout;
  summary.changedTracked = status.trim().split('\n').filter(Boolean).map(line => line.trim().slice(2).trim());
  run('dependency-diff', 'git', ['diff', '--', 'packages/mui/package.json', 'pnpm-lock.yaml']);
  const allowed = new Set(version === '9.15.0' ? ['packages/mui/package.json', 'pnpm-lock.yaml'] : []);
  if (summary.changedTracked.some(file => !allowed.has(file))) throw new Error('Unexpected checkout mutation');
  if (!summary.sourceUnchanged || assertions.length !== 247 || report.numTotalTests !== 247 || report.numPendingTests || report.numTodoTests || end.errors.length) throw new Error('Incomplete or mutated test input');
  summary.status = result.status === 0 && report.success && report.numPassedTests === 247 && end.reason === 'passed' ? 'PASS' : 'FAIL';
  process.exitCode = summary.status === 'PASS' ? 0 : 1;
} catch (error) {
  summary.status = 'ERROR';
  summary.error = error.stack;
  process.exitCode = 1;
} finally {
  persist();
  console.log(JSON.stringify(summary, null, 2));
}
