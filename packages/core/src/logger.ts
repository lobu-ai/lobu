import { annotateErrorLogRecord } from "./error-report";
import { currentTraceLogFields } from "./trace-context";
import { scrubDiagnosticValue } from "./utils/diagnostic-scrubber";

// Use JSON format for structured logging (parsed by the production log pipeline)
const USE_JSON_FORMAT = process.env.LOG_FORMAT === "json";

export interface Logger {
  error: (message: any, ...args: any[]) => void;
  warn: (message: any, ...args: any[]) => void;
  info: (message: any, ...args: any[]) => void;
  debug: (message: any, ...args: any[]) => void;
}

function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(scrubDiagnosticValue(value));
  } catch {
    return "[unserializable]";
  }
}

/**
 * Creates a logger instance for a specific service
 * Provides consistent logging format across all packages with level and timestamp.
 * Supports both formats: logger.info("message", data) AND pino-style logger.info({ data }, "message")
 * @param serviceName The name of the service using the logger
 */
export function createLogger(serviceName: string): Logger {
  const level = process.env.LOG_LEVEL || "info";
  const levels: Record<string, number> = {
    error: 0,
    warn: 1,
    info: 2,
    debug: 3,
  };
  const currentLevel = levels[level] ?? 2;

  const formatMessage = (lvl: string, message: any, ...args: any[]): string => {
    const timestamp = new Date().toISOString();
    let msgStr: string;

    // Handle pino-style format: logger.info({ key: value }, "message")
    if (
      typeof message === "object" &&
      message !== null &&
      !Array.isArray(message) &&
      !(message instanceof Error)
    ) {
      if (args.length > 0 && typeof args[0] === "string") {
        // Keep the metadata object as a trailing arg so it still renders.
        // Slicing it away accepted the signature and then dropped the payload,
        // emptying every structured diagnostic that uses this call shape.
        // The message itself is a string, so it takes the same boundary
        // scrubbing as any other string message.
        msgStr = scrubDiagnosticValue(args[0]) as string;
        args = [message, ...args.slice(1)];
      } else {
        // Just an object, stringify it
        msgStr = safeStringify(message);
      }
    } else {
      // Everything else funnels through String() here: plain strings,
      // Errors, and top-level arrays (their join is just message text).
      // Scrub the converted text — the removed final scrub used to cover
      // all of these, and that coverage now lives here.
      msgStr = scrubDiagnosticValue(String(message)) as string;
    }

    const traceFields = currentTraceLogFields();

    if (USE_JSON_FORMAT) {
      const record: Record<string, unknown> = {
        timestamp,
        level: lvl,
        service: serviceName,
        release: process.env.APP_GIT_SHA,
        ...traceFields,
        message: msgStr,
        ...(args.length > 0
          ? { data: args.length === 1 ? args[0] : args }
          : {}),
      };
      annotateErrorLogRecord(record);
      return safeStringify(record);
    }

    // Append remaining args
    if (args.length > 0) {
      msgStr += ` ${safeStringify(args.length === 1 ? args[0] : args)}`;
    }

    const traced = traceFields.trace_id
      ? ` trace_id=${traceFields.trace_id} span_id=${traceFields.span_id}`
      : "";
    return `[${timestamp.replace("T", " ").slice(0, 19)}] [${lvl}] [${serviceName}] ${msgStr}${traced}`;
  };

  return {
    error: (message: any, ...args: any[]) => {
      if (currentLevel >= 0)
        console.error(formatMessage("error", message, ...args));
    },
    warn: (message: any, ...args: any[]) => {
      if (currentLevel >= 1)
        console.warn(formatMessage("warn", message, ...args));
    },
    info: (message: any, ...args: any[]) => {
      if (currentLevel >= 2)
        console.log(formatMessage("info", message, ...args)); // lgtm[js/clear-text-logging] formatMessage redacts sensitive object keys before writing info logs.
    },
    debug: (message: any, ...args: any[]) => {
      if (currentLevel >= 3)
        // codeql[js/clear-text-logging]: formatMessage redacts sensitive object keys before writing debug logs.
        console.log(formatMessage("debug", message, ...args));
    },
  };
}
