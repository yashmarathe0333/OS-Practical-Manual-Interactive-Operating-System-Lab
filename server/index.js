import express from 'express';
import cors from 'cors';
import { rateLimit } from 'express-rate-limit';
import { config } from './config.js';
import { classifyExecution, PRACTICAL_EXECUTION_MAP } from './classifier.js';
import { executeWithJudge0, getJudge0Status } from './services/judge0Runner.js';
import {
  detectLinuxCapabilities,
  executeInLinuxEnvironment,
  executeInRemoteLinuxSandbox,
} from './services/linuxSandboxRunner.js';

const app = express();

// Trust first reverse proxy hop (required on Render for accurate rate-limit IPs)
app.set('trust proxy', 1);

// Security headers
app.disable('x-powered-by');
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  next();
});

// CORS restriction (exact allowlist from CORS_ORIGINS / FRONTEND_URL, plus optional Vercel previews)
const VERCEL_PREVIEW_REGEX = /^https:\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)*\.vercel\.app$/i;

function isOriginAllowed(origin) {
  if (!origin) return true;
  const normalized = origin.trim().replace(/\/+$/, '');
  if (config.corsOrigins.includes(normalized)) return true;
  if (config.allowVercelPreviews && VERCEL_PREVIEW_REGEX.test(normalized)) return true;
  return false;
}

app.use(
  cors({
    origin(origin, callback) {
      if (isOriginAllowed(origin)) {
        return callback(null, true);
      }
      return callback(new Error(`Origin ${origin} is not allowed by CORS policy.`));
    },
    methods: ['GET', 'POST', 'OPTIONS'],
    allowedHeaders: ['Content-Type'],
    optionsSuccessStatus: 204,
  })
);

app.use(express.json({ limit: '256kb' }));

// Rate limiter for code execution endpoint
const executeLimiter = rateLimit({
  windowMs: config.limits.rateLimitWindowMs,
  max: config.limits.rateLimitMaxRequests,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    isRealExecution: false,
    errorType: 'rate-limit',
    stderr: 'Too many execution requests. Please wait a moment before running again.',
    exitCode: 429,
  },
});

const ALLOWED_LANGUAGES = new Set(['cpp', 'c++', 'bash', 'sh']);
const ALLOWED_EXECUTION_TYPES = new Set([
  'cpp-standard',
  'cpp-simulation',
  'linux-syscall',
  'bash-script',
]);

app.get('/api/health', async (_req, res) => {
  const linuxCaps = await detectLinuxCapabilities();
  const judge0 = getJudge0Status();

  res.json({
    status: 'ok',
    service: 'OS Practical Manual Execution Backend',
    environments: {
      judge0,
      linux: linuxCaps,
      fallbackEnabled: config.enableSandboxFallback,
    },
    limits: {
      cpuTimeLimitSec: config.limits.cpuTimeLimitSec,
      wallTimeLimitSec: config.limits.wallTimeLimitSec,
      memoryLimitKb: config.limits.memoryLimitKb,
      maxProcesses: config.limits.maxProcesses,
      maxCodeLength: config.limits.maxCodeLength,
      maxStdinLength: config.limits.maxStdinLength,
    },
    practicalsMapped: Object.keys(PRACTICAL_EXECUTION_MAP).length,
  });
});

app.post('/api/execute', executeLimiter, async (req, res) => {
  const startTime = Date.now();
  const { code, language = 'cpp', stdin = '', practicalId = null, executionType = null } = req.body || {};

  // Request validation
  if (typeof code !== 'string' || code.trim().length === 0) {
    return res.status(400).json({
      success: false,
      isRealExecution: false,
      errorType: 'validation',
      stdout: '',
      compileOutput: '',
      runtimeError: '',
      stderr: 'Source code is required and cannot be empty.',
      exitCode: -1,
      durationMs: Date.now() - startTime,
      engine: 'Request Validator',
    });
  }

  if (code.length > config.limits.maxCodeLength) {
    return res.status(413).json({
      success: false,
      isRealExecution: false,
      errorType: 'validation',
      stdout: '',
      compileOutput: '',
      runtimeError: '',
      stderr: `Source code exceeds maximum allowed length (${config.limits.maxCodeLength} characters).`,
      exitCode: -1,
      durationMs: Date.now() - startTime,
      engine: 'Request Validator',
    });
  }

  if (typeof stdin !== 'string') {
    return res.status(400).json({
      success: false,
      isRealExecution: false,
      errorType: 'validation',
      stdout: '',
      compileOutput: '',
      runtimeError: '',
      stderr: 'Standard input (stdin) must be a string.',
      exitCode: -1,
      durationMs: Date.now() - startTime,
      engine: 'Request Validator',
    });
  }

  if (stdin.length > config.limits.maxStdinLength) {
    return res.status(413).json({
      success: false,
      isRealExecution: false,
      errorType: 'validation',
      stdout: '',
      compileOutput: '',
      runtimeError: '',
      stderr: `Standard input exceeds maximum allowed length (${config.limits.maxStdinLength} characters).`,
      exitCode: -1,
      durationMs: Date.now() - startTime,
      engine: 'Request Validator',
    });
  }

  const normalizedLang = String(language).trim().toLowerCase();
  if (!ALLOWED_LANGUAGES.has(normalizedLang)) {
    return res.status(400).json({
      success: false,
      isRealExecution: false,
      errorType: 'validation',
      stdout: '',
      compileOutput: '',
      runtimeError: '',
      stderr: `Unsupported language "${language}". Allowed languages: cpp, bash.`,
      exitCode: -1,
      durationMs: Date.now() - startTime,
      engine: 'Request Validator',
    });
  }

  if (executionType !== null && !ALLOWED_EXECUTION_TYPES.has(executionType)) {
    return res.status(400).json({
      success: false,
      isRealExecution: false,
      errorType: 'validation',
      stdout: '',
      compileOutput: '',
      runtimeError: '',
      stderr: `Invalid executionType "${executionType}".`,
      exitCode: -1,
      durationMs: Date.now() - startTime,
      engine: 'Request Validator',
    });
  }

  const classification = classifyExecution({
    code,
    language: normalizedLang === 'c++' ? 'cpp' : normalizedLang === 'sh' ? 'bash' : normalizedLang,
    practicalId,
    requestedType: executionType,
  });

  try {
    let result;

    if (classification.requiresLinux) {
      // Linux system calls (fork, exit, exec, getpid, getppid, wait, pipe) & Bash scripts
      result = await executeInLinuxEnvironment({
        code,
        language: classification.language,
        stdin,
        executionType: classification.executionType,
      });
    } else {
      // Standard C++ & simulation-based programs -> Judge0 primary
      result = await executeWithJudge0({
        code,
        language: classification.language,
        stdin,
        executionType: classification.executionType,
      });

      // Fallback only on transient public CE outage/unreachable (never hides auth/API key misconfiguration)
      if (!result.isRealExecution && result.shouldFallback) {
        const fallback = await executeInRemoteLinuxSandbox({
          code,
          language: classification.language,
          stdin,
          executionType: classification.executionType,
        });
        if (fallback.isRealExecution) {
          result = {
            ...fallback,
            fallbackFrom: result.engine,
            notice: `${result.engine} was unavailable; executed in real isolated Linux container sandbox.`,
          };
        }
      }
    }

    // Never leak internal control flags
    const { shouldFallback: _omit, ...publicResult } = result;
    return res.status(publicResult.isConfigError && publicResult.errorType === 'auth' ? 401 : 200).json({
      ...publicResult,
      environmentLabel: classification.environmentLabel,
      executionType: classification.executionType,
      durationMs: publicResult.durationMs ?? Date.now() - startTime,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      isRealExecution: false,
      errorType: 'server',
      stdout: '',
      compileOutput: '',
      runtimeError: '',
      stderr: `Backend execution error: ${error.message}`,
      exitCode: -1,
      durationMs: Date.now() - startTime,
      executionType: classification.executionType,
      environmentLabel: classification.environmentLabel,
      engine: 'Backend Server Error',
    });
  }
});

// Malformed JSON / CORS error handler
app.use((err, _req, res, _next) => {
  if (err?.type === 'entity.parse.failed') {
    return res.status(400).json({
      success: false,
      isRealExecution: false,
      errorType: 'validation',
      stderr: 'Invalid JSON request payload.',
      exitCode: -1,
    });
  }
  return res.status(403).json({
    success: false,
    isRealExecution: false,
    errorType: 'server',
    stderr: err.message || 'Request rejected by server.',
    exitCode: -1,
  });
});

app.listen(config.port, config.host, () => {
  const judge0 = getJudge0Status();
  console.log(`[OS Lab Backend] Listening on http://${config.host}:${config.port}`);
  console.log(`[OS Lab Backend] Allowed CORS origins: ${config.corsOrigins.join(', ')}${config.allowVercelPreviews ? ' (+ Vercel previews)' : ''}`);
  console.log(`[OS Lab Backend] Judge0 endpoint: ${judge0.apiUrl} (mode: ${judge0.mode})`);
  console.log(`[OS Lab Backend] Linux runner mode: ${config.linuxRunnerMode} (fallback: ${config.enableSandboxFallback})`);
});
