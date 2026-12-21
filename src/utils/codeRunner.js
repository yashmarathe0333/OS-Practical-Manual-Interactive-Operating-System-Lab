/**
 * OS Practical Manual - Frontend Code Execution Client
 *
 * Calls the secure Node.js/Express backend (/api/execute) which routes:
 * - Standard C++ & simulations  -> Judge0 C++ Compiler (with isolated Linux fallback)
 * - Linux syscalls (fork/exec/wait/pipe/getpid/getppid/exit) -> Isolated Linux kernel environment
 * - Bash shell scripts          -> Isolated Linux shell execution environment
 *
 * SECURITY: No secret API keys are stored or sent from the browser.
 * Never fakes or substitutes sample output for failed executions.
 */

const API_BASE_URL = (import.meta.env.VITE_API_BASE_URL || '').replace(/\/+$/, '');
const EXECUTE_ENDPOINT = `${API_BASE_URL}/api/execute`;

const PRACTICAL_EXECUTION_TYPES = {
  1: 'linux-syscall',
  2: 'linux-syscall',
  3: 'linux-syscall',
  4: 'linux-syscall',
  5: 'linux-syscall',
  6: 'cpp-standard',
  7: 'cpp-standard',
  8: 'cpp-standard',
  9: 'cpp-simulation',
  10: 'cpp-simulation',
  11: 'cpp-simulation',
  12: 'cpp-simulation',
  13: 'cpp-simulation',
  14: 'linux-syscall',
  15: 'cpp-simulation',
  16: 'cpp-simulation',
  17: 'cpp-simulation',
  18: 'cpp-simulation',
  19: 'cpp-standard',
  20: 'bash-script',
  21: 'bash-script',
  22: 'bash-script',
  23: 'bash-script',
  24: 'cpp-simulation',
};

const LINUX_SYSCALL_REGEX =
  /(#\s*include\s*<\s*(unistd|sys\/wait|sys\/types|sys\/ipc|sys\/shm|sys\/msg|pthread|fcntl)\.h\s*>|\b(fork|execl[pe]?|execv[pe]?|getpid|getppid|waitpid|wait|pipe|mkfifo|sleep)\s*\()/;

function stripCommentsAndStrings(code = '') {
  return code
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/\/\/.*$/gm, ' ')
    .replace(/"(?:\\.|[^"\\])*"/g, '""');
}

export function getExecutionEnvironment(practical, code = '') {
  const lang = (practical?.language || 'cpp').toLowerCase();

  if (lang === 'bash' || lang === 'sh') {
    return {
      executionType: 'bash-script',
      label: 'Linux Shell (Bash)',
      loadingMessage: 'Running Bash script in isolated Linux shell...',
    };
  }

  if (LINUX_SYSCALL_REGEX.test(stripCommentsAndStrings(code))) {
    return {
      executionType: 'linux-syscall',
      label: 'Linux System Environment (POSIX)',
      loadingMessage: 'Compiling & executing Linux system calls in isolated Linux sandbox...',
    };
  }

  const mapped = PRACTICAL_EXECUTION_TYPES[practical?.id];
  if (mapped === 'linux-syscall') {
    return {
      executionType: 'linux-syscall',
      label: 'Linux System Environment (POSIX)',
      loadingMessage: 'Compiling & executing Linux system calls in isolated Linux sandbox...',
    };
  }

  if (mapped === 'cpp-simulation') {
    return {
      executionType: 'cpp-simulation',
      label: 'Judge0 C++ Compiler (Simulation)',
      loadingMessage: 'Compiling & running C++ simulation...',
    };
  }

  return {
    executionType: 'cpp-standard',
    label: 'Judge0 C++ Compiler',
    loadingMessage: 'Compiling & running C++ program...',
  };
}

export async function executeCode({
  code,
  language = 'cpp',
  stdin = '',
  practicalId = null,
  executionType = null,
}) {
  const startTime = performance.now();

  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 30000);

    const response = await fetch(EXECUTE_ENDPOINT, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        code,
        language,
        stdin: stdin || '',
        practicalId,
        executionType,
      }),
      signal: controller.signal,
    });

    clearTimeout(timeoutId);

    const contentType = response.headers.get('content-type') || '';
    if (!contentType.includes('application/json')) {
      throw new Error(
        `Execution backend returned HTTP ${response.status} (unexpected non-JSON response). Make sure the backend server is running with "npm run server".`
      );
    }

    const data = await response.json();
    const clientDurationMs = Math.round(performance.now() - startTime);

    return {
      success: Boolean(data.success),
      isRealExecution: Boolean(data.isRealExecution),
      isConfigError: Boolean(data.isConfigError),
      isOfflineOrNetworkError: Boolean(data.isOfflineOrNetworkError),
      errorType: data.errorType || null,
      stdout: data.stdout || '',
      compileOutput: data.compileOutput || '',
      runtimeError: data.runtimeError || '',
      stderr: data.stderr || '',
      exitCode: typeof data.exitCode === 'number' ? data.exitCode : -1,
      signal: data.signal || null,
      hasCompileError: Boolean(data.hasCompileError),
      hasRuntimeError: Boolean(data.hasRuntimeError),
      durationMs: typeof data.durationMs === 'number' ? data.durationMs : clientDurationMs,
      executionType: data.executionType || executionType || 'cpp-standard',
      environmentLabel: data.environmentLabel || '',
      provider: data.provider || 'unknown',
      engine: data.engine || 'Execution Backend',
      notice: data.notice || null,
      statusDescription: data.statusDescription || null,
    };
  } catch (error) {
    const durationMs = Math.round(performance.now() - startTime);
    const isTimeout = error.name === 'AbortError';

    return {
      success: false,
      isRealExecution: false,
      isConfigError: false,
      isOfflineOrNetworkError: true,
      errorType: isTimeout ? 'timeout' : 'network',
      stdout: '',
      compileOutput: '',
      runtimeError: '',
      stderr: isTimeout
        ? 'Execution request timed out after 30 seconds. The program may contain an infinite loop or the compiler server is overloaded.'
        : `Unable to connect to the execution backend server (${error.message}).\n\n` +
          'Start the backend server in a separate terminal with:\n  npm run server\n\n' +
          'Then click "Run Practical" again.',
      exitCode: isTimeout ? 124 : -1,
      signal: null,
      hasCompileError: false,
      hasRuntimeError: false,
      durationMs,
      executionType: executionType || (language === 'bash' ? 'bash-script' : 'cpp-standard'),
      provider: 'none',
      engine: 'Execution Backend (Unreachable)',
    };
  }
}
