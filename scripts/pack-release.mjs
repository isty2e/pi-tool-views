import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const { version } = JSON.parse(readFileSync("package.json", "utf8"));
if (typeof version !== "string" || !/^[0-9][0-9A-Za-z.+-]*$/.test(version)) {
  throw new Error("Expected a package version usable as a directory name.");
}

mkdirSync("dist", { recursive: true });
const stage = mkdtempSync("dist/release-");
try {
  for (const file of ["package.json", "README.md", "LICENSE", "docs"]) {
    cpSync(file, join(stage, file), { recursive: true });
  }

  // Pi reloads the entry point, but imported JavaScript can stay cached by path.
  const src = join(stage, "src");
  const build = `v${version}`;
  execFileSync(process.execPath, [
    fileURLToPath(import.meta.resolve("typescript/bin/tsc")),
    "-p", "tsconfig.release.json", "--outDir", join(src, build),
  ], { stdio: "inherit" });
  writeFileSync(join(src, "index.ts"), `export { default } from "./${build}/index.js";\n`);
  writeFileSync(join(src, "composition.ts"), `export * from "./${build}/composition.js";\n`);

  const packed = execFileSync(process.execPath, [process.env.npm_execpath, "pack", "--ignore-scripts", "--json"], {
    cwd: stage, encoding: "utf8",
  });
  const [{ filename }] = JSON.parse(packed);
  renameSync(join(stage, filename), "dist/pi-tool-views.tgz");
  console.log("Packed dist/pi-tool-views.tgz");
} finally {
  rmSync(stage, { recursive: true, force: true });
}
