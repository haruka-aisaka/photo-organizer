/** Container Station のログ画面で読めるよう、1 行 1 イベントで標準出力に書く。 */

export type Level = "INFO" | "WARN" | "ERROR";

function emit(level: Level, message: string, fields: Record<string, unknown>) {
  const parts = [new Date().toISOString(), level, message];
  for (const [k, v] of Object.entries(fields)) {
    if (v !== undefined) parts.push(`${k}=${JSON.stringify(v)}`);
  }
  const line = parts.join(" ");
  if (level === "ERROR") console.error(line);
  else console.log(line);
}

export const log = {
  info: (m: string, f: Record<string, unknown> = {}) => emit("INFO", m, f),
  warn: (m: string, f: Record<string, unknown> = {}) => emit("WARN", m, f),
  error: (m: string, f: Record<string, unknown> = {}) => emit("ERROR", m, f),
};
