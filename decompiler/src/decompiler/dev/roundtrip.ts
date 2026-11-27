// Round-trip test for the decompiler.
//
// usage:
//   deno run --allow-read --allow-write --allow-env src/decompiler/dev/roundtrip.ts --project <folder with .tc files> --work <empty temp folder>
//   deno run --allow-read --allow-write --allow-env src/decompiler/dev/roundtrip.ts --templates <file, one template per line> --work <temp folder>
//
// 1. gets templates (by compiling --project, or from --templates)
// 2. decompiles them into <work>/decompiled
// 3. compiles <work>/decompiled again
// 4. compares every recompiled template with the original, block by block

import { parseArgs } from "node:util";
import * as fs from "node:fs/promises";
// import order matters here (circular imports), same order as src/main.ts
import { CodeCompiler } from "../../compiler/codeCompiler.ts";
import { registerBuiltinNamespaces } from "../../compiler/namespace/builtins.ts";
import { Lexer } from "../../parser/lexer.ts";
import { Parser } from "../../parser/parser.ts";
import { TypeProcessor } from "../../typeProcessor/typeProcessor.ts";
import { DFRank } from "../../df/constants.ts";
import { compileProject } from "../../compiler/projectCompiler.ts";
import { decompileTemplates } from "../decompiler.ts";
import { decodeTemplate } from "../codec.ts";
import * as NBT from "nbtify";

registerBuiltinNamespaces();
new Lexer();
new Parser([]);
new CodeCompiler([], { types: new TypeProcessor(), rank: DFRank.OVERLORD, getItemLibraries: () => ({}), optimizationsEnabled: false });

const { values } = parseArgs({
    args: Deno.args,
    options: {
        project: { type: "string" },
        templates: { type: "string" },
        work: { type: "string" },
        verbose: { type: "boolean" },
    },
});
if (!values.work || (!values.project && !values.templates)) {
    console.error("need --work and one of --project / --templates");
    Deno.exit(2);
}

const CATEGORIES = ["playerEvents", "entityEvents", "gameEvents", "functions", "processes"];

async function compileFolder(folder: string) {
    const result: any = await compileProject(folder, -1, DFRank.OVERLORD);
    const templates = new Map<string, string>();
    for (const category of CATEGORIES) {
        for (const [name, code] of Object.entries(result[category] ?? {})) templates.set(`${category}:${name}`, code as string);
    }
    return { templates, errors: result.errors as any[] };
}

/** keys a template by its header so originals and recompiled lines can be matched */
function headerKey(code: string): string {
    const h = decodeTemplate(code).blocks[0] ?? {};
    return `${h.block}:${h.action ?? h.data}`;
}

/**
 * makes two templates comparable. Differences that don't change behavior are removed:
 * - slot numbers (only their order matters)
 * - names of Terracotta temporary variables (@__TC_TMP_n is renamed tc_tmp_n by the decompiler,
 *   and the new compile numbers its own temporaries differently)
 * - [x, x, ...] vs [x, ...] in set variable blocks whose input defaults to the variable
 * - key order inside item NBT
 */
function normalize(code: string): any[] {
    const tempNames = new Map<string, string>();
    let json = JSON.stringify(decodeTemplate(code));
    json = json.replace(/(@__TC_TMP_|tc_tmp_)(\d+)/g, (m) => {
        if (!tempNames.has(m)) tempNames.set(m, `TMP${tempNames.size}`);
        return tempNames.get(m)!;
    });
    return JSON.parse(json).blocks.map((b: any) => {
        if (!b.args) return b;
        const items = [...b.args.items];
        let args = items.filter((i: any) => i.item.id != "bl_tag").sort((a: any, c: any) => a.slot - c.slot).map((i: any) => i.item);
        const tags = items.filter((i: any) => i.item.id == "bl_tag").map((i: any) => i.item).sort((a: any, c: any) => a.data.tag.localeCompare(c.data.tag));
        if (b.block == "set_var" && b.action != "=" && args.length >= 2 && args[0].id == "var" && JSON.stringify(args[0]) == JSON.stringify(args[1])) {
            args = [args[0], ...args.slice(2)];
        }
        args = args.map((a: any) => {
            if (a.id != "item") return a;
            try {
                const tag = NBT.parse(a.data.item);
                return { ...a, data: { item: sortedJSON(tag) } };
            } catch { return a; }
        });
        return { ...b, args: { args, tags } };
    });
}

function sortedJSON(v: any): string {
    if (Array.isArray(v)) return `[${v.map(sortedJSON).join(",")}]`;
    if (v && typeof v == "object" && !(v instanceof Number) && !(v instanceof String)) {
        return `{${Object.keys(v).sort().map(k => `${JSON.stringify(k)}:${sortedJSON(v[k])}`).join(",")}}`;
    }
    return JSON.stringify(typeof v == "object" && v != null ? v.valueOf() : v);
}

function firstDifference(a: any, b: any, path = ""): string | null {
    if (JSON.stringify(a) == JSON.stringify(b)) return null;
    if (typeof a != "object" || typeof b != "object" || a == null || b == null) {
        return `${path}: ${JSON.stringify(a)} != ${JSON.stringify(b)}`;
    }
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    for (const k of keys) {
        const d = firstDifference(a[k], b[k], `${path}.${k}`);
        if (d) return d;
    }
    return `${path}: differs`;
}

// 1. originals
let originals: string[];
if (values.project) {
    const { templates, errors } = await compileFolder(values.project);
    if (errors.length > 0) {
        console.error(`original project has ${errors.length} compile errors; first: ${errors[0].message}`);
        Deno.exit(1);
    }
    originals = [...templates.values()];
} else {
    originals = (await Deno.readTextFile(values.templates!)).split(/\r?\n/).filter(l => l.trim() != "");
}

// 2. decompile
const outDir = values.work + "/decompiled";
await fs.rm(outDir, { recursive: true, force: true });
const decompiled = decompileTemplates(originals);
for (const file of decompiled.files) {
    const target = `${outDir}/${file.path}`;
    await fs.mkdir(target.substring(0, target.lastIndexOf("/")), { recursive: true });
    await fs.writeFile(target, file.contents);
}

// 3. recompile
const { templates: recompiled, errors } = await compileFolder(outDir);

// 4. compare
const recompiledByKey = new Map<string, string>();
for (const code of recompiled.values()) recompiledByKey.set(headerKey(code), code);

let same = 0;
const diffs: string[] = [];
for (const code of originals) {
    const key = headerKey(code);
    const other = recompiledByKey.get(key);
    if (!other) { diffs.push(`${key}: missing after recompiling`); continue; }
    const a = normalize(code), b = normalize(other);
    const d = firstDifference(a, b);
    if (d) {
        // find the block index for context
        let i = 0;
        while (i < Math.min(a.length, b.length) && JSON.stringify(a[i]) == JSON.stringify(b[i])) i++;
        diffs.push(`${key}: block ${i} ${d}`);
        if (values.verbose) {
            diffs.push(`    original:   ${JSON.stringify(a[i])}`);
            diffs.push(`    recompiled: ${JSON.stringify(b[i])}`);
        }
    } else same++;
}

console.log(`templates: ${originals.length}, identical after round trip: ${same}`);
console.log(`decompile warnings: ${decompiled.warnings.length}`);
for (const w of decompiled.warnings.slice(0, 40)) console.log(`  warn: ${w}`);
console.log(`compile errors in decompiled code: ${errors.length}`);
const errorCounts = new Map<string, number>();
for (const e of errors) errorCounts.set(e.message, (errorCounts.get(e.message) ?? 0) + 1);
for (const [msg, count] of [...errorCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 30)) {
    const example = errors.find(e => e.message == msg);
    let where = "";
    try {
        const path: string = example.getFilePath?.() ?? "";
        const contents: string = example.getScriptContents?.() ?? (await Deno.readTextFile(path));
        const pos = example.startPos ?? example.position ?? 0;
        const lineNo = contents.substring(0, pos).split("\n").length;
        where = ` @ ${path.substring(outDir.length + 1)}:${lineNo}: ${contents.split("\n")[lineNo - 1]?.trim().substring(0, 160)}`;
    } catch { /* ignore */ }
    console.log(`  ${count}x ${msg}${where}`);
}
console.log(`differences: ${diffs.length}`);
for (const d of diffs.slice(0, 60)) console.log(`  ${d}`);
