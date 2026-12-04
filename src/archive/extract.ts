import { gunzipSync } from "node:zlib";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

type Entry = { path: string; type: "file" | "directory"; mode: number; body: Buffer };
const block = 512;
const decoder = new TextDecoder("utf-8", { fatal: true });
const field = (header: Buffer, start: number, length: number): string => {
  const raw = header.subarray(start, start + length);
  const end = raw.indexOf(0);
  return decoder.decode(end < 0 ? raw : raw.subarray(0, end));
};
const octal = (header: Buffer, start: number, length: number): number => {
  const raw = field(header, start, length).trim();
  if (!/^[0-7]+$/.test(raw)) throw new Error("Invalid archive numeric field.");
  return parseInt(raw, 8);
};
function entries(archive: Buffer): Entry[] {
  if (archive.length > 10 * 1024 * 1024) throw new Error("Archive exceeds size limit.");
  let data: Buffer;
  try { data = gunzipSync(archive, { maxOutputLength: 21 * 1024 * 1024 }); }
  catch { throw new Error("Invalid or oversized gzip archive."); }
  const result: Entry[] = [], seen = new Set<string>();
  let offset = 0, files = 0, unpacked = 0, ended = false;
  while (offset + block <= data.length) {
    const header = data.subarray(offset, offset + block);
    offset += block;
    if (header.every(byte => byte === 0)) { ended = true; break; }
    if (field(header, 257, 6) !== "ustar" || field(header, 263, 2) !== "00")
      throw new Error("Unsupported tar format.");
    const saved = octal(header, 148, 8);
    const copy = Buffer.from(header);
    copy.fill(0x20, 148, 156);
    if (copy.reduce((sum, byte) => sum + byte, 0) !== saved) throw new Error("Invalid tar checksum.");
    const name = field(header, 0, 100), prefix = field(header, 345, 155);
    const rawPath = prefix ? prefix + "/" + name : name;
    const type = field(header, 156, 1);
    if (type !== "0" && type !== "5") throw new Error("Unsupported archive entry.");
    const isDirectory = type === "5";
    const path = isDirectory && rawPath.endsWith("/") ? rawPath.slice(0, -1) : rawPath;
    const parts = path.split("/");
    if (!path || path.startsWith("/") || path.includes("\\") || parts.some(p => !p || p === "." || p === ".." || /[\x00-\x1f\x7f]/u.test(p)) ||
        seen.has(path) || result.length >= 512) throw new Error("Unsafe archive path.");
    if (field(header, 157, 100) || field(header, 265, 32) || field(header, 297, 32) ||
        octal(header, 108, 8) !== 0 || octal(header, 116, 8) !== 0) throw new Error("Unsupported archive metadata.");
    const mode = octal(header, 100, 8), size = octal(header, 124, 12);
    if ((isDirectory && (mode !== 0o755 || size !== 0)) ||
        (!isDirectory && (mode !== 0o644 && mode !== 0o755 || size > 1024 * 1024))) throw new Error("Unsafe archive mode or size.");
    if (!isDirectory && (++files > 256 || (unpacked += size) > 20 * 1024 * 1024)) throw new Error("Archive exceeds file limits.");
    const padded = Math.ceil(size / block) * block;
    if (offset + padded > data.length || data.subarray(offset + size, offset + padded).some(byte => byte !== 0))
      throw new Error("Truncated archive entry.");
    seen.add(path);
    result.push({ path, type: isDirectory ? "directory" : "file", mode, body: data.subarray(offset, offset + size) });
    offset += padded;
  }
  if (!ended || offset + block > data.length || data.subarray(offset).some(byte => byte !== 0))
    throw new Error("Archive has invalid trailer.");
  const kinds = new Map(result.map(entry => [entry.path, entry.type]));
  for (const entry of result) {
    const parts = entry.path.split("/");
    for (let i = 1; i < parts.length; i++)
      if (kinds.get(parts.slice(0, i).join("/")) !== "directory") throw new Error("Archive parent is not a directory.");
  }
  const skill = result.find(entry => entry.path === "SKILL.md");
  if (!skill || skill.type !== "file" || !skill.body.length) throw new Error("Archive has no SKILL.md.");
  return result;
}
export async function extractArchive(archive: Buffer, root: string, version: string): Promise<string> {
  const parsed = entries(archive);
  const versionFile = parsed.find(entry => entry.path === "VERSION");
  if (!versionFile || versionFile.type !== "file" || versionFile.body.toString("utf8") !== version + "\n")
    throw new Error("Archive version does not match the requested release.");
  for (const entry of parsed.filter(item => item.type === "directory"))
    await mkdir(join(root, entry.path), { recursive: true, mode: 0o755 });
  for (const entry of parsed.filter(item => item.type === "file"))
    await writeFile(join(root, entry.path), entry.body, { flag: "wx", mode: entry.mode });
  return join(root, "SKILL.md");
}
