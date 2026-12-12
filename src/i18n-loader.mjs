import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { execFileSync } from 'node:child_process';
import { CONFIG_FILE, DEFAULT_I18N_REPO, readUserConfig } from './paths.mjs';

export { DEFAULT_I18N_REPO };

export function resolveI18nRepoDir(customPath, configPath = CONFIG_FILE) {
  const cfg = readUserConfig(configPath);
  const configuredRepo = typeof cfg.i18nRepo === 'string' && cfg.i18nRepo.trim() ? cfg.i18nRepo.trim() : null;
  const candidates = [customPath, configuredRepo, DEFAULT_I18N_REPO].filter(Boolean);
  for (const dir of candidates) {
    const abs = path.resolve(dir);
    if (
      fs.existsSync(path.join(abs, 'src', 'dom-translator.js')) &&
      fs.existsSync(path.join(abs, 'src', 'dictionary.js'))
    ) {
      return abs;
    }
  }
  return null;
}

// 在无 require / fs / process 的隔离 VM 中仅解析纯词典对象，避免宿主机直接执行第三方脚本
function loadDictionaryDataSandboxed(dictPath) {
  const code = fs.readFileSync(dictPath, 'utf8');
  const sandbox = { module: { exports: {} }, exports: {} };
  vm.runInNewContext(code, sandbox, { filename: dictPath, timeout: 5000 });
  const exported = sandbox.module.exports || sandbox.exports;
  if (!exported || typeof exported.dictionary !== 'object' || typeof exported.coreWords !== 'object') {
    throw new Error(`Invalid dictionary exports in ${dictPath}`);
  }
  return {
    dictionary: exported.dictionary,
    coreWords: exported.coreWords,
  };
}

export function loadDomTranslatorInjection(customPath, configPath = CONFIG_FILE) {
  const repoDir = resolveI18nRepoDir(customPath, configPath);
  if (!repoDir) {
    return null;
  }
  const templatePath = path.join(repoDir, 'src', 'dom-translator.js');
  const dictPath = path.join(repoDir, 'src', 'dictionary.js');
  const templateSource = fs.readFileSync(templatePath, 'utf8').replace(/\r\n?/g, '\n');
  if (
    !templateSource.includes('/* __AGY_DICTIONARY__ */ {}') ||
    !templateSource.includes('/* __AGY_CORE_WORDS__ */ {}')
  ) {
    throw new Error(`Unexpected dom-translator.js template format at ${templatePath}`);
  }
  const { dictionary, coreWords } = loadDictionaryDataSandboxed(dictPath);
  const dictJson = JSON.stringify(dictionary, null, 4);
  const coreJson = JSON.stringify(coreWords, null, 4);
  const injectionCode = templateSource
    .replace('/* __AGY_DICTIONARY__ */ {}', () => dictJson)
    .replace('/* __AGY_CORE_WORDS__ */ {}', () => coreJson)
    .trim();

  if (injectionCode.length < 100) {
    throw new Error(`Assembled DOM_TRANSLATOR_INJECTION unexpectedly short from ${repoDir}`);
  }
  return {
    repoDir,
    injectionCode,
    dictCount: Object.keys(dictionary).length,
  };
}

function gitEnv() {
  return {
    ...process.env,
    PATH: `/opt/homebrew/bin:/usr/local/bin:${process.env.PATH || '/usr/bin:/bin'}`,
    GIT_TERMINAL_PROMPT: '0',
  };
}

export function getI18nRepoInfo(customPath, configPath = CONFIG_FILE) {
  const repoDir = resolveI18nRepoDir(customPath, configPath);
  if (!repoDir) {
    return { installed: false, repoDir: null };
  }
  let commit = 'unknown';
  let commitDate = 'unknown';
  try {
    commit = execFileSync('git', ['-C', repoDir, 'rev-parse', '--short', 'HEAD'], {
      encoding: 'utf8',
      timeout: 5000,
      env: gitEnv(),
    }).trim();
    commitDate = execFileSync('git', ['-C', repoDir, 'log', '-1', '--format=%ci'], {
      encoding: 'utf8',
      timeout: 5000,
      env: gitEnv(),
    }).trim();
  } catch {
    // 非 git 目录时保留 unknown
  }
  return { installed: true, repoDir, commit, commitDate };
}

export function updateI18nRepo(customPath, configPath = CONFIG_FILE) {
  const repoDir = resolveI18nRepoDir(customPath, configPath);
  if (!repoDir) {
    return { ok: false, updated: false, reason: 'repo_not_found' };
  }
  const env = gitEnv();
  const before = execFileSync('git', ['-C', repoDir, 'rev-parse', '--short', 'HEAD'], {
    encoding: 'utf8',
    timeout: 5000,
    env,
  }).trim();
  const output = execFileSync('git', ['-C', repoDir, 'pull', '--ff-only'], {
    encoding: 'utf8',
    timeout: 30000,
    env,
  }).trim();
  const after = execFileSync('git', ['-C', repoDir, 'rev-parse', '--short', 'HEAD'], {
    encoding: 'utf8',
    timeout: 5000,
    env,
  }).trim();
  return { ok: true, updated: before !== after, before, after, output };
}
