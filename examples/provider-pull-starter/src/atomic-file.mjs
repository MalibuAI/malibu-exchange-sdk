import fs from "node:fs";
import path from "node:path";

/** Replace a file in one step (temp file + rename), so that a reader never sees half of it. */
export function writeFileAtomic(filePath, text) {
  fs.mkdirSync(path.dirname(path.resolve(filePath)), { recursive: true });
  const tempPath = `${filePath}.tmp-${process.pid}`;
  fs.writeFileSync(tempPath, text, "utf8");
  try {
    fs.renameSync(tempPath, filePath);
  } catch (error) {
    try {
      fs.unlinkSync(tempPath);
    } catch {
      // Ignore cleanup failure.
    }
    throw error;
  }
}
