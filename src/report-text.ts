import { sanitizeText } from "./width.js";
export function safeLog(line: string): string {
  return neutralizeWorkflowCommands(sanitizeText(line));
}

export function neutralizeWorkflowCommands(line: string): string {
  return line.replaceAll("::", ":\u200b:").replaceAll("##[", "#\u200b#[");
}

export function markdown(value: string): string {
  return sanitizeText(value)
    .slice(0, 1024)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replace(/[\\`*_{}()[\]#+.!|~]/gu, "\\$&");
}
