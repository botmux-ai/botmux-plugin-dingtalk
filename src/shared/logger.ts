/** Plugin-local minimal logger used by the copied file-lock implementation. */
export const logger = {
  warn(message: string): void { console.error(message); },
};
