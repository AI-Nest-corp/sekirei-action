import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";

const path = "templates/scan.yml";
const template = await readFile(path, "utf8");
const digest = createHash("sha256").update(await readFile("dist/main.cjs")).digest("hex");
const version = (await readFile("src/api/client.ts", "utf8")).match(/export const ACTION_VERSION = "(v\d+\.\d+\.\d+)"/)?.[1];
if (!version || !/digest='[0-9a-f]{64}'/.test(template)) throw new Error("Missing GitLab release pins.");
await writeFile(path, template.replace(/digest='[0-9a-f]{64}'/, `digest='${digest}'`)
  .replace(/release='v[0-9.]+'/, `release='${version}'`)
  .replace(/sekirei-action\/v\d+\.\d+\.\d+\/dist\/main.cjs/, `sekirei-action/${version}/dist/main.cjs`));
