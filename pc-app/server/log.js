const LEVELS = { error: 0, warn: 1, info: 2, debug: 3 };
const active = LEVELS[process.env.LOG_LEVEL] ?? LEVELS.info;

const COLOR = { error: '\x1b[31m', warn: '\x1b[33m', info: '\x1b[36m', debug: '\x1b[90m' };
const RESET = '\x1b[0m';

function stamp() {
  return new Date().toISOString().slice(11, 19);
}

function emit(level, scope, msg, extra) {
  if (LEVELS[level] > active) return;
  const line = `${COLOR[level]}${stamp()} ${level.padEnd(5)}${RESET} ${scope.padEnd(8)} ${msg}`;
  const stream = level === 'error' ? process.stderr : process.stdout;
  stream.write(extra === undefined ? line + '\n' : `${line} ${JSON.stringify(extra)}\n`);
}

/**
 * Camera URLs routinely carry credentials (rtsp://admin:hunter2@host/...).
 * Everything that touches a URL runs it through here first so a password
 * never lands in a log file or an error message shown in the browser.
 */
export function redact(url) {
  if (typeof url !== 'string') return url;
  return url.replace(/\/\/([^/@]*):([^/@]*)@/, (_m, user) => `//${user}:****@`);
}

export function logger(scope) {
  return {
    error: (m, e) => emit('error', scope, m, e),
    warn: (m, e) => emit('warn', scope, m, e),
    info: (m, e) => emit('info', scope, m, e),
    debug: (m, e) => emit('debug', scope, m, e),
  };
}
