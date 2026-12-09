import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const controls = path.dirname(fileURLToPath(import.meta.url));
const [candidate, baseline, work] = process.argv.slice(2).map((value) => path.resolve(value));
if (!candidate || !baseline || !work || work.startsWith(candidate + path.sep) || work.startsWith(baseline + path.sep))
  throw new Error('Consumers must be outside the source checkouts');
const results = path.join(work, 'results');
fs.mkdirSync(results, { recursive: true });
const summary = {
  commands: [],
  packages: {},
  consumers: {},
  typeChecks: [],
  runtimeChecks: [],
  diagnostics: [],
  upgrades: [],
  npmCacheHit: process.env.NPM_CACHE_HIT ?? 'unknown',
  controlSHA: process.env.GITHUB_SHA ?? null,
};
const save = (file, value) => fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n');
const persist = () => save(path.join(results, 'summary.json'), summary);
const hash = (data) => createHash('sha256').update(data).digest('hex');
const environment = {
  ...process.env,
  CI: 'true',
  HUSKY: '0',
  TZ: 'UTC',
  npm_config_force: 'false',
  npm_config_legacy_peer_deps: 'false',
  npm_config_strict_peer_deps: 'false',
};
delete environment.NODE_PATH;
if (/--conditions/.test(environment.NODE_OPTIONS ?? ''))
  throw new Error('Custom resolution conditions are not allowed');
let sequence = 0;
function run(label, executable, args, cwd, required = true) {
  const started = performance.now();
  console.log('START ' + label);
  const result = spawnSync(executable, args, {
    cwd,
    env: environment,
    encoding: 'utf8',
    timeout: 900000,
    maxBuffer: 64 * 1024 * 1024,
  });
  const log = String(++sequence).padStart(2, '0') + '-' + label + '.log';
  fs.writeFileSync(path.join(results, log), (result.stdout ?? '') + '\n' + (result.stderr ?? ''));
  summary.commands.push({
    label,
    command: [executable, ...args],
    exitCode: result.status,
    seconds: (performance.now() - started) / 1000,
    log,
    error: result.error?.message,
  });
  persist();
  console.log('END ' + label + ' ' + result.status);
  if (result.error || result.signal || result.status === null)
    throw new Error(label + ' did not complete normally; see ' + log);
  if (required && result.status !== 0) throw new Error(label + ' failed; see ' + log);
  return result;
}
const cleanOutput = (value) => (value ?? '').replace(/\u001b\[[0-9;]*m/g, '').trim();
function knownNodeNextDiagnostic(result, folder) {
  const expected = "node_modules/@mui/x-date-pickers/DateCalendar/PickersSlideTransition.d.mts(2,41): error TS7016: Could not find a declaration file for module 'react-transition-group/CSSTransition'. '" +
    folder + "/node_modules/react-transition-group/cjs/CSSTransition.js' implicitly has an 'any' type.";
  return result.status === 1 && !result.error && !result.signal &&
    cleanOutput(result.stdout) === expected && cleanOutput(result.stderr) === '';
}
function runTests(label, folder, args = []) {
  const reportName = label + '.json';
  const endFile = path.join(results, label + '-end.json');
  const reporter = path.join(folder, 'run-end-reporter.mjs');
  fs.writeFileSync(reporter, `import fs from 'node:fs';\nexport default class RunEndReporter {\n  onTestRunEnd(modules, errors, reason) {\n    fs.writeFileSync(${JSON.stringify(endFile)}, JSON.stringify({ reason, errors }));\n  }\n}\n`);
  const result = run(label, path.join(folder, 'node_modules/.bin/vitest'),
    ['run', ...args, '--reporter=default', '--reporter=json', '--reporter=' + reporter,
      '--outputFile=' + path.join(results, reportName)], folder, false);
  const report = JSON.parse(fs.readFileSync(path.join(results, reportName), 'utf8'));
  const end = JSON.parse(fs.readFileSync(endFile, 'utf8'));
  const assertions = report.testResults.flatMap((file) =>
    file.assertionResults.map((test) => ({ ...test, file: path.basename(file.name) })));
  if (!['passed', 'failed'].includes(end.reason) || end.errors.length ||
      report.testResults.some((file) => file.message ||
        (file.status === 'failed' && !file.assertionResults.some((test) => test.status === 'failed'))) ||
      assertions.length !== report.numTotalTests)
    throw new Error(label + ' has incomplete results or additional execution errors');
  return { result, report, assertions, reportName };
}
function allTestsPassed(tests, count, allowFiltered = false) {
  return tests.result.status === 0 && tests.report.success && tests.report.numPassedTests === count &&
    tests.report.numFailedTests === 0 && tests.report.numTodoTests === 0 &&
    (allowFiltered || tests.report.numPendingTests === 0);
}
const dismissalTitle = 'uses a field edit accepted after dismissal for the next Cancel';
function knownFocusFailure(tests, file, title, received, count, allowFiltered = false) {
  const failed = tests.assertions.filter((test) => test.status === 'failed');
  const message = cleanOutput(failed[0]?.failureMessages?.[0]);
  return tests.result.status === 1 && !tests.report.success && failed.length === 1 &&
    tests.report.numFailedTests === 1 && tests.report.numPassedTests === count - 1 &&
    tests.report.numTodoTests === 0 && (allowFiltered || tests.report.numPendingTests === 0) &&
    failed[0].file === file && failed[0].title === title && failed[0].failureMessages.length === 1 &&
    /expect\(element\)\.toHaveTextContent\(\)/.test(message) &&
    message.includes('Expected element to have text content:\n  2026-04-08T06:20:30.125Z\nReceived:\n  ' + received);
}
const git = (folder, ...args) => run('git-' + sequence, 'git', args, folder).stdout.trim();
const names = ['utils', 'validator-ajv8', 'core', 'mui'];
const packageDirs = {};
function buildAndPack(label, source) {
  const destination = path.join(work, label + '-packages');
  fs.mkdirSync(destination, { recursive: true });
  run(
    label + '-install',
    'pnpm',
    ['install', '--frozen-lockfile', '--filter', '!@rjsf/docs', '--filter', '!@rjsf/playground'],
    source,
  );
  const packages = {};
  for (const name of names) {
    const folder = path.join(source, 'packages', name);
    run(label + '-build-' + name, 'pnpm', ['run', 'build'], folder);
    run(label + '-pack-' + name, 'pnpm', ['pack', '--pack-destination', destination], folder);
    const version = JSON.parse(fs.readFileSync(path.join(folder, 'package.json'))).version;
    const tarball = path.join(destination, `rjsf-${name}-${version}.tgz`);
    if (!fs.existsSync(tarball)) throw new Error('Expected pack output missing: ' + tarball);
    const manifest = JSON.parse(
      run(label + '-manifest-' + name, 'tar', ['-xOf', tarball, 'package/package.json'], source).stdout,
    );
    const files = run(label + '-contents-' + name, 'tar', ['-tzf', tarball], source)
      .stdout.trim()
      .split('\n');
    if (
      !files.includes('package/lib/index.js') ||
      !files.includes('package/lib/index.d.ts') ||
      !files.some((file) => file.startsWith('package/src/'))
    )
      throw new Error('Pack output incomplete: ' + name);
    for (const section of ['dependencies', 'peerDependencies', 'optionalDependencies']) {
      if (Object.values(manifest[section] ?? {}).some((value) => value.startsWith('workspace:')))
        throw new Error('Unconverted workspace dependency in ' + name);
    }
    if (label === 'candidate' && name === 'mui') {
      if (
        manifest.peerDependencies['@mui/x-date-pickers'] !== '^9.15.0' ||
        !manifest.peerDependenciesMeta['@mui/x-date-pickers'].optional ||
        !manifest.exports['./date-pickers']
      )
        throw new Error('Picker manifest differs from selected support policy');
      for (const file of ['package/lib/date-pickers.js', 'package/lib/date-pickers.d.ts'])
        if (!files.includes(file)) throw new Error('Missing public picker output');
      const entry = run('picker-client-entry', 'tar', ['-xOf', tarball, 'package/lib/date-pickers.js'], source).stdout;
      if (!/^['"]use client['"];?/m.test(entry)) throw new Error('Picker client boundary was lost');
    }
    packages['@rjsf/' + name] = tarball;
    summary.packages[label + '/' + name] = { version, sha256: hash(fs.readFileSync(tarball)), manifest, files };
  }
  packageDirs[label] = packages;
  persist();
}
const common = {
  '@emotion/react': '11.14.0',
  '@emotion/styled': '11.14.1',
  '@mui/icons-material': '9.6.0',
  '@mui/material': '9.6.0',
  '@mui/system': '9.6.0',
  react: '19.3.1',
  'react-dom': '19.3.1',
};
const devDependencies = {
  '@testing-library/react': '16.3.3',
  '@testing-library/user-event': '14.6.13',
  '@testing-library/jest-dom': '8.0.0',
  '@types/react': '19.3.3',
  '@types/react-dom': '19.3.0',
  '@types/node': '26.6.11',
  'jsdom-testing-mocks': '1.16.0',
  jsdom: '31.0.1',
  typescript: '7.0.2',
  vitest: '5.1.2',
  vite: '8.4.0',
};
const installFlags = ['--no-audit', '--no-fund', '--ignore-scripts'];
function writeManifest(folder, label, version) {
  const dependencies = {
    ...common,
    ...Object.fromEntries(Object.entries(packageDirs[label]).map(([name, file]) => [name, 'file:' + file])),
  };
  if (version) Object.assign(dependencies, { '@mui/x-date-pickers': version, dayjs: '1.11.23', 'date-fns': '4.4.0' });
  save(path.join(folder, 'package.json'), {
    name: 'picker-consumer-check',
    version: '1.0.0',
    private: true,
    type: 'module',
    dependencies,
    devDependencies,
  });
}
function prepareChecks(folder, source, optIn) {
  fs.copyFileSync(path.join(controls, 'root.test.tsx'), path.join(folder, 'root.test.tsx'));
  let setup = fs.readFileSync(path.join(source, 'testing/testSetup.ts'), 'utf8');
  setup = setup
    .replace("from '../packages/utils/src/constants.ts'", "from '@rjsf/utils'")
    .replace("from '../packages/utils/src/logOnce.ts'", "from '@rjsf/utils'");
  if (/from ['"]\.\./.test(setup)) throw new Error('Unmapped source dependency in test setup');
  fs.writeFileSync(path.join(folder, 'setup.ts'), setup);
  if (optIn) {
    fs.copyFileSync(path.join(source, 'testing/pinTimeZone.ts'), path.join(folder, 'pinTimeZone.ts'));
    for (const name of ['DateWidget', 'DateTimeWidget', 'DatePickerInteractions', 'DatePickerCombinations']) {
      let body = fs.readFileSync(path.join(source, `packages/mui/test/${name}.test.tsx`), 'utf8');
      body = body
        .replaceAll("from '../src/index.ts'", "from '@rjsf/mui'")
        .replaceAll("from '../../../testing/pinTimeZone.ts'", "from './pinTimeZone.ts'");
      if (/from ['"]\.\./.test(body)) throw new Error('Unmapped private test import: ' + name);
      fs.writeFileSync(path.join(folder, name + '.test.tsx'), body);
    }
  }
  const app = `import Form from '@rjsf/mui';\nimport validator from '@rjsf/validator-ajv8';\n${optIn ? "import { DateWidget, DateTimeWidget } from '@rjsf/mui/date-pickers';\nimport { LocalizationProvider } from '@mui/x-date-pickers/LocalizationProvider';\nimport { AdapterDayjs } from '@mui/x-date-pickers/AdapterDayjs';\n" : ''}export function Consumer() { return ${optIn ? '<LocalizationProvider dateAdapter={AdapterDayjs}>' : ''}<Form schema={{ type: 'string', format: 'date' }} validator={validator}${optIn ? ' widgets={{ DateWidget, DateTimeWidget }}' : ''} />${optIn ? '</LocalizationProvider>' : ''}; }\n`;
  fs.writeFileSync(path.join(folder, 'app.tsx'), app);
  fs.writeFileSync(
    path.join(folder, 'vite.config.mjs'),
    `export default { build: { lib: { entry: './app.tsx', formats: ['es'], fileName: 'consumer' }, minify: false } };\n`,
  );
  fs.writeFileSync(
    path.join(folder, 'vitest.config.mjs'),
    `export default { test: { globals: true, environment: 'jsdom', setupFiles: ['./setup.ts'], maxWorkers: 1, testTimeout: 15000 } };\n`,
  );
  for (const mode of ['NodeNext', 'Bundler'])
    save(path.join(folder, 'tsconfig.' + mode + '.json'), {
      compilerOptions: {
        target: 'ES2022',
        module: mode === 'NodeNext' ? 'NodeNext' : 'ESNext',
        moduleResolution: mode,
        jsx: 'react-jsx',
        strict: true,
        skipLibCheck: false,
        noEmit: true,
        types: ['react', 'react-dom'],
      },
      files: ['app.tsx'],
    });
  save(path.join(folder, 'tsconfig.json'), { compilerOptions: { jsx: 'react-jsx' } });
}
function inspectInstall(label, folder, version, optIn) {
  const tools = {};
  for (const tool of ['tsc', 'vite', 'vitest']) {
    const executable = path.join(folder, 'node_modules/.bin', tool);
    const resolved = fs.realpathSync(executable);
    if (!resolved.startsWith(path.join(folder, 'node_modules') + path.sep))
      throw new Error('Consumer tool escapes its installation: ' + resolved);
    tools[tool] = resolved;
  }
  summary.diagnostics.push({ label, tools });

  const script = `import fs from 'node:fs'; import {createRequire} from 'node:module'; const from=createRequire(import.meta.url); const entry=from.resolve('@rjsf/mui'); const fromMui=createRequire(entry); const resolved={entry}; for(const name of ['@rjsf/mui','@rjsf/core','@rjsf/utils','@rjsf/validator-ajv8']) { const file=fs.realpathSync(from.resolve(name)); if(!file.startsWith(process.cwd()+'/node_modules/') || !file.includes('/lib/')) throw new Error('Source/workspace resolution: '+file); resolved[name]=file; } for(const name of ['@mui/x-date-pickers','dayjs','date-fns']) { for(const resolve of [from,fromMui]) { let file; try {file=resolve.resolve(name+'/package.json')} catch(e) {if(e.code!=='MODULE_NOT_FOUND')throw e;} if(${JSON.stringify(!!version)}) {if(!file)throw new Error('Expected dependency absent: '+name); resolved[name]=JSON.parse(fs.readFileSync(file)).version;} else if(file) throw new Error('Unexpected optional dependency: '+name); } } if(${JSON.stringify(!!version)} && resolved['@mui/x-date-pickers']!==${JSON.stringify(version)})throw new Error('Wrong X version'); ${optIn ? "resolved.pickers=from.resolve('@rjsf/mui/date-pickers'); await import('@rjsf/mui/date-pickers');" : ''} await import('@rjsf/mui'); console.log(JSON.stringify(resolved));`;
  fs.writeFileSync(path.join(folder, 'resolve.mjs'), script);
  const evidence = run(label + '-resolution', 'node', ['resolve.mjs'], folder);
  summary.consumers[label] = JSON.parse(evidence.stdout);
  run(label + '-tree', 'npm', ['ls', '--all', '--json'], folder);
  for (const mode of ['NodeNext', 'Bundler']) {
    const result = run(
      label + '-types-' + mode,
      path.join(folder, 'node_modules/.bin/tsc'),
      ['-p', 'tsconfig.' + mode + '.json', '--pretty', 'false'],
      folder,
      false,
    );
    const check = { label, mode, exitCode: result.status, acceptance: result.status === 0 ? 'PASS' : 'FAIL' };
    if (result.status !== 0 && optIn) {
      fs.writeFileSync(
        path.join(folder, 'native-picker.tsx'),
        "import { DatePicker } from '@mui/x-date-pickers/DatePicker';\nimport { LocalizationProvider } from '@mui/x-date-pickers/LocalizationProvider';\nimport { AdapterDayjs } from '@mui/x-date-pickers/AdapterDayjs';\nexport function NativePicker() { return <LocalizationProvider dateAdapter={AdapterDayjs}><DatePicker /></LocalizationProvider>; }\n",
      );
      const config = JSON.parse(fs.readFileSync(path.join(folder, 'tsconfig.' + mode + '.json')));
      config.files = ['native-picker.tsx'];
      save(path.join(folder, 'tsconfig.native-' + mode + '.json'), config);
      const upstream = run(
        label + '-native-picker-types-' + mode,
        path.join(folder, 'node_modules/.bin/tsc'),
        ['-p', 'tsconfig.native-' + mode + '.json', '--pretty', 'false'],
        folder,
        false,
      );
      check.nativePickerExitCode = upstream.status;
      check.sameDiagnostics = result.stdout === upstream.stdout && result.stderr === upstream.stderr;
      fs.writeFileSync(
        path.join(folder, 'rjsf-entry.tsx'),
        "import Form from '@rjsf/mui';\nimport validator from '@rjsf/validator-ajv8';\nimport { DateWidget, DateTimeWidget } from '@rjsf/mui/date-pickers';\nexport function EntryTypes() { return <Form schema={{ type: 'string', format: 'date' }} validator={validator} widgets={{ DateWidget, DateTimeWidget }} />; }\n",
      );
      config.files = ['rjsf-entry.tsx'];
      save(path.join(folder, 'tsconfig.entry-' + mode + '.json'), config);
      const entry = run(
        label + '-entry-types-' + mode,
        path.join(folder, 'node_modules/.bin/tsc'),
        ['-p', 'tsconfig.entry-' + mode + '.json', '--pretty', 'false'],
        folder,
        false,
      );
      check.rjsfEntryExitCode = entry.status;
      if (mode === 'NodeNext' && ['9.15.0', '9.19.0'].includes(version) &&
          knownNodeNextDiagnostic(result, folder) && knownNodeNextDiagnostic(upstream, folder) &&
          check.sameDiagnostics && entry.status === 0)
        check.acceptance = 'KNOWN_NATIVE_MUI_DECLARATION_LIMITATION';
    }
    summary.typeChecks.push(check);
    persist();
  }
  run(label + '-bundle', path.join(folder, 'node_modules/.bin/vite'), ['build'], folder);
  const runtime = runTests(label + '-runtime', folder);
  const runtimeCheck = { label, exitCode: runtime.result.status, report: runtime.reportName,
    passed: runtime.report.numPassedTests, failed: runtime.report.numFailedTests,
    acceptance: allTestsPassed(runtime, optIn ? 181 : 1) ? 'PASS' : 'FAIL' };
  summary.runtimeChecks.push(runtimeCheck);
  if (runtime.result.status !== 0 && optIn) {
    const testFile = path.join(folder, 'DateTimeWidget.test.tsx');
    const original = fs.readFileSync(testFile, 'utf8');
    const title = dismissalTitle;
    const start = original.indexOf("    it('" + title);
    const end = original.indexOf('\n    });', start) + '\n    });'.length;
    if (start < 0 || end < start) throw new Error('Dismissal diagnostic target changed');
    const block = original.slice(start, end);
    const observed = block.replace(
      "      await user.keyboard('7');",
      "      expect(document.activeElement).toBe(document.body);\n      await user.keyboard('7');",
    );
    fs.writeFileSync(testFile, original.replace(block, observed));
    const isolated = runTests(label + '-isolated-dismiss', folder, ['DateTimeWidget.test.tsx', '-t', title]);
    const explicit = block.replace(
      "      await user.click(screen.getByRole('spinbutton', { name: /^day$/i }));",
      "      await user.keyboard('{Escape}');\n      await user.click(screen.getByRole('spinbutton', { name: /^day$/i }));\n      expect(screen.getByRole('spinbutton', { name: /^day$/i })).toHaveFocus();",
    );
    if (observed === block || explicit === block) throw new Error('Dismissal diagnostic insertion failed');
    fs.writeFileSync(testFile, original.replace(block, explicit));
    let dismissed;
    try {
      dismissed = runTests(label + '-explicit-dismiss', folder);
    } finally {
      fs.writeFileSync(testFile, original);
    }
    fs.writeFileSync(path.join(folder, 'native-focus.test.tsx'), "import { useState } from 'react';\nimport { DateTimePicker } from '@mui/x-date-pickers/DateTimePicker';\nimport { LocalizationProvider } from '@mui/x-date-pickers/LocalizationProvider';\nimport { AdapterDayjs } from '@mui/x-date-pickers/AdapterDayjs';\nimport dayjs from 'dayjs';\nimport { render, screen } from '@testing-library/react';\nimport { userEvent } from '@testing-library/user-event';\nimport pinTimeZone from './pinTimeZone.ts';\n\npinTimeZone('America/Los_Angeles');\nbeforeEach(() => vi.stubGlobal('matchMedia', vi.fn((query: string) => ({\n  matches: query === '(pointer: fine)', media: query, onchange: null,\n  addListener: vi.fn(), removeListener: vi.fn(), addEventListener: vi.fn(), removeEventListener: vi.fn(),\n  dispatchEvent: () => true,\n}))));\nafterEach(() => vi.unstubAllGlobals());\nfunction NativeParent() {\n  const [value, setValue] = useState(() => dayjs('2026-04-15T23:20:30.125-07:00'));\n  return <LocalizationProvider dateAdapter={AdapterDayjs}>\n    <DateTimePicker label='Departure' value={value} onChange={(next, context) => {\n      if (next?.isValid() && context.validationError === null) setValue(next);\n    }} slotProps={{ field: { clearable: true } }} />\n    <output aria-label='Native saved departure'>{value.toISOString()}</output>\n  </LocalizationProvider>;\n}\nit('compares native picker focus after a field click dismisses the popup', async () => {\n  const user = userEvent.setup();\n  render(<NativeParent />);\n  await user.click(screen.getByRole('button', { name: /choose date/i }));\n  await user.click(screen.getByRole('spinbutton', { name: /^day$/i }));\n  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();\n  console.log('native dismiss focus', {\n    tag: document.activeElement?.tagName,\n    label: document.activeElement?.getAttribute('aria-label'),\n  });\n  await user.keyboard('7');\n  expect(screen.getByRole('status', { name: 'Native saved departure' })).toHaveTextContent('2026-04-08T06:20:30.125Z');\n});\n");
    const nativeFile = path.join(folder, 'native-focus.test.tsx');
    fs.writeFileSync(nativeFile, fs.readFileSync(nativeFile, 'utf8').replace(
      "  await user.keyboard('7');",
      "  expect(document.activeElement).toBe(document.body);\n  await user.keyboard('7');",
    ));
    const nativeFocus = runTests(label + '-native-dismiss', folder, ['native-focus.test.tsx']);
    const originalMatches = knownFocusFailure(runtime, 'DateTimeWidget.test.tsx', title,
      '2026-04-15T23:20:30.125-07:00', 181);
    const isolatedMatches = knownFocusFailure(isolated, 'DateTimeWidget.test.tsx', title,
      '2026-04-15T23:20:30.125-07:00', 1, true);
    const nativeMatches = knownFocusFailure(nativeFocus, 'native-focus.test.tsx',
      'compares native picker focus after a field click dismisses the popup', '2026-04-16T06:20:30.125Z', 1);
    if (label === 'picker-floor' && version === '9.15.0' && originalMatches && isolatedMatches &&
        nativeMatches && allTestsPassed(dismissed, 181))
      runtimeCheck.acceptance = 'KNOWN_NATIVE_MUI_JSDOM_FOCUS_LIMITATION';
    summary.diagnostics.push({ label, isolatedExitCode: isolated.result.status,
      explicitDismissExitCode: dismissed.result.status, explicitDismissPassed: dismissed.report.numPassedTests,
      nativeDismissExitCode: nativeFocus.result.status, originalMatches, isolatedMatches, nativeMatches,
      acceptance: runtimeCheck.acceptance });
  }
  persist();
  fs.copyFileSync(path.join(folder, 'package-lock.json'), path.join(results, label + '-lock.json'));
}
try {
  const target = JSON.parse(fs.readFileSync(path.join(controls, 'target.json')));
  summary.target = target;
  if (
    git(candidate, 'rev-parse', 'HEAD') !== target.merge ||
    git(candidate, 'rev-parse', 'HEAD^{tree}') !== target.tree ||
    git(baseline, 'rev-parse', 'HEAD') !== target.base
  )
    throw new Error('Checkout differs from frozen CI input');
  const parents = git(candidate, 'show', '-s', '--format=%P', 'HEAD').split(' ');
  if (parents.length !== 2 || parents[0] !== target.base || parents[1] !== target.head)
    throw new Error('Unexpected PR merge parents');
  summary.node = process.version;
  summary.npm = run('npm-version', 'npm', ['--version'], work).stdout.trim();
  buildAndPack('candidate', candidate);
  buildAndPack('baseline', baseline);
  for (const [label, version, optIn] of [
    ['root-without-picker', null, false],
    ['picker-floor', '9.15.0', true],
    ['picker-development', '9.19.0', true],
  ]) {
    const folder = path.join(work, label);
    fs.mkdirSync(folder);
    writeManifest(folder, 'candidate', version);
    run(label + '-install', 'npm', ['install', ...installFlags], folder);
    prepareChecks(folder, candidate, optIn);
    inspectInstall(label, folder, version, optIn);
  }
  for (const version of ['9.0.0', '9.15.0']) {
    const label = 'upgrade-' + version;
    const old = path.join(work, label + '-baseline');
    const upgrade = path.join(work, label + '-candidate');
    fs.mkdirSync(old);
    writeManifest(old, 'baseline', version);
    run(label + '-baseline-install', 'npm', ['install', ...installFlags], old);
    prepareChecks(old, baseline, false);
    // Copy the installed baseline before bundler and test caches contain its absolute paths
    fs.cpSync(old, upgrade, { recursive: true, verbatimSymlinks: true });
    inspectInstall(label + '-baseline', old, version, false);
    const before = JSON.parse(fs.readFileSync(path.join(upgrade, 'package-lock.json')));
    const metadata = JSON.parse(fs.readFileSync(path.join(upgrade, 'package.json')));
    metadata.dependencies['@rjsf/mui'] = 'file:' + packageDirs.candidate['@rjsf/mui'];
    save(path.join(upgrade, 'package.json'), metadata);
    const installed = run(label + '-candidate-install', 'npm', ['install', ...installFlags], upgrade, false);
    const after = JSON.parse(fs.readFileSync(path.join(upgrade, 'package-lock.json')));
    const changed = [...new Set([...Object.keys(before.packages), ...Object.keys(after.packages)])].filter(
      (key) => JSON.stringify(before.packages[key]) !== JSON.stringify(after.packages[key]),
    );
    save(path.join(results, label + '-before-lock.json'), before);
    save(path.join(results, label + '-after-lock.json'), after);
    const prunedExtraneous = changed.filter((key) => before.packages[key]?.extraneous === true && !after.packages[key]);
    const unexpected = changed.filter((key) => key !== '' && key !== 'node_modules/@rjsf/mui' && !prunedExtraneous.includes(key));
    summary.upgrades.push({ label, installExitCode: installed.status, changed, prunedExtraneous, unexpected,
      differences: changed.map((key) => ({ key, before: before.packages[key], after: after.packages[key] })) });
    persist();
    if (version === '9.0.0') {
      if (installed.status === 0 || !/ERESOLVE/.test(installed.stderr ?? ''))
        throw new Error('Legacy installation did not report the expected peer conflict');
      if (changed.length) throw new Error('Failed legacy upgrade changed its lock');
      summary.consumers[label] = { expectedPeerConflict: true, unchangedLock: true };
    } else {
      if (installed.status !== 0) throw new Error('Supported upgrade installation failed');
      inspectInstall(label + '-candidate', upgrade, version, false);
      summary.consumers[label] = { upgradePassed: true, lockChangedEntries: changed };
    }
  }
  if (summary.upgrades.some((check) => check.unexpected.length > 0))
    throw new Error('Upgrade lock changed additional entries; inspect upgrades');
  if (summary.typeChecks.some((check) => check.acceptance === 'FAIL'))
    throw new Error('Consumer type checks failed; inspect typeChecks and native-picker controls');
  if (summary.runtimeChecks.some((check) => check.acceptance === 'FAIL'))
    throw new Error('Consumer runtime checks failed; inspect runtimeChecks');
  summary.status = 'PASS';
  summary.knownLimitations = [...summary.typeChecks, ...summary.runtimeChecks]
    .filter((check) => check.acceptance.startsWith('KNOWN_'));
} catch (error) {
  summary.status = 'FAIL';
  summary.error = error.stack;
  console.error(error.stack);
  process.exitCode = 1;
} finally {
  persist();
  if (process.env.GITHUB_STEP_SUMMARY) {
    const checks = [...summary.typeChecks, ...summary.runtimeChecks];
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY,
      '# Packed consumer checks\n\nOverall acceptance: **' + summary.status + '**\n\n' +
      '| Check | Raw exit | Acceptance |\n|---|---:|---|\n' +
      checks.map((check) => `| ${check.label}${check.mode ? ' / ' + check.mode : ''} | ${check.exitCode} | ${check.acceptance} |`).join('\n') +
      '\n\nKnown limitations retain their raw failures in the artifact. NodeNext acceptance requires the exact native MUI diagnostic and a passing RJSF entry check. The 9.15 jsdom focus exception also requires all 181 tests to pass with explicit dismissal and refocusing.\n');
  }
}
