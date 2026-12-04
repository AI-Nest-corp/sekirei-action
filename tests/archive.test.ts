import assert from "node:assert/strict";
import { test } from "node:test";
import { gzipSync } from "node:zlib";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { extractArchive } from "../src/archive/extract.js";

function tarEntry(path: string, body: Buffer, type = "0", mode = 0o644): Buffer {
  const header = Buffer.alloc(512);
  const field = (value: string, start: number, length: number) => {
    const bytes = Buffer.from(value);
    if (bytes.length > length) throw new Error("fixture field too long");
    bytes.copy(header, start);
  };
  const octal = (value: number, start: number, length: number) => field(value.toString(8).padStart(length - 1, "0") + "\0", start, length);
  field(path, 0, 100);
  octal(mode, 100, 8); octal(0, 108, 8); octal(0, 116, 8);
  octal(body.length, 124, 12); octal(0, 136, 12);
  header.fill(0x20, 148, 156);
  field(type, 156, 1); field("ustar\0", 257, 6); field("00", 263, 2);
  const checksum = header.reduce((sum, byte) => sum + byte, 0);
  field(checksum.toString(8).padStart(6, "0") + "\0 ", 148, 8);
  return Buffer.concat([header, body, Buffer.alloc((512 - body.length % 512) % 512)]);
}
const archive = (...entries: Buffer[]) => gzipSync(Buffer.concat([...entries, Buffer.alloc(1024)]));
const skill = () => tarEntry("SKILL.md", Buffer.from("# Review\n"));
const version = () => tarEntry("VERSION", Buffer.from("0.1.0\n"));
test("extracts the verified multi-file archive with script permissions", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sekirei-archive-test-"));
  try {
    const content = archive(tarEntry("scripts/", Buffer.alloc(0), "5", 0o755), skill(), version(),
      tarEntry("scripts/collect.sh", Buffer.from("#!/bin/sh\nexit 0\n"), "0", 0o755));
    assert.equal(await extractArchive(content, dir, "0.1.0"), join(dir, "SKILL.md"));
    assert.equal(await readFile(join(dir, "SKILL.md"), "utf8"), "# Review\n");
    assert.equal(await readFile(join(dir, "scripts/collect.sh"), "utf8"), "#!/bin/sh\nexit 0\n");
    assert.equal((await stat(join(dir, "scripts/collect.sh"))).mode & 0o777, 0o755);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
test("rejects path traversal, links, duplicate paths and mismatched VERSION before writing", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sekirei-archive-test-"));
  try {
    for (const content of [
      archive(skill(), version(), tarEntry("../escape", Buffer.from("x"))),
      archive(skill(), version(), tarEntry("link", Buffer.alloc(0), "2")),
      archive(skill(), version(), skill()),
      archive(skill(), tarEntry("VERSION", Buffer.from("0.2.0\n"))),
      archive(skill(), version(), tarEntry("scripts/child", Buffer.from("x"))),
    ]) {
      await assert.rejects(extractArchive(content, dir, "0.1.0"));
      await assert.rejects(readFile(join(dir, "SKILL.md")));
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});
