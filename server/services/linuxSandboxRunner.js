import crypto from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { config, truncateOutput } from '../config.js';
import { executeWithJudge0 } from './judge0Runner.js';

const execFileAsync = promisify(execFile);

const COLIRU_ENDPOINT = 'https://coliru.stacked-crooked.com/compile';
const WANDBOX_ENDPOINT = 'https://wandbox.org/api/compile.json';

let cachedCapabilities = null;

async function checkBinary(cmd, args = ['--version']) {
  try {
    await execFileAsync(cmd, args, { timeout: 2500 });
    return true;
  } catch {
    return false;
  }
}

export async function detectLinuxCapabilities() {
  if (cachedCapabilities) return cachedCapabilities;

  const isLocalLinux = process.platform === 'linux';
  const hasLocalGpp = isLocalLinux ? await checkBinary('g++') : false;
  const hasLocalBash = isLocalLinux ? await checkBinary('bash') : false;

  let hasDocker = false;
  if (config.dockerLinuxImage) {
    hasDocker = await checkBinary('docker', ['info']);
  }

  let hasWsl = false;
  if (process.platform === 'win32') {
    try {
      const { stdout } = await execFileAsync('wsl', ['-l', '-q'], { timeout: 2500 });
      hasWsl = Boolean(stdout && stdout.replace(/\0/g, '').trim().length > 0);
    } catch {
      hasWsl = false;
    }
  }

  cachedCapabilities = {
    localLinux: isLocalLinux && hasLocalGpp && hasLocalBash,
    docker: hasDocker,
    wsl: hasWsl,
    remoteSandbox: true,
    configuredMode: config.linuxRunnerMode,
  };

  return cachedCapabilities;
}

function buildIsolatedWrapper({ code, stdin, language, token, cpuLimit }) {
  const codeB64 = Buffer.from(code, 'utf8').toString('base64');
  const stdinB64 = Buffer.from(stdin ?? '', 'utf8').toString('base64');
  const isBash = language === 'bash';

  if (isBash) {
    return `set +e
WORKDIR=$(mktemp -d /tmp/oslab_XXXXXX)
trap 'rm -rf "$WORKDIR"' EXIT
printf '%s' '${codeB64}' | base64 -d > "$WORKDIR/script.sh"
printf '%s' '${stdinB64}' | base64 -d > "$WORKDIR/stdin.txt"
chmod +x "$WORKDIR/script.sh"
(cd "$WORKDIR" && ulimit -t ${cpuLimit} && timeout -k 1s ${cpuLimit}s bash "$WORKDIR/script.sh" < "$WORKDIR/stdin.txt" > "$WORKDIR/out.txt" 2> "$WORKDIR/err.txt")
RUN_RC=$?
echo "__OSLAB_${token}_OUT__"
cat "$WORKDIR/out.txt"
echo ""
echo "__OSLAB_${token}_ERR__"
cat "$WORKDIR/err.txt"
echo ""
echo "__OSLAB_${token}_RC__=$RUN_RC"`;
  }

  return `set +e
WORKDIR=$(mktemp -d /tmp/oslab_XXXXXX)
trap 'rm -rf "$WORKDIR"' EXIT
printf '%s' '${codeB64}' | base64 -d > "$WORKDIR/main.cpp"
printf '%s' '${stdinB64}' | base64 -d > "$WORKDIR/stdin.txt"
g++ -std=c++17 -O2 "$WORKDIR/main.cpp" -o "$WORKDIR/prog" > "$WORKDIR/cout.txt" 2> "$WORKDIR/cerr.txt"
COMP_RC=$?
echo "__OSLAB_${token}_COUT__"
cat "$WORKDIR/cout.txt"
echo ""
echo "__OSLAB_${token}_CERR__"
cat "$WORKDIR/cerr.txt"
echo ""
echo "__OSLAB_${token}_COMP_RC__=$COMP_RC"
if [ "$COMP_RC" -eq 0 ]; then
  (cd "$WORKDIR" && ulimit -t ${cpuLimit} && timeout -k 1s ${cpuLimit}s "$WORKDIR/prog" < "$WORKDIR/stdin.txt" > "$WORKDIR/out.txt" 2> "$WORKDIR/err.txt")
  RUN_RC=$?
else
  : > "$WORKDIR/out.txt"
  : > "$WORKDIR/err.txt"
  RUN_RC=$COMP_RC
fi
echo "__OSLAB_${token}_OUT__"
cat "$WORKDIR/out.txt"
echo ""
echo "__OSLAB_${token}_ERR__"
cat "$WORKDIR/err.txt"
echo ""
echo "__OSLAB_${token}_RC__=$RUN_RC"`;
}

function parseWrappedOutput({ text, token, language, executionType, provider, engine, durationMs }) {
  const isBash = language === 'bash';
  const rcMatch = text.match(new RegExp(`__OSLAB_${token}_RC__=(\\d+)`));
  const compMatch = text.match(new RegExp(`__OSLAB_${token}_COMP_RC__=(\\d+)`));

  if (!rcMatch) {
    return {
      success: false,
      isRealExecution: false,
      isOfflineOrNetworkError: true,
      errorType: 'network',
      stdout: '',
      compileOutput: '',
      runtimeError: '',
      stderr: text.trim() || 'Execution sandbox returned an unexpected response.',
      exitCode: -1,
      signal: null,
      hasCompileError: false,
      hasRuntimeError: false,
      durationMs,
      executionType,
      provider,
      engine,
    };
  }

  const extractSection = (startMarker, endMarker) => {
    const startIdx = text.indexOf(startMarker);
    if (startIdx === -1) return '';
    const contentStart = startIdx + startMarker.length + (text[startIdx + startMarker.length] === '\n' ? 1 : 0);
    const endIdx = endMarker ? text.indexOf(endMarker, contentStart) : text.length;
    const raw = endIdx === -1 ? text.slice(contentStart) : text.slice(contentStart, endIdx);
    return raw.replace(/\n$/, '');
  };

  const compRc = isBash ? 0 : compMatch ? Number.parseInt(compMatch[1], 10) : 0;
  const runRc = Number.parseInt(rcMatch[1], 10);
  const compileErr = isBash
    ? ''
    : truncateOutput(extractSection(`__OSLAB_${token}_CERR__`, `__OSLAB_${token}_COMP_RC__=`));
  const stdout = truncateOutput(extractSection(`__OSLAB_${token}_OUT__`, `__OSLAB_${token}_ERR__`));
  const runtimeErrRaw = truncateOutput(extractSection(`__OSLAB_${token}_ERR__`, `__OSLAB_${token}_RC__=`));

  const hasCompileError = !isBash && compRc !== 0;
  const isTimeout = !hasCompileError && (runRc === 124 || runRc === 137);
  const hasRuntimeError = !hasCompileError && (runRc !== 0 || isTimeout);

  const runtimeError = hasRuntimeError
    ? [
        runtimeErrRaw,
        isTimeout
          ? `Execution timed out (exceeded ${config.limits.cpuTimeLimitSec}s CPU/wall-clock limit). Check for infinite loops.`
          : !runtimeErrRaw
            ? `Process exited with non-zero status code ${runRc}.`
            : '',
      ]
        .filter(Boolean)
        .join('\n')
    : runtimeErrRaw;

  const stderr = hasCompileError ? compileErr : runtimeError;

  return {
    success: !hasCompileError && runRc === 0,
    isRealExecution: true,
    isConfigError: false,
    isOfflineOrNetworkError: false,
    errorType: hasCompileError
      ? 'compile'
      : isTimeout
        ? 'timeout'
        : hasRuntimeError
          ? 'runtime'
          : null,
    stdout,
    compileOutput: hasCompileError ? compileErr : '',
    runtimeError: hasCompileError ? '' : runtimeError,
    stderr,
    exitCode: runRc,
    signal: isTimeout ? 'SIGKILL' : null,
    hasCompileError,
    hasRuntimeError,
    durationMs,
    executionType,
    provider,
    engine,
  };
}

async function runWithColiru({ code, language, stdin = '', executionType }) {
  const startTime = Date.now();
  const token = crypto.randomBytes(12).toString('hex');
  const wrapper = buildIsolatedWrapper({
    code,
    stdin,
    language,
    token,
    cpuLimit: config.limits.cpuTimeLimitSec,
  });

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), config.limits.executionTimeoutMs);

  try {
    // Fixed backend command only - never accept commands from the client
    const response = await fetch(COLIRU_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cmd: 'bash main.cpp', src: wrapper }),
      signal: controller.signal,
    });
    clearTimeout(timeoutId);

    const text = await response.text();
    const durationMs = Date.now() - startTime;

    if (!response.ok) {
      return {
        success: false,
        isRealExecution: false,
        isOfflineOrNetworkError: true,
        errorType: 'network',
        stdout: '',
        compileOutput: '',
        runtimeError: '',
        stderr: `Linux sandbox (Coliru) responded with HTTP ${response.status}.`,
        exitCode: -1,
        signal: null,
        hasCompileError: false,
        hasRuntimeError: false,
        durationMs,
        executionType,
        provider: 'coliru',
        engine: 'Coliru Linux Sandbox (Unavailable)',
      };
    }

    return parseWrappedOutput({
      text,
      token,
      language,
      executionType,
      provider: 'coliru',
      engine: `Linux Container Sandbox (${language === 'bash' ? 'Bash' : 'g++ C++17'})`,
      durationMs,
    });
  } catch (error) {
    clearTimeout(timeoutId);
    const isTimeout = error.name === 'AbortError';
    return {
      success: false,
      isRealExecution: false,
      isOfflineOrNetworkError: true,
      errorType: isTimeout ? 'timeout' : 'network',
      stdout: '',
      compileOutput: '',
      runtimeError: '',
      stderr: isTimeout
        ? `Linux sandbox execution timed out after ${Math.round(config.limits.executionTimeoutMs / 1000)} seconds.`
        : `Unable to reach Coliru Linux sandbox: ${error.message}`,
      exitCode: isTimeout ? 124 : -1,
      signal: null,
      hasCompileError: false,
      hasRuntimeError: false,
      durationMs: Date.now() - startTime,
      executionType,
      provider: 'coliru',
      engine: 'Coliru Linux Sandbox (Unreachable)',
    };
  }
}

async function runWithWandbox({ code, language, stdin = '', executionType }) {
  const startTime = Date.now();
  const isBash = language === 'bash';
  const compiler = isBash ? 'bash' : 'gcc-13.2.0';
  const options = isBash ? '' : 'gnu++17';

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), Math.max(config.limits.executionTimeoutMs, 25000));

  try {
    const response = await fetch(WANDBOX_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        compiler,
        code,
        options,
        stdin: stdin || '',
      }),
      signal: controller.signal,
    });
    clearTimeout(timeoutId);

    if (!response.ok) {
      return {
        success: false,
        isRealExecution: false,
        isOfflineOrNetworkError: true,
        errorType: 'network',
        stdout: '',
        compileOutput: '',
        runtimeError: '',
        stderr: `Linux sandbox (Wandbox) responded with HTTP ${response.status}.`,
        exitCode: -1,
        signal: null,
        hasCompileError: false,
        hasRuntimeError: false,
        durationMs: Date.now() - startTime,
        executionType,
        provider: 'wandbox',
        engine: 'Wandbox Linux Sandbox (Unavailable)',
      };
    }

    const data = await response.json();
    const exitCode = Number.parseInt(data.status ?? '0', 10);
    const compileErr = truncateOutput(data.compiler_error || '');
    const stdout = truncateOutput(data.program_output || '');
    const programErr = truncateOutput(data.program_error || '');
    const signal = data.signal || null;

    const hasCompileError = !isBash && Boolean(compileErr) && !stdout && exitCode !== 0;
    const hasCompileErrorStrict = !isBash && exitCode !== 0 && Boolean(compileErr) && !data.program_message;
    const isCompileFail = hasCompileError || hasCompileErrorStrict;
    const isTimeout = signal === 'Killed' || signal === 'SIGKILL' || exitCode === 124;
    const hasRuntimeError = !isCompileFail && (exitCode !== 0 || isTimeout);

    const runtimeError = hasRuntimeError
      ? [programErr, signal ? `Terminated by signal: ${signal}` : ''].filter(Boolean).join('\n')
      : programErr;

    return {
      success: !isCompileFail && exitCode === 0,
      isRealExecution: true,
      isConfigError: false,
      isOfflineOrNetworkError: false,
      errorType: isCompileFail
        ? 'compile'
        : isTimeout
          ? 'timeout'
          : hasRuntimeError
            ? 'runtime'
            : null,
      stdout,
      compileOutput: isCompileFail ? compileErr : '',
      runtimeError: isCompileFail ? '' : runtimeError,
      stderr: isCompileFail ? compileErr : runtimeError,
      exitCode: Number.isFinite(exitCode) ? exitCode : 1,
      signal,
      hasCompileError: isCompileFail,
      hasRuntimeError,
      durationMs: Date.now() - startTime,
      executionType,
      provider: 'wandbox',
      engine: `Wandbox Linux (${isBash ? 'Bash 5.2' : 'GCC 13.2 C++17'})`,
    };
  } catch (error) {
    clearTimeout(timeoutId);
    const isTimeout = error.name === 'AbortError';
    return {
      success: false,
      isRealExecution: false,
      isOfflineOrNetworkError: true,
      errorType: isTimeout ? 'timeout' : 'network',
      stdout: '',
      compileOutput: '',
      runtimeError: '',
      stderr: isTimeout
        ? 'Wandbox Linux sandbox request timed out.'
        : `Unable to reach Wandbox Linux sandbox: ${error.message}`,
      exitCode: isTimeout ? 124 : -1,
      signal: null,
      hasCompileError: false,
      hasRuntimeError: false,
      durationMs: Date.now() - startTime,
      executionType,
      provider: 'wandbox',
      engine: 'Wandbox Linux Sandbox (Unreachable)',
    };
  }
}

function runCommandWithInput(cmd, args, input = '', timeoutMs = config.limits.executionTimeoutMs) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let finished = false;

    const timer = setTimeout(() => {
      if (!finished) {
        finished = true;
        child.kill('SIGKILL');
        reject(Object.assign(new Error('Execution timed out'), { name: 'AbortError' }));
      }
    }, timeoutMs);

    child.stdout.on('data', (chunk) => {
      if (stdout.length < config.limits.maxOutputLength) stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk) => {
      if (stderr.length < config.limits.maxOutputLength) stderr += chunk.toString('utf8');
    });
    child.on('error', (err) => {
      if (!finished) {
        finished = true;
        clearTimeout(timer);
        reject(err);
      }
    });
    child.on('close', (code) => {
      if (!finished) {
        finished = true;
        clearTimeout(timer);
        resolve({ stdout, stderr, code: code ?? -1 });
      }
    });

    if (input) child.stdin.write(input);
    child.stdin.end();
  });
}

async function runWithLocalLinux({ code, language, stdin = '', executionType }) {
  const startTime = Date.now();
  const token = crypto.randomBytes(12).toString('hex');
  const wrapper = buildIsolatedWrapper({
    code,
    stdin,
    language,
    token,
    cpuLimit: config.limits.cpuTimeLimitSec,
  });

  const { stdout } = await runCommandWithInput('bash', ['-s'], wrapper);
  return parseWrappedOutput({
    text: stdout,
    token,
    language,
    executionType,
    provider: 'local-linux',
    engine: `Local Linux (${language === 'bash' ? 'Bash' : 'g++ C++17'})`,
    durationMs: Date.now() - startTime,
  });
}

async function runWithWsl({ code, language, stdin = '', executionType }) {
  const startTime = Date.now();
  const token = crypto.randomBytes(12).toString('hex');
  const wrapper = buildIsolatedWrapper({
    code,
    stdin,
    language,
    token,
    cpuLimit: config.limits.cpuTimeLimitSec,
  });

  const { stdout } = await runCommandWithInput('wsl', ['bash', '-s'], wrapper);
  return parseWrappedOutput({
    text: stdout,
    token,
    language,
    executionType,
    provider: 'wsl',
    engine: `WSL Linux (${language === 'bash' ? 'Bash' : 'g++ C++17'})`,
    durationMs: Date.now() - startTime,
  });
}

async function runWithDocker({ code, language, stdin = '', executionType }) {
  const startTime = Date.now();
  const token = crypto.randomBytes(12).toString('hex');
  const wrapper = buildIsolatedWrapper({
    code,
    stdin,
    language,
    token,
    cpuLimit: config.limits.cpuTimeLimitSec,
  });

  const args = [
    'run',
    '--rm',
    '-i',
    '--network=none',
    '--cpus=0.5',
    `--memory=${Math.max(64, Math.floor(config.limits.memoryLimitKb / 1024))}m`,
    `--pids-limit=${config.limits.maxProcesses}`,
    '--security-opt=no-new-privileges',
    config.dockerLinuxImage,
    'bash',
    '-s',
  ];
  const { stdout } = await runCommandWithInput('docker', args, wrapper);
  return parseWrappedOutput({
    text: stdout,
    token,
    language,
    executionType,
    provider: 'docker',
    engine: `Docker Linux (${config.dockerLinuxImage})`,
    durationMs: Date.now() - startTime,
  });
}

export async function executeInRemoteLinuxSandbox({ code, language, stdin = '', executionType }) {
  const coliruResult = await runWithColiru({ code, language, stdin, executionType });
  if (coliruResult.isRealExecution) {
    return coliruResult;
  }

  const wandboxResult = await runWithWandbox({ code, language, stdin, executionType });
  if (wandboxResult.isRealExecution) {
    return wandboxResult;
  }

  return {
    ...coliruResult,
    stderr:
      `Unable to execute in an isolated Linux sandbox.\n` +
      `• Coliru: ${coliruResult.stderr}\n` +
      `• Wandbox: ${wandboxResult.stderr}\n\n` +
      'Please check your internet connection or configure a local Linux environment (WSL / Docker / Judge0).',
    engine: 'Linux Sandbox (Unreachable)',
  };
}

export async function executeInLinuxEnvironment({ code, language, stdin = '', executionType }) {
  const mode = config.linuxRunnerMode;
  const caps = await detectLinuxCapabilities();

  if (mode === 'judge0') {
    const j0 = await executeWithJudge0({ code, language, stdin, executionType });
    if (j0.shouldFallback) {
      const fallback = await executeInRemoteLinuxSandbox({ code, language, stdin, executionType });
      if (fallback.isRealExecution) {
        return {
          ...fallback,
          fallbackFrom: j0.engine,
        };
      }
    }
    return j0;
  }

  if (mode === 'local-linux') {
    if (!caps.localLinux) {
      return {
        success: false,
        isRealExecution: false,
        isConfigError: true,
        errorType: 'config',
        stdout: '',
        compileOutput: '',
        runtimeError: '',
        stderr: 'LINUX_RUNNER_MODE is set to local-linux, but this server is not running on Linux with g++ and bash installed.',
        exitCode: -1,
        durationMs: 0,
        executionType,
        provider: 'local-linux',
        engine: 'Local Linux (Not Available)',
      };
    }
    return runWithLocalLinux({ code, language, stdin, executionType });
  }

  if (mode === 'docker') {
    if (!caps.docker) {
      return {
        success: false,
        isRealExecution: false,
        isConfigError: true,
        errorType: 'config',
        stdout: '',
        compileOutput: '',
        runtimeError: '',
        stderr: 'LINUX_RUNNER_MODE is set to docker, but Docker or DOCKER_LINUX_IMAGE is not available on this host.',
        exitCode: -1,
        durationMs: 0,
        executionType,
        provider: 'docker',
        engine: 'Docker Linux (Not Available)',
      };
    }
    return runWithDocker({ code, language, stdin, executionType });
  }

  if (mode === 'wsl') {
    if (!caps.wsl) {
      return {
        success: false,
        isRealExecution: false,
        isConfigError: true,
        errorType: 'config',
        stdout: '',
        compileOutput: '',
        runtimeError: '',
        stderr: 'LINUX_RUNNER_MODE is set to wsl, but WSL with an installed Linux distribution was not detected on this Windows host.',
        exitCode: -1,
        durationMs: 0,
        executionType,
        provider: 'wsl',
        engine: 'WSL Linux (Not Available)',
      };
    }
    return runWithWsl({ code, language, stdin, executionType });
  }

  if (mode === 'auto') {
    if (caps.localLinux) {
      try {
        return await runWithLocalLinux({ code, language, stdin, executionType });
      } catch {
        // Fall through to remote isolated Linux sandbox
      }
    }
    if (caps.docker) {
      try {
        return await runWithDocker({ code, language, stdin, executionType });
      } catch {
        // Fall through
      }
    }
    if (caps.wsl) {
      try {
        return await runWithWsl({ code, language, stdin, executionType });
      } catch {
        // Fall through
      }
    }
  }

  return executeInRemoteLinuxSandbox({ code, language, stdin, executionType });
}
