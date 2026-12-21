/**
 * Practical Execution Environment Classifier
 *
 * Strictly separates execution environments across all 24 OS practicals:
 * - linux-syscall  : Requires a real Linux kernel (fork, exit, exec, getpid, getppid, wait, pipe)
 * - bash-script    : Requires a Linux shell execution environment (Bash)
 * - cpp-simulation : OS algorithm simulations written in standard portable C++
 * - cpp-standard   : Standard portable C++ programs
 */

export const PRACTICAL_EXECUTION_MAP = {
  1: 'linux-syscall',   // fork()
  2: 'linux-syscall',   // exit() + wait()
  3: 'linux-syscall',   // exec() family
  4: 'linux-syscall',   // getpid() & getppid()
  5: 'linux-syscall',   // wait()
  6: 'cpp-standard',    // FCFS CPU Scheduling
  7: 'cpp-standard',    // Round Robin CPU Scheduling
  8: 'cpp-standard',    // Round Robin Time Quantum Analysis
  9: 'cpp-simulation',  // Reader-Writer Problem Simulation
  10: 'cpp-simulation', // Producer-Consumer Problem Simulation
  11: 'cpp-simulation', // Peterson's Mutual Exclusion Simulation
  12: 'cpp-simulation', // Dining Philosophers & Deadlock Simulation
  13: 'cpp-simulation', // Bounded Buffer Problem Simulation
  14: 'linux-syscall',  // IPC Using Pipe (pipe + fork + wait)
  15: 'cpp-simulation', // Deadlock Conditions Simulation
  16: 'cpp-simulation', // Banker's Algorithm
  17: 'cpp-simulation', // Deadlock Detection Algorithm
  18: 'cpp-simulation', // Starvation vs Deadlock Analysis
  19: 'cpp-standard',   // First Fit vs Best Fit Memory Allocation
  20: 'bash-script',    // File & Directory Shell Commands
  21: 'bash-script',    // File Permissions (chmod)
  22: 'bash-script',    // Linux Text Processing Filters
  23: 'bash-script',    // Sysadmin Automation Shell Script
  24: 'cpp-simulation', // Contiguous vs Linked File Allocation
};

const LINUX_SYSCALL_PATTERNS = [
  /#\s*include\s*<\s*unistd\.h\s*>/,
  /#\s*include\s*<\s*sys\/wait\.h\s*>/,
  /#\s*include\s*<\s*sys\/types\.h\s*>/,
  /#\s*include\s*<\s*sys\/ipc\.h\s*>/,
  /#\s*include\s*<\s*sys\/shm\.h\s*>/,
  /#\s*include\s*<\s*sys\/msg\.h\s*>/,
  /#\s*include\s*<\s*pthread\.h\s*>/,
  /#\s*include\s*<\s*fcntl\.h\s*>/,
  /\bfork\s*\(/,
  /\bexecl[pe]?\s*\(/,
  /\bexecv[pe]?\s*\(/,
  /\bgetpid\s*\(/,
  /\bgetppid\s*\(/,
  /\bwaitpid\s*\(/,
  /\bwait\s*\(/,
  /\bpipe\s*\(/,
  /\bmkfifo\s*\(/,
  /\bsleep\s*\(/,
];

function stripCppCommentsAndStrings(code = '') {
  return code
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/\/\/.*$/gm, ' ')
    .replace(/"(?:\\.|[^"\\])*"/g, '""');
}

export function detectLinuxSyscalls(code = '') {
  const cleaned = stripCppCommentsAndStrings(code);
  return LINUX_SYSCALL_PATTERNS.some((pattern) => pattern.test(cleaned));
}

export function classifyExecution({ code = '', language = 'cpp', practicalId = null, requestedType = null }) {
  const normalizedLang = (language || 'cpp').toLowerCase();

  if (normalizedLang === 'bash' || normalizedLang === 'sh') {
    return {
      language: 'bash',
      executionType: 'bash-script',
      environmentLabel: 'Linux Shell Execution Environment (Bash)',
      requiresLinux: true,
    };
  }

  // Always inspect actual edited source code for Linux-specific syscalls
  if (detectLinuxSyscalls(code)) {
    return {
      language: 'cpp',
      executionType: 'linux-syscall',
      environmentLabel: 'Linux Kernel Execution Environment (POSIX syscalls)',
      requiresLinux: true,
    };
  }

  const numericId = practicalId !== null ? Number.parseInt(practicalId, 10) : NaN;
  const mappedType = Number.isFinite(numericId) ? PRACTICAL_EXECUTION_MAP[numericId] : null;
  const resolvedType =
    mappedType ||
    (['linux-syscall', 'bash-script', 'cpp-simulation', 'cpp-standard'].includes(requestedType)
      ? requestedType
      : 'cpp-standard');

  if (resolvedType === 'linux-syscall') {
    return {
      language: 'cpp',
      executionType: 'linux-syscall',
      environmentLabel: 'Linux Kernel Execution Environment (POSIX syscalls)',
      requiresLinux: true,
    };
  }

  if (resolvedType === 'cpp-simulation') {
    return {
      language: 'cpp',
      executionType: 'cpp-simulation',
      environmentLabel: 'C++ Compiler (OS Simulation)',
      requiresLinux: false,
    };
  }

  return {
    language: 'cpp',
    executionType: 'cpp-standard',
    environmentLabel: 'Judge0 C++ Compiler',
    requiresLinux: false,
  };
}
