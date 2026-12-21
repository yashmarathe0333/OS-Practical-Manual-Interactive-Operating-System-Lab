import dotenv from 'dotenv';

dotenv.config();

function toInt(value, fallback) {
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function toBool(value, fallback = true) {
  if (typeof value !== 'string') return fallback;
  return !['false', '0', 'no', 'off'].includes(value.trim().toLowerCase());
}

function normalizeOrigin(origin = '') {
  return origin.trim().replace(/\/+$/, '');
}

const DEFAULT_DEV_ORIGINS = [
  'http://localhost:5173',
  'http://127.0.0.1:5173',
  'http://localhost:4173',
];

const configuredOrigins = (process.env.CORS_ORIGINS || '')
  .split(',')
  .map(normalizeOrigin)
  .filter(Boolean);

const frontendUrl = normalizeOrigin(process.env.FRONTEND_URL || '');
if (frontendUrl && !configuredOrigins.includes(frontendUrl)) {
  configuredOrigins.push(frontendUrl);
}

export const config = {
  host: (process.env.HOST || '0.0.0.0').trim(),
  port: toInt(process.env.PORT, 5000),
  corsOrigins: configuredOrigins.length > 0 ? configuredOrigins : DEFAULT_DEV_ORIGINS,
  allowVercelPreviews: toBool(process.env.CORS_ALLOW_VERCEL_PREVIEWS, false),

  judge0: {
    apiUrl: (process.env.JUDGE0_API_URL || 'https://ce.judge0.com').replace(/\/+$/, ''),
    apiKey: (process.env.JUDGE0_API_KEY || '').trim(),
    apiHost: (process.env.JUDGE0_API_HOST || '').trim(),
    cppLanguageId: toInt(process.env.JUDGE0_CPP_LANGUAGE_ID, 105),
    bashLanguageId: toInt(process.env.JUDGE0_BASH_LANGUAGE_ID, 46),
  },

  linuxRunnerMode: (process.env.LINUX_RUNNER_MODE || 'auto').trim().toLowerCase(),
  dockerLinuxImage: (process.env.DOCKER_LINUX_IMAGE || '').trim(),
  enableSandboxFallback: toBool(process.env.ENABLE_SANDBOX_FALLBACK, true),

  limits: {
    executionTimeoutMs: toInt(process.env.EXECUTION_TIMEOUT_MS, 20000),
    cpuTimeLimitSec: toInt(process.env.CPU_TIME_LIMIT_SEC, 5),
    wallTimeLimitSec: toInt(process.env.WALL_TIME_LIMIT_SEC, 10),
    memoryLimitKb: toInt(process.env.MEMORY_LIMIT_KB, 128000),
    maxProcesses: toInt(process.env.MAX_PROCESSES, 60),
    maxCodeLength: toInt(process.env.MAX_CODE_LENGTH, 65536),
    maxStdinLength: toInt(process.env.MAX_STDIN_LENGTH, 16384),
    maxOutputLength: toInt(process.env.MAX_OUTPUT_LENGTH, 131072),
    rateLimitWindowMs: toInt(process.env.RATE_LIMIT_WINDOW_MS, 60000),
    rateLimitMaxRequests: toInt(process.env.RATE_LIMIT_MAX_REQUESTS, 30),
  },
};

export function isRapidApiHost(url = config.judge0.apiUrl) {
  return /rapidapi\.com/i.test(url) || /rapidapi\.com/i.test(config.judge0.apiHost);
}

export function truncateOutput(str, maxLength = config.limits.maxOutputLength) {
  if (!str || typeof str !== 'string') return '';
  if (str.length <= maxLength) return str;
  return `${str.slice(0, maxLength)}\n\n[Output truncated: exceeded ${maxLength} bytes limit]`;
}
