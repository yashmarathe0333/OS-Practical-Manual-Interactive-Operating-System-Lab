import { config, isRapidApiHost, truncateOutput } from '../config.js';

function encodeBase64(text) {
  return Buffer.from(text ?? '', 'utf8').toString('base64');
}

function decodeBase64(text) {
  if (!text) return '';
  try {
    return Buffer.from(text, 'base64').toString('utf8');
  } catch {
    return text;
  }
}

export function getJudge0Status() {
  const rapidApi = isRapidApiHost();
  const hasApiKey = Boolean(config.judge0.apiKey);
  const configured = !rapidApi || hasApiKey;

  return {
    configured,
    apiUrl: config.judge0.apiUrl,
    mode: rapidApi ? 'rapidapi' : hasApiKey ? 'self-hosted-auth' : 'public-ce',
    requiresApiKey: rapidApi,
    hasApiKey,
    cppLanguageId: config.judge0.cppLanguageId,
    bashLanguageId: config.judge0.bashLanguageId,
  };
}

export async function executeWithJudge0({ code, language, stdin = '', executionType = 'cpp-standard' }) {
  const startTime = Date.now();
  const rapidApi = isRapidApiHost();

  // Check missing RapidAPI credentials before making network call
  if (rapidApi && !config.judge0.apiKey) {
    return {
      success: false,
      isRealExecution: false,
      isConfigError: true,
      errorType: 'config',
      stdout: '',
      compileOutput: '',
      runtimeError: '',
      stderr:
        'Judge0 API Authentication Missing: JUDGE0_API_URL is configured for RapidAPI, but JUDGE0_API_KEY is not set in the backend .env file.\n\n' +
        'To fix this:\n' +
        '1. Add JUDGE0_API_KEY=<your_rapidapi_key> and JUDGE0_API_HOST=judge0-ce.p.rapidapi.com to .env\n' +
        '2. Or set JUDGE0_API_URL=https://ce.judge0.com (public CE endpoint, no key required)\n' +
        '3. Restart the backend server.',
      exitCode: -1,
      signal: null,
      hasCompileError: false,
      hasRuntimeError: false,
      durationMs: Date.now() - startTime,
      executionType,
      provider: 'judge0',
      engine: 'Judge0 API (Missing API Key)',
      shouldFallback: false,
    };
  }

  const languageId =
    language === 'bash' ? config.judge0.bashLanguageId : config.judge0.cppLanguageId;

  const headers = {
    'Content-Type': 'application/json',
  };

  if (rapidApi) {
    headers['X-RapidAPI-Key'] = config.judge0.apiKey;
    headers['X-RapidAPI-Host'] =
      config.judge0.apiHost || new URL(config.judge0.apiUrl).host;
  } else if (config.judge0.apiKey) {
    headers['X-Auth-Token'] = config.judge0.apiKey;
  }

  const payload = {
    language_id: languageId,
    source_code: encodeBase64(code),
    stdin: encodeBase64(stdin),
    cpu_time_limit: config.limits.cpuTimeLimitSec,
    wall_time_limit: config.limits.wallTimeLimitSec,
    memory_limit: config.limits.memoryLimitKb,
    max_processes_and_or_threads: config.limits.maxProcesses,
    redirect_stderr_to_stdout: false,
  };

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), config.limits.executionTimeoutMs);

  try {
    const endpoint = `${config.judge0.apiUrl}/submissions?base64_encoded=true&wait=true`;
    const response = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: controller.signal,
    });

    clearTimeout(timeoutId);

    const contentType = response.headers.get('content-type') || '';
    const rawBody = await response.text();

    if (response.status === 401 || response.status === 403) {
      return {
        success: false,
        isRealExecution: false,
        isConfigError: true,
        errorType: 'auth',
        stdout: '',
        compileOutput: '',
        runtimeError: '',
        stderr:
          `Judge0 API Authentication Failed (HTTP ${response.status}).\n\n` +
          'Please verify JUDGE0_API_KEY and JUDGE0_API_HOST in the backend .env file, then restart the backend server.',
        exitCode: -1,
        signal: null,
        hasCompileError: false,
        hasRuntimeError: false,
        durationMs: Date.now() - startTime,
        executionType,
        provider: 'judge0',
        engine: `Judge0 API (HTTP ${response.status})`,
        shouldFallback: false,
      };
    }

    if (!response.ok) {
      const upstreamHint = response.status === 502 || response.status === 503 || response.status === 504
        ? `Judge0 upstream service is temporarily unavailable (HTTP ${response.status}).`
        : `Judge0 API returned HTTP ${response.status}.`;
      return {
        success: false,
        isRealExecution: false,
        isOfflineOrNetworkError: true,
        errorType: 'network',
        stdout: '',
        compileOutput: '',
        runtimeError: '',
        stderr: `${upstreamHint} Check JUDGE0_API_URL in .env or try again shortly.`,
        exitCode: -1,
        signal: null,
        hasCompileError: false,
        hasRuntimeError: false,
        durationMs: Date.now() - startTime,
        executionType,
        provider: 'judge0',
        engine: `Judge0 API (HTTP ${response.status})`,
        shouldFallback: !rapidApi && config.enableSandboxFallback,
      };
    }

    if (!contentType.includes('application/json')) {
      return {
        success: false,
        isRealExecution: false,
        isOfflineOrNetworkError: true,
        errorType: 'network',
        stdout: '',
        compileOutput: '',
        runtimeError: '',
        stderr: 'Judge0 API returned a non-JSON response. The service may be experiencing an outage.',
        exitCode: -1,
        signal: null,
        hasCompileError: false,
        hasRuntimeError: false,
        durationMs: Date.now() - startTime,
        executionType,
        provider: 'judge0',
        engine: 'Judge0 API (Invalid Response)',
        shouldFallback: !rapidApi && config.enableSandboxFallback,
      };
    }

    const data = JSON.parse(rawBody);
    const statusId = data.status?.id ?? 0;
    const statusDesc = data.status?.description || 'Unknown';
    const stdout = truncateOutput(decodeBase64(data.stdout));
    const stderrRaw = truncateOutput(decodeBase64(data.stderr));
    const compileOutput = truncateOutput(decodeBase64(data.compile_output));
    const message = truncateOutput(decodeBase64(data.message));

    const hasCompileError = statusId === 6;
    const isTimeout = statusId === 5;
    const hasRuntimeError =
      isTimeout || (statusId >= 7 && statusId <= 14) || (!hasCompileError && Boolean(stderrRaw) && statusId !== 3);

    const exitCode =
      typeof data.exit_code === 'number'
        ? data.exit_code
        : isTimeout
          ? 124
          : statusId === 3
            ? 0
            : 1;

    const runtimeError = hasRuntimeError
      ? [stderrRaw, isTimeout ? 'Execution exceeded the CPU/wall-clock time limit.' : '', message]
          .filter(Boolean)
          .join('\n')
      : '';

    const combinedStderr = hasCompileError ? compileOutput : runtimeError || stderrRaw;

    return {
      success: statusId === 3 && !hasCompileError && !hasRuntimeError,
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
      compileOutput: hasCompileError ? compileOutput : '',
      runtimeError,
      stderr: combinedStderr,
      exitCode,
      signal: data.exit_signal ?? null,
      hasCompileError,
      hasRuntimeError,
      statusDescription: statusDesc,
      memoryKb: data.memory ?? null,
      cpuTimeSec: data.time ?? null,
      durationMs: Date.now() - startTime,
      executionType,
      provider: 'judge0',
      engine: `Judge0 Linux (${language === 'bash' ? 'Bash' : `C++ Lang ${languageId}`})`,
      shouldFallback: statusId === 13 && !rapidApi && config.enableSandboxFallback,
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
        ? `Judge0 execution request timed out after ${Math.round(config.limits.executionTimeoutMs / 1000)} seconds.`
        : `Unable to reach Judge0 API (${config.judge0.apiUrl}): ${error.message}`,
      exitCode: isTimeout ? 124 : -1,
      signal: null,
      hasCompileError: false,
      hasRuntimeError: false,
      durationMs: Date.now() - startTime,
      executionType,
      provider: 'judge0',
      engine: 'Judge0 API (Unreachable)',
      shouldFallback: !rapidApi && config.enableSandboxFallback,
    };
  }
}
