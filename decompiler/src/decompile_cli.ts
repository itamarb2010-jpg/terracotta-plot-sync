import "./main.ts";
import * as fs from "node:fs/promises";
import { normalizeLineEndings } from "./util/utils.ts";
import { decompileTemplates } from "./decompiler/decompiler.ts";
import * as path from "node:path";

async function waitForEnter() {
    if (!Deno.stdin.isTerminal()) return;
    console.log("\nPress Enter to close.");
    const buffer = new Uint8Array(1);
    await Deno.stdin.read(buffer);
}

try {
    const inputPath = Deno.args[0];
    if (!inputPath) throw new Error("Drag a templates .txt file onto terracotta-decompile.exe.");

    const input = await fs.readFile(inputPath, "utf8");
    const templates = normalizeLineEndings(input).split("\n").map(line => line.trim()).filter(Boolean);
    if (templates.length === 0) throw new Error("The templates file is empty.");

    const parsed = path.parse(path.resolve(inputPath));
    const outputDirectory = path.join(parsed.dir, parsed.name + "_tc");
    const result = decompileTemplates(templates);
    for (const file of result.files) {
        const target = path.join(outputDirectory, ...file.path.split("/"));
        await fs.mkdir(path.dirname(target), { recursive: true });
        await fs.writeFile(target, file.contents, "utf8");
    }

    console.log(`Wrote ${result.files.length} Terracotta files to:\n${outputDirectory}`);
    for (const warning of result.warnings) console.warn(`warning: ${warning}`);
} catch (error) {
    console.error(`Error: ${error instanceof Error ? error.message : String(error)}`);
} finally {
    await waitForEnter();
}
