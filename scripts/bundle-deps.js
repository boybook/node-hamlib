#!/usr/bin/env node

/**
 * Unified cross-platform dependency bundling
 * Bundles non-system dependencies for Windows, macOS, and Linux
 */

const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');
const { createLogger } = require('./logger');

const logger = createLogger('Bundling Dependencies');

function exists(p) {
  try {
    fs.accessSync(p);
    return true;
  } catch {
    return false;
  }
}

function getTargetDir(platform = process.platform, arch = process.arch) {
  const platformMap = {
    'win32': 'win32',
    'darwin': 'darwin',
    'linux': 'linux'
  };

  const mappedPlatform = platformMap[platform] || platform;
  const dir = path.join(__dirname, '..', 'prebuilds', `${mappedPlatform}-${arch}`);
  const nodeBin = path.join(dir, 'node.napi.node');

  if (!exists(dir)) {
    throw new Error(`Target directory not found: ${dir}`);
  }

  if (!exists(nodeBin)) {
    throw new Error(`Binary not found: ${nodeBin}`);
  }

  return { dir, nodeBin };
}

/**
 * Windows bundling
 *
 * Copies every non-system DLL that node.napi.node needs, directly or through
 * another DLL (hamlib_shim.dll, libhamlib-<N>.dll, libusb-1.0.dll, MinGW
 * runtime DLLs), into the prebuild directory. Fails if any stays unresolved.
 */
class WindowsBundler {
  constructor(targetDir, nodeBin) {
    this.targetDir = targetDir;
    this.nodeBin = nodeBin;
  }

  /**
   * Directories to take bundled DLLs from, most specific first. MinGW's own
   * bin/ comes last so a library built for this package (e.g. libusb from
   * build-libusb.sh) wins over a same-named copy installed there.
   */
  searchDirs() {
    const root = path.join(__dirname, '..');
    const dirs = [
      path.join(root, 'shim-build'),
      process.env.HAMLIB_PREFIX && path.join(process.env.HAMLIB_PREFIX, 'bin'),
      path.join(root, 'hamlib-build', 'bin'),
      process.env.HAMLIB_ROOT && path.join(process.env.HAMLIB_ROOT, 'bin'),
    ];

    // <prefix>/lib/pkgconfig on PKG_CONFIG_PATH -> <prefix>/bin
    const pkgConfigPath = process.env.PKG_CONFIG_PATH || '';
    const entries = pkgConfigPath.includes(';') ? pkgConfigPath.split(';') : pkgConfigPath.split(':');
    for (const entry of entries) {
      if (!entry) continue;
      // MSYS2 form /d/a/x -> D:/a/x
      const win = entry.replace(/^\/([a-zA-Z])\//, (_, drive) => `${drive.toUpperCase()}:/`);
      dirs.push(path.join(win, '..', '..', 'bin'));
    }

    if (process.env.MINGW_CC) dirs.push(path.dirname(process.env.MINGW_CC));
    if (process.env.MINGW_PREFIX) dirs.push(path.join(process.env.MINGW_PREFIX, 'bin'));
    dirs.push('C:/msys64/mingw64/bin', 'D:/msys64/mingw64/bin');

    return [...new Set(dirs.filter(d => d && exists(d)).map(d => path.resolve(d)))];
  }

  /**
   * DLL names a PE file imports, lower-cased.
   */
  getDependencies(file) {
    try {
      execSync('where dumpbin', { stdio: 'ignore' });
      const output = execSync(`dumpbin /dependents "${file}"`, {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore']
      });
      const deps = [];
      let inDepsSection = false;
      for (const line of output.split('\n')) {
        if (line.includes('has the following dependencies')) {
          inDepsSection = true;
          continue;
        }
        if (!inDepsSection) continue;
        if (line.includes('Summary')) break;
        const match = line.match(/^\s+(\S+\.(dll|exe))\s*$/i);
        if (match) deps.push(match[1].toLowerCase());
      }
      return deps;
    } catch {
      // No dumpbin: fall back to MinGW objdump
    }
    const output = execSync(`objdump -p "${file}"`, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore']
    });
    const deps = [];
    for (const line of output.split('\n')) {
      const match = line.match(/DLL Name:\s*(\S+\.(dll|exe))/i);
      if (match) deps.push(match[1].toLowerCase());
    }
    return deps;
  }

  strip(file) {
    try {
      execSync(`strip --strip-unneeded "${file}"`, { stdio: 'pipe' });
    } catch (e) {
      logger.log(`Could not strip ${path.basename(file)}: ${e.message}`, 'warning');
    }
  }

  isSystemDll(name) {
    const systemRoot = process.env.SystemRoot || 'C:/Windows';
    return exists(path.join(systemRoot, 'System32', name));
  }

  /**
   * The on-disk path of a DLL in dir, matched case-insensitively, or null.
   */
  findIn(dir, name) {
    try {
      const file = fs.readdirSync(dir).find(f => f.toLowerCase() === name);
      return file ? path.join(dir, file) : null;
    } catch {
      return null;
    }
  }

  async bundle() {
    const dirs = this.searchDirs();
    logger.debug(`DLL search directories:\n  ${dirs.join('\n  ')}`);

    const queue = [this.nodeBin];
    const seen = new Set();
    const missing = [];

    while (queue.length > 0) {
      const file = queue.shift();
      for (const dep of this.getDependencies(file)) {
        if (seen.has(dep)) continue;
        seen.add(dep);
        // The host executable (node.exe, electron.exe, ...) is never bundled,
        // even if a search directory happens to hold one.
        if (dep.endsWith('.exe') || /^(api|ext)-ms-win-/i.test(dep)) continue;

        const bundled = this.findIn(this.targetDir, dep);
        if (bundled) {
          queue.push(bundled);
          continue;
        }

        let source = null;
        for (const dir of dirs) {
          source = this.findIn(dir, dep);
          if (source) break;
        }
        if (source) {
          const dest = path.join(this.targetDir, path.basename(source));
          fs.copyFileSync(source, dest);
          // Hamlib and the shim are built with debug info; drop it
          if (/^(libhamlib-\d+|hamlib_shim)\.dll$/i.test(path.basename(dest))) this.strip(dest);
          logger.log(`Copied ${path.basename(source)} (from ${path.dirname(source)})`, 'success');
          queue.push(dest);
        } else if (!this.isSystemDll(dep)) {
          missing.push(`${dep} (needed by ${path.basename(file)})`);
        }
      }
    }

    if (missing.length > 0) {
      throw new Error(`Unresolved DLL dependencies:\n  ${missing.join('\n  ')}`);
    }
    logger.log('All DLL dependencies resolved', 'success');
  }
}

/**
 * macOS bundling
 */
class MacOSBundler {
  constructor(targetDir, nodeBin) {
    this.targetDir = targetDir;
    this.nodeBin = nodeBin;
  }

  checkDylibbundler() {
    try {
      execSync('which dylibbundler', { stdio: 'ignore' });
      return true;
    } catch {
      return false;
    }
  }

  getSearchPaths() {
    const arch = process.arch;
    const homebrewPrefix = arch === 'arm64' ? '/opt/homebrew' : '/usr/local';

    const paths = [];

    if (process.env.HAMLIB_PREFIX) {
      paths.push(path.join(process.env.HAMLIB_PREFIX, 'lib'));
    }

    paths.push(
      path.join(homebrewPrefix, 'opt/hamlib/lib'),
      path.join(homebrewPrefix, 'opt/fftw/lib'),
      path.join(homebrewPrefix, 'opt/gcc/lib/gcc/current'),
      path.join(homebrewPrefix, 'opt/gcc@14/lib/gcc/14'),
      path.join(homebrewPrefix, 'opt/gcc@13/lib/gcc/13'),
      path.join(homebrewPrefix, 'lib')
    );

    return paths.filter(p => exists(p));
  }

  async bundle() {
    if (!this.checkDylibbundler()) {
      throw new Error('dylibbundler not found');
    }

    const searchPaths = this.getSearchPaths();
    logger.debug(`Search paths: ${searchPaths.length} directories`);

    // Build dylibbundler command
    let cmd = `dylibbundler -x "${this.nodeBin}" -d "${this.targetDir}" -p "@loader_path/"`;

    for (const searchPath of searchPaths) {
      cmd += ` -s "${searchPath}"`;
    }

    cmd += ' -b -of';  // -b: bundle dependencies; -of: overwrite files left by an earlier run

    logger.startSpinner('Running dylibbundler...');

    // dylibbundler asks on stdin for the directory of any library it cannot
    // resolve, and asks again forever on EOF. Answer "quit" so it exits
    // instead, and cap the run so a stuck codesign/install_name_tool fails
    // the build rather than hanging CI.
    try {
      execSync(cmd, {
        input: 'quit\n',
        stdio: ['pipe', logger.verbose ? 'inherit' : 'pipe', logger.verbose ? 'inherit' : 'pipe'],
        encoding: 'utf8',
        timeout: 10 * 60 * 1000,
        killSignal: 'SIGKILL'
      });
      logger.succeedSpinner('dylibbundler completed');
    } catch (e) {
      logger.failSpinner(e.signal ? `dylibbundler killed (${e.signal}) after timeout` : 'dylibbundler failed');
      if (e.stdout) console.error(e.stdout);
      if (e.stderr) console.error(e.stderr);
      throw e;
    }

    // Verify
    this.verify();
  }

  verify() {
    try {
      const output = execSync(`otool -L "${this.nodeBin}"`, { encoding: 'utf8' });
      const lines = output.split('\n');
      let hasLoaderPath = false;

      for (const line of lines) {
        if (line.includes('@loader_path')) {
          hasLoaderPath = true;
        }
        if (line.includes('libhamlib')) {
          logger.log(`Hamlib dependency: ${line.trim()}`, 'success');
        }
      }

      if (hasLoaderPath) {
        logger.log('Dependencies use @loader_path (correct)', 'success');
      }
    } catch (e) {
      logger.log(`Verification failed: ${e.message}`, 'warning');
    }
  }
}

/**
 * Linux bundling
 */
class LinuxBundler {
  constructor(targetDir, nodeBin) {
    this.targetDir = targetDir;
    this.nodeBin = nodeBin;
  }

  checkTools() {
    try {
      execSync('which patchelf', { stdio: 'ignore' });
      return true;
    } catch {
      return false;
    }
  }

  findHamlibSo() {
    // Check HAMLIB_PREFIX - scan lib dir for any libhamlib.so*
    if (process.env.HAMLIB_PREFIX) {
      const libDir = path.join(process.env.HAMLIB_PREFIX, 'lib');
      const found = this.findHamlibInDir(libDir);
      if (found) return found;
    }

    // Try ldconfig
    try {
      const output = execSync("ldconfig -p | grep 'libhamlib\\.so' | head -1 | awk '{print $NF}'", {
        encoding: 'utf8',
        shell: '/bin/bash'
      }).trim();
      if (output && exists(output)) return output;
    } catch {
      // ldconfig failed
    }

    // Common paths
    const commonDirs = [
      '/usr/lib64',
      '/usr/lib',
      '/usr/local/lib',
      '/usr/lib/x86_64-linux-gnu',
      '/usr/lib/aarch64-linux-gnu'
    ];

    for (const dir of commonDirs) {
      const found = this.findHamlibInDir(dir);
      if (found) return found;
    }

    return null;
  }

  findHamlibInDir(dir) {
    try {
      const files = fs.readdirSync(dir);
      // Prefer versioned .so (e.g., libhamlib.so.5, libhamlib.so.4), then unversioned
      const versioned = files
        .filter(f => /^libhamlib\.so\.\d+$/.test(f))
        .sort()
        .reverse();
      if (versioned.length > 0) {
        return path.join(dir, versioned[0]);
      }
      if (files.includes('libhamlib.so')) {
        return path.join(dir, 'libhamlib.so');
      }
    } catch {
      // Directory doesn't exist or not readable
    }
    return null;
  }

  isSystemLib(libname) {
    const systemPatterns = [
      'linux-vdso',
      'ld-linux',
      'libc.so',
      'libm.so',
      'libpthread.so',
      'libdl.so',
      'librt.so',
      'libgcc_s.so',
      'libstdc++.so'
    ];

    return systemPatterns.some(pattern => libname.includes(pattern));
  }

  async bundle() {
    if (!this.checkTools()) {
      throw new Error('patchelf not found');
    }

    // Find libhamlib.so
    const hamlibLib = this.findHamlibSo();
    if (!hamlibLib) {
      throw new Error('libhamlib.so not found');
    }

    logger.log(`Found libhamlib: ${path.basename(hamlibLib)}`, 'success');

    // Ship only the file the loader asks for: the SONAME (libhamlib.so.<N>).
    // libhamlib.so and libhamlib.so.<N>.<x>.<y> are the same library again.
    const hamlibName = path.basename(hamlibLib);
    for (const stale of fs.readdirSync(this.targetDir).filter(f => /^libhamlib\.so/.test(f) && f !== hamlibName)) {
      fs.rmSync(path.join(this.targetDir, stale));
    }
    const hamlibDest = path.join(this.targetDir, hamlibName);
    fs.copyFileSync(fs.realpathSync(hamlibLib), hamlibDest);
    try {
      execSync(`strip --strip-unneeded "${hamlibDest}"`, { stdio: 'pipe' });
      logger.log(`Copied ${hamlibName} (stripped)`, 'success');
    } catch (e) {
      logger.log(`Copied ${hamlibName} (strip failed: ${e.message})`, 'warning');
    }

    // Get dependencies
    try {
      const output = execSync(`ldd "${hamlibLib}"`, { encoding: 'utf8' });
      const lines = output.split('\n');

      for (const line of lines) {
        const match = line.match(/^\s*(\S+)\s+=>\s+(\S+)/);
        if (!match) continue;

        const [, libname, libpath] = match;

        if (this.isSystemLib(libname)) continue;
        if (libpath === 'not' || !exists(libpath)) continue;

        try {
          const dest = path.join(this.targetDir, path.basename(libpath));
          fs.copyFileSync(libpath, dest);
          logger.log(`Copied ${path.basename(libpath)}`, 'success');
        } catch (e) {
          logger.log(`Failed to copy ${libname}: ${e.message}`, 'warning');
        }
      }
    } catch (e) {
      logger.log('No additional dependencies found', 'info');
    }

    // Set RUNPATH
    this.setRunpath();

    // Verify
    this.verify();
  }

  setRunpath() {
    const files = fs.readdirSync(this.targetDir).filter(f =>
      f.endsWith('.node') || f.endsWith('.so') || f.match(/\.so\.\d+$/)
    );

    for (const file of files) {
      const filePath = path.join(this.targetDir, file);
      try {
        execSync(`patchelf --set-rpath '$ORIGIN' "${filePath}"`, { stdio: 'pipe' });
        logger.debug(`Set RUNPATH for ${file}`);
      } catch (e) {
        logger.log(`Failed to set RUNPATH for ${file}`, 'warning');
      }
    }

    logger.log('Set RUNPATH=$ORIGIN for all binaries', 'success');
  }

  verify() {
    try {
      const output = execSync(`ldd "${this.nodeBin}"`, { encoding: 'utf8' });
      const missing = output.match(/not found/g);

      if (missing) {
        logger.log(`${missing.length} dependencies missing`, 'error');
      } else {
        logger.log('All dependencies resolved', 'success');
      }
    } catch (e) {
      logger.log(`Verification failed: ${e.message}`, 'warning');
    }
  }
}

/**
 * Main function
 */
async function main() {
  const startTime = Date.now();

  logger.start();
  logger.step('Preparing', 1, 3);

  try {
    const { dir, nodeBin } = getTargetDir();
    logger.log(`Target directory: ${dir}`, 'info');
    logger.log(`Binary: ${path.basename(nodeBin)}`, 'info');

    logger.step('Bundling dependencies', 2, 3);

    let bundler;
    switch (process.platform) {
      case 'win32':
        bundler = new WindowsBundler(dir, nodeBin);
        break;
      case 'darwin':
        bundler = new MacOSBundler(dir, nodeBin);
        break;
      case 'linux':
        bundler = new LinuxBundler(dir, nodeBin);
        break;
      default:
        throw new Error(`Unsupported platform: ${process.platform}`);
    }

    await bundler.bundle();

    // Name the Hamlib source next to the binaries it was built from
    const stamp = path.join(process.env.HAMLIB_PREFIX || path.join(__dirname, '..', 'hamlib-build'), 'hamlib-source.txt');
    if (exists(stamp)) {
      fs.copyFileSync(stamp, path.join(dir, 'hamlib-source.txt'));
      logger.log('Copied hamlib-source.txt', 'success');
    }

    logger.step('Complete', 3, 3);

    const duration = (Date.now() - startTime) / 1000;
    logger.success(duration);

  } catch (error) {
    const solutions = [];

    if (error.message.includes('not found')) {
      if (process.platform === 'darwin') {
        solutions.push('Install dylibbundler: brew install dylibbundler');
        solutions.push('Install Hamlib: brew install hamlib');
      } else if (process.platform === 'linux') {
        solutions.push('Install patchelf: sudo apt install patchelf');
        solutions.push('Install Hamlib: sudo apt install libhamlib-dev');
      } else if (process.platform === 'win32') {
        solutions.push('Set HAMLIB_ROOT environment variable');
        solutions.push('Install Hamlib to standard location');
      }
    }

    if (error.message.includes('Target directory not found')) {
      solutions.push('Run prebuildify first: npm run prebuild');
    }

    logger.error('Dependency bundling failed', error.message, solutions);
    process.exit(1);
  }
}

if (require.main === module) {
  main().catch(err => {
    console.error('Unexpected error:', err);
    process.exit(1);
  });
}

module.exports = { WindowsBundler, MacOSBundler, LinuxBundler };
