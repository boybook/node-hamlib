#!/usr/bin/env node
/**
 * Build Hamlib from source at the commit pinned in hamlib-source.json.
 *
 * Every platform builds the same commit:
 *   Linux/macOS: scripts/build-hamlib.sh runs in the system shell
 *   Windows:     scripts/build-hamlib.sh runs in MSYS2's MINGW64 shell
 *
 * Usage:
 *   node scripts/build-hamlib.js [--prefix=<path>] [--minimal] [--force]
 *
 * Options:
 *   --prefix=<path>   Install path (default: ./hamlib-build)
 *   --minimal         Leave out language bindings, readline and XML
 *   --force           Rebuild even if the prefix already holds this commit
 *
 * Environment:
 *   HAMLIB_COMMIT      Build another commit (testing only)
 *   HAMLIB_REPOSITORY  Fetch from another repository (testing only)
 *   MSYS2_ROOT         MSYS2 install directory on Windows (default: C:/msys64 or D:/msys64)
 */

const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { createLogger } = require('./logger');

const projectRoot = path.join(__dirname, '..');

/**
 * The Hamlib source to build: hamlib-source.json, unless overridden.
 */
function readHamlibSource() {
  const pinned = JSON.parse(fs.readFileSync(path.join(projectRoot, 'hamlib-source.json'), 'utf8'));
  return {
    ...pinned,
    repository: process.env.HAMLIB_REPOSITORY || pinned.repository,
    commit: process.env.HAMLIB_COMMIT || pinned.commit,
    overridden: Boolean(process.env.HAMLIB_COMMIT || process.env.HAMLIB_REPOSITORY),
  };
}

/**
 * The commit recorded in a prefix by an earlier build, or null.
 */
function installedCommit(prefix) {
  try {
    const stamp = fs.readFileSync(path.join(prefix, 'hamlib-source.txt'), 'utf8');
    const match = stamp.match(/^commit=(\S+)$/m);
    return match ? match[1] : null;
  } catch {
    return null;
  }
}

/**
 * Hamlib's shared library in a prefix: lib/ on Unix, bin/ on Windows.
 */
function findInstalledLibrary(prefix) {
  for (const dir of ['lib', 'bin']) {
    let files;
    try {
      files = fs.readdirSync(path.join(prefix, dir));
    } catch {
      continue;
    }
    const lib = files.find(f => /^libhamlib(\.so\.\d+|\.\d+\.dylib|-\d+\.dll)$/.test(f));
    if (lib) return path.join(prefix, dir, lib);
  }
  return null;
}

function findMsys2Bash() {
  const roots = [process.env.MSYS2_ROOT, 'C:/msys64', 'D:/msys64'].filter(Boolean);
  for (const root of roots) {
    const bash = path.join(root, 'usr', 'bin', 'bash.exe');
    if (fs.existsSync(bash)) return bash;
  }
  throw new Error('MSYS2 not found. Install MSYS2 or set MSYS2_ROOT.');
}

function parseArgs(argv, logger) {
  const config = { prefix: path.join(projectRoot, 'hamlib-build'), minimal: false, force: false };
  for (const arg of argv) {
    if (arg.startsWith('--prefix=')) {
      config.prefix = path.resolve(arg.substring('--prefix='.length));
    } else if (arg === '--minimal') {
      config.minimal = true;
    } else if (arg === '--force') {
      config.force = true;
    } else if (arg === '--help' || arg === '-h') {
      config.help = true;
    } else {
      logger.warning(`Unknown argument: ${arg}`);
    }
  }
  return config;
}

function main() {
  const logger = createLogger('Building Hamlib');
  const config = parseArgs(process.argv.slice(2), logger);
  if (config.help) {
    console.log(fs.readFileSync(__filename, 'utf8').split('*/')[0]);
    return;
  }

  const startTime = Date.now();
  const source = readHamlibSource();
  logger.start();
  logger.log(`Hamlib ${source.version} @ ${source.commit}`, 'info');
  if (source.overridden) {
    logger.warning('Building an overridden Hamlib source (HAMLIB_COMMIT / HAMLIB_REPOSITORY)');
  }
  logger.log(`Install path: ${config.prefix}`, 'info');

  const existing = installedCommit(config.prefix);
  if (!config.force && existing && existing.startsWith(source.commit) && findInstalledLibrary(config.prefix)) {
    logger.log(`Prefix already holds ${existing}, skipping build (--force to rebuild)`, 'success');
    return;
  }

  const workDir = path.join(os.tmpdir(), `hamlib-src-${source.commit.slice(0, 12)}`);
  fs.mkdirSync(workDir, { recursive: true });

  const script = path.join(__dirname, 'build-hamlib.sh');
  const scriptArgs = [source.repository, source.commit, config.prefix, workDir];
  if (config.minimal) scriptArgs.push('--minimal');

  let command;
  let args;
  const env = { ...process.env };
  if (process.platform === 'win32') {
    command = findMsys2Bash();
    args = ['-l', script.replace(/\\/g, '/'), ...scriptArgs];
    env.MSYSTEM = 'MINGW64';
    env.CHERE_INVOKING = '1';
    // Fetch with the git Windows itself uses (Git for Windows) rather than
    // whatever MSYS2 has: build-hamlib.sh runs "$GIT".
    const where = spawnSync('where', ['git'], { encoding: 'utf8' });
    const windowsGit = where.status === 0 && where.stdout.split(/\r?\n/).find(Boolean);
    if (windowsGit && !env.GIT) env.GIT = windowsGit.trim();
    // The MSYS2 login shell resets PKG_CONFIG_PATH; hand ours over separately.
    if (process.env.PKG_CONFIG_PATH) env.HAMLIB_PKG_CONFIG_PATH = process.env.PKG_CONFIG_PATH;
  } else {
    command = 'bash';
    args = [script, ...scriptArgs];
  }

  logger.log(`Running ${path.basename(script)}${process.platform === 'win32' ? ' in MSYS2 MINGW64' : ''}`, 'info');
  const result = spawnSync(command, args, { stdio: 'inherit', env, cwd: projectRoot });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${path.basename(script)} exited with status ${result.status}`);
  }

  const library = findInstalledLibrary(config.prefix);
  if (!library) {
    throw new Error(`No Hamlib shared library under ${config.prefix}`);
  }
  if (!fs.existsSync(path.join(config.prefix, 'include', 'hamlib', 'rig.h'))) {
    throw new Error(`No Hamlib headers under ${config.prefix}`);
  }
  logger.log(`Installed ${path.basename(library)}`, 'success');

  fs.rmSync(workDir, { recursive: true, force: true });
  logger.success((Date.now() - startTime) / 1000);
}

module.exports = { readHamlibSource, installedCommit, findInstalledLibrary };

if (require.main === module) {
  try {
    main();
  } catch (error) {
    console.error(`[build-hamlib] ERROR: ${error.message}`);
    process.exit(1);
  }
}
